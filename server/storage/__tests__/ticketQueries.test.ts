import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { appendFileSync, cpSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInitializedTestTicket, createTestRepoManager, resetTestDb } from '../../test/integration'
import { writeJsonl } from '../../io/jsonl'
import { createTicket, ensureActivePhaseAttempt, upsertLatestPhaseArtifact, getTicketByRef, getTicketContext, getTicketPaths, listNonTerminalTicketRefs, listTicketRefs, listTickets, listWaitingPullRequestTicketRefs, readTicketFile, resolveTicketContainedPath } from '../tickets'
import { DISPLAY_ONLY_MOCK_BRANCH_NAME, getTicketIdContext, parseTicketRef, resolveReviewCutoffStatus } from '../ticketQueries'
import { db } from '../../db/index'
import { clearProjectDatabaseCache } from '../../db/project'
import { attachedProjects, opencodeSessions, phaseArtifacts, questionWaits, ticketErrorOccurrences, ticketStatusHistory, tickets } from '../../db/schema'
import { canRetryWithExtraNote } from '../../workflow/retryNotes'
import { recoverTicketRuntimeArtifacts } from '../../startup'

const runtimeRepoManager = createTestRepoManager('ticket-runtime-qa-origin-')

describe('parseTicketRef', () => {
  it('accepts the canonical project id and external id', () => {
    expect(parseTicketRef('16:LOOP-1')).toEqual({ projectId: 16, externalId: 'LOOP-1' })
  })

  it('canonicalizes a leading-zero project id alias', () => {
    expect(parseTicketRef('01:LOOP-1')).toEqual({ projectId: 1, externalId: 'LOOP-1' })
  })

  it.each([
    ':LOOP-1',
    '1:',
    '0:LOOP-1',
    '1.0:LOOP-1',
    '+1:LOOP-1',
    '1e0:LOOP-1',
    '0x1:LOOP-1',
    '1\n:LOOP-1',
    '1:LOOP\n-1',
    '1:LOOP\u2028-1',
  ])('rejects a non-canonical reference: %j', (ticketRef) => {
    expect(parseTicketRef(ticketRef)).toBeNull()
  })
})

describe('resolveReviewCutoffStatus', () => {
  it('uses the pre-error phase when a canceled ticket was canceled from BLOCKED_ERROR', () => {
    expect(resolveReviewCutoffStatus('CANCELED', 'BLOCKED_ERROR', 'CODING')).toBe('CODING')
  })

  it('keeps ordinary canceled tickets on their last working phase', () => {
    expect(resolveReviewCutoffStatus('CANCELED', 'CODING')).toBe('CODING')
  })

  it('keeps live blocked errors on the phase that failed', () => {
    expect(resolveReviewCutoffStatus('BLOCKED_ERROR', 'CODING')).toBe('CODING')
  })

  it('fails conservative when the blocked-error history is missing', () => {
    expect(resolveReviewCutoffStatus('CANCELED', 'BLOCKED_ERROR')).toBeNull()
  })
})

describe('runtime Manual QA bead origin projection', () => {
  beforeEach(() => resetTestDb())
  afterAll(() => {
    resetTestDb()
    runtimeRepoManager.cleanup()
  })

  it.each([
    { phase: 'REFINING_PRD', codes: [], diagnostics: null, allowed: true },
    { phase: 'CREATING_PULL_REQUEST', codes: ['PULL_REQUEST_FAILED'], diagnostics: { kind: 'runtime', source: 'system', summary: 'Push failed' }, allowed: false },
    { phase: 'CREATING_PULL_REQUEST', codes: ['PULL_REQUEST_FAILED'], diagnostics: { kind: 'transport', source: 'opencode', summary: 'Prompt failed', sessionId: 'ses-pr-failed' }, allowed: true },
    { phase: 'PRE_FLIGHT_CHECK', codes: [], diagnostics: { kind: 'runtime', source: 'system', summary: 'Git unavailable' }, allowed: false },
    { phase: 'WAITING_MANUAL_QA', codes: ['MANUAL_QA_FIX_BEADS_FAILED'], diagnostics: null, allowed: true },
    { phase: 'WAITING_MANUAL_QA', codes: [], diagnostics: null, allowed: false },
    { phase: 'CODING', codes: ['BEAD_FINALIZATION_FAILED'], diagnostics: null, allowed: false },
  ])('advertises the same note capability enforced by the route for $phase ($allowed)', async ({ phase, codes, diagnostics, allowed }) => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'AI retry capability' })
    const context = getTicketContext(setup.ticket.id)!
    const failedSessionId = diagnostics && 'sessionId' in diagnostics ? diagnostics.sessionId : undefined
    if (phase === 'CREATING_PULL_REQUEST' && failedSessionId) {
      ensureActivePhaseAttempt(setup.ticket.id, phase)
      context.projectDb.insert(opencodeSessions).values({
        ticketId: context.localTicketId,
        sessionId: failedSessionId,
        phase,
        phaseAttempt: 1,
        step: 'pull_request_draft',
        state: 'abandoned',
      }).run()
    }
    context.projectDb.update(tickets).set({
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: phase } }),
    }).where(eq(tickets.id, context.localTicketId)).run()
    context.projectDb.insert(ticketErrorOccurrences).values({
      ticketId: context.localTicketId,
      occurrenceNumber: 1,
      blockedFromStatus: phase,
      errorCodes: JSON.stringify(codes),
      diagnosticDetails: diagnostics ? JSON.stringify(diagnostics) : null,
    }).run()
    expect(getTicketByRef(setup.ticket.id)!.availableActions.includes('retry_with_note')).toBe(allowed)
    expect(canRetryWithExtraNote(setup.ticket.id, phase)).toBe(allowed)
  })

  it('hides note retries when a current successful coding result only needs finalization', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Successful coding checkpoint' })
    const context = getTicketContext(setup.ticket.id)
    if (!context) throw new Error('Ticket storage missing')
    const bead = {
      id: 'B1', title: 'Completed implementation', status: 'error', iteration: 2,
      startedAt: '2026-10-25T10:00:00.000Z', updatedAt: '2026-10-25T10:01:00.000Z',
      beadStartCommit: 'abc123',
    }
    writeJsonl(setup.paths.beadsPath, [bead])
    upsertLatestPhaseArtifact(setup.ticket.id, 'bead_execution:B1', 'CODING', JSON.stringify({
      beadId: 'B1', success: true, iteration: 2, output: 'Done', errors: [],
      checkpoint: { beadId: 'B1', iteration: 2, startedAt: bead.startedAt, updatedAt: bead.updatedAt, beadStartCommit: bead.beadStartCommit },
    }))
    context.projectDb.update(tickets).set({
      status: 'BLOCKED_ERROR', xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
    }).where(eq(tickets.id, context.localTicketId)).run()
    context.projectDb.insert(ticketErrorOccurrences).values({
      ticketId: context.localTicketId, occurrenceNumber: 1, blockedFromStatus: 'CODING',
      errorCodes: '["CODING_FAILED"]',
    }).run()
    expect(getTicketByRef(setup.ticket.id)?.availableActions).not.toContain('retry_with_note')
    expect(canRetryWithExtraNote(setup.ticket.id, 'CODING')).toBe(false)

    writeJsonl(setup.paths.beadsPath, [{ ...bead, iteration: 3 }])
    expect(getTicketByRef(setup.ticket.id)?.availableActions).toContain('retry_with_note')
    expect(canRetryWithExtraNote(setup.ticket.id, 'CODING')).toBe(true)
  })

  it.each(['PREPARING_EXECUTION_ENV', 'WAITING_EXECUTION_SETUP_APPROVAL', 'CODING'])(
    'advertises setup-plan recovery only for failed runtime setup, not %s by proximity',
    async (previousStatus) => {
      const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Setup recovery actions' })
      const context = getTicketContext(setup.ticket.id)!
      context.projectDb.update(tickets).set({
        status: 'BLOCKED_ERROR',
        xstateSnapshot: JSON.stringify({ context: { previousStatus } }),
      }).where(eq(tickets.id, context.localTicketId)).run()

      const actions = getTicketByRef(setup.ticket.id)!.availableActions
      expect(actions).toContain('retry')
      expect(actions.includes('edit_execution_setup_plan')).toBe(previousStatus === 'PREPARING_EXECUTION_ENV')
    },
  )

  it('selects only real waiting PR refs across attached projects without projecting tickets', async () => {
    const first = await createInitializedTestTicket(runtimeRepoManager, { title: 'First waiting PR', shortname: 'FIRST' })
    const second = await createInitializedTestTicket(runtimeRepoManager, { title: 'Second waiting PR', shortname: 'SECOND' })
    const firstContext = getTicketContext(first.ticket.id)!
    const secondContext = getTicketContext(second.ticket.id)!
    firstContext.projectDb.update(tickets).set({ status: 'WAITING_PR_REVIEW', branchName: null })
      .where(eq(tickets.id, firstContext.localTicketId)).run()
    secondContext.projectDb.update(tickets).set({ status: 'WAITING_PR_REVIEW', branchName: 'feature/second' })
      .where(eq(tickets.id, secondContext.localTicketId)).run()
    const mock = createTicket({ projectId: first.project.id, title: 'Display mock' })
    const mockContext = getTicketContext(mock.id)!
    firstContext.projectDb.update(tickets).set({ status: 'WAITING_PR_REVIEW', branchName: DISPLAY_ONLY_MOCK_BRANCH_NAME })
      .where(eq(tickets.id, mockContext.localTicketId)).run()
    createTicket({ projectId: second.project.id, title: 'Draft' })

    // Fail if discovery attempts the filesystem enrichment used by toPublicTicket.
    const projection = vi.spyOn(await import('../../ticket/metadata'), 'resolveTicketBaseBranch')
      .mockImplementation(() => { throw new Error('Discovery must not project tickets') })
    try {
      expect(listWaitingPullRequestTicketRefs().sort()).toEqual([first.ticket.id, second.ticket.id].sort())
      expect(projection).not.toHaveBeenCalled()
    } finally {
      projection.mockRestore()
    }
  })

  it('lists ticket refs in board order and open refs without projecting tickets', async () => {
    const first = await createInitializedTestTicket(runtimeRepoManager, { title: 'Refs first', shortname: 'REFA' })
    const second = await createInitializedTestTicket(runtimeRepoManager, { title: 'Refs second', shortname: 'REFB' })
    const done = createTicket({ projectId: first.project.id, title: 'Finished' })
    const mock = createTicket({ projectId: second.project.id, title: 'Display mock' })
    const stamps: Array<[string, string, Partial<typeof tickets.$inferInsert>]> = [
      [first.ticket.id, '2026-01-01T00:00:04.000Z', {}],
      [done.id, '2026-01-01T00:00:03.000Z', { status: 'COMPLETED' }],
      [second.ticket.id, '2026-01-01T00:00:02.000Z', {}],
      [mock.id, '2026-01-01T00:00:01.000Z', { branchName: DISPLAY_ONLY_MOCK_BRANCH_NAME }],
    ]
    for (const [ref, updatedAt, patch] of stamps) {
      const context = getTicketContext(ref)!
      context.projectDb.update(tickets).set({ ...patch, updatedAt }).where(eq(tickets.id, context.localTicketId)).run()
    }
    const boardOrder = listTickets().map((ticket) => ticket.id)

    const projection = vi.spyOn(await import('../../ticket/metadata'), 'resolveTicketBaseBranch')
      .mockImplementation(() => { throw new Error('Ref listing must not project tickets') })
    try {
      expect(listTicketRefs()).toEqual(boardOrder)
      expect(listNonTerminalTicketRefs()).toEqual([first.ticket.id, second.ticket.id])
      expect(projection).not.toHaveBeenCalled()
    } finally {
      projection.mockRestore()
    }
  })

  it('lists the tickets of more projects than are kept open at once', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Many projects', shortname: 'MANY' })
    clearProjectDatabaseCache()
    for (let index = 0; index < 50; index += 1) {
      const folderPath = join(setup.repoDir, `copy-${index}`)
      cpSync(join(setup.repoDir, '.looptroop'), join(folderPath, '.looptroop'), { recursive: true })
      db.insert(attachedProjects).values({ folderPath }).run()
    }

    expect(new Set(listTickets().map((ticket) => ticket.projectId)).size).toBe(51)
  })

  it('looks each project up once per board refresh however many tickets it has', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Board lookups', shortname: 'LOOK' })
    createTicket({ projectId: setup.project.id, title: 'Second' })
    const projects = await import('../projects')
    const byId = vi.spyOn(projects, 'getProjectById')
    const context = vi.spyOn(projects, 'getProjectContextById')
    try {
      listTickets()
      const before = [byId.mock.calls.length, context.mock.calls.length]
      for (const title of ['Third', 'Fourth', 'Fifth']) createTicket({ projectId: setup.project.id, title })
      byId.mockClear()
      context.mockClear()
      listTickets()
      expect([byId.mock.calls.length, context.mock.calls.length]).toEqual(before)
    } finally {
      byId.mockRestore()
      context.mockRestore()
    }
  })

  it('projects Manual QA state only from artifacts whose type starts with manual_qa_', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Manual QA projection' })
    const context = getTicketContext(setup.ticket.id)!
    const insert = (artifactType: string, version: number) => context.projectDb.insert(phaseArtifacts).values({
      ticketId: context.localTicketId,
      phase: 'WAITING_MANUAL_QA',
      artifactType,
      content: JSON.stringify({ version }),
    }).run()
    insert('manual_qa_checklist', 1)
    // Decoys a looser filter would count: a companion type and a different case.
    insert('ui_artifact_companion:manual_qa_checklist', 7)
    insert('MANUAL_QA_CHECKLIST', 8)

    const manualQa = getTicketByRef(setup.ticket.id)!.manualQa
    expect(manualQa.activeVersion).toBe(1)
    expect(manualQa.artifactAvailability.checklist).toBe(true)
  })

  it('detects the base branch of a ticket without a workspace once per 30 s window', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Workspace ticket', shortname: 'BASE' })
    // A finished ticket whose worktree was deleted: no folder to store its base branch in.
    const dirless = createTicket({ projectId: setup.project.id, title: 'Worktree deleted' })
    rmSync(dirname(getTicketPaths(dirless.id)!.ticketDir), { recursive: true, force: true })
    const detect = vi.spyOn(await import('../paths'), 'detectGitBaseBranch')
    const clock = vi.spyOn(Date, 'now')
    const start = Date.now()
    clock.mockReturnValue(start)
    try {
      getTicketByRef(dirless.id)
      getTicketByRef(dirless.id)
      expect(detect).toHaveBeenCalledTimes(1)
      // Deleting a ticket decides about `git branch -D` with this, so it asks git.
      const { resolveTicketBaseBranch } = await import('../../ticket/metadata')
      resolveTicketBaseBranch(setup.project.folderPath, dirless.externalId, { fresh: true })
      expect(detect).toHaveBeenCalledTimes(2)
      detect.mockClear()

      clock.mockReturnValue(start + 30_001)
      expect(getTicketByRef(dirless.id)?.runtime.baseBranch).toBe(detect.mock.results[0]?.value)
      expect(detect).toHaveBeenCalledTimes(1)
    } finally {
      clock.mockRestore()
      detect.mockRestore()
    }
  })

  it('continues discovery after an attached project fails and retries it on the next sweep', async () => {
    const broken = await createInitializedTestTicket(runtimeRepoManager, { title: 'Unavailable project', shortname: 'BROKE' })
    const healthy = await createInitializedTestTicket(runtimeRepoManager, { title: 'Healthy project', shortname: 'HEALTH' })
    for (const setup of [broken, healthy]) {
      const context = getTicketContext(setup.ticket.id)!
      context.projectDb.update(tickets).set({ status: 'WAITING_PR_REVIEW' })
        .where(eq(tickets.id, context.localTicketId)).run()
    }
    const projects = await import('../projects')
    const lookup = projects.getProjectContextById
    const failure = vi.spyOn(projects, 'getProjectContextById').mockImplementation((id) => {
      if (id === broken.project.id) throw new Error('Project database unavailable')
      return lookup(id)
    })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(listWaitingPullRequestTicketRefs()).toEqual([healthy.ticket.id])
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(`project ${broken.project.id}`))
    } finally {
      failure.mockRestore()
      warning.mockRestore()
    }
    expect(listWaitingPullRequestTicketRefs().sort()).toEqual([broken.ticket.id, healthy.ticket.id].sort())
  })

  it('keeps a ticket visible when its workspace is unsafe while refusing file access', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Unsafe workspace' })
    const saved = join(setup.paths.projectRoot, 'saved-ticket')
    renameSync(setup.paths.ticketDir, saved)
    symlinkSync(saved, setup.paths.ticketDir, 'junction')

    const visible = listTickets().find(ticket => ticket.id === setup.ticket.id)
    expect(visible?.title).toBe('Unsafe workspace')
    expect(visible?.runtime.artifactRoot).toBe('')
    expect(() => resolveTicketContainedPath(setup.ticket.id, 'interview.yaml')).toThrow()
  })

  it('continues startup recovery and projection rebuild after one unsafe ticket', async () => {
    const unsafe = await createInitializedTestTicket(runtimeRepoManager, { title: 'Unsafe recovery', shortname: 'UNSAF' })
    const healthy = await createInitializedTestTicket(runtimeRepoManager, { title: 'Healthy recovery', shortname: 'SAFE' })
    const saved = join(unsafe.paths.projectRoot, 'saved-ticket')
    renameSync(unsafe.paths.ticketDir, saved)
    symlinkSync(saved, unsafe.paths.ticketDir, 'junction')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(recoverTicketRuntimeArtifacts().rebuiltProjections).toBe(1)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(unsafe.ticket.id))
      expect(readTicketFile(healthy.ticket.id, 'runtime/state.yaml')).toContain('Healthy recovery')
    } finally {
      warning.mockRestore()
    }
  })

  it('reads contained artifacts, returns null for absence, and rejects escaping descendants', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Contained reads' })
    writeFileSync(join(setup.paths.ticketDir, 'interview.yaml'), 'safe')
    expect(readTicketFile(setup.ticket.id, 'interview.yaml')).toBe('safe')
    expect(readTicketFile(setup.ticket.id, 'missing.yaml')).toBeNull()
    expect(readTicketFile('999999:NONE-1', 'missing.yaml')).toBeNull()
    const outside = join(setup.paths.projectRoot, 'outside-artifacts')
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret.txt'), 'outside')
    symlinkSync(outside, join(setup.paths.ticketDir, 'escaped'), 'junction')
    expect(() => readTicketFile(setup.ticket.id, 'escaped/secret.txt')).toThrow()
  })

  it('projects a validated typed origin and drops malformed or unsafe origins', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Runtime QA origin' })
    const origin = {
      schemaVersion: 1,
      actionId: 'manual-qa-submit-one',
      sourceTicketId: setup.ticket.id,
      sourceTicketExternalId: setup.ticket.externalId,
      version: 2,
      modelId: 'provider/manual-qa-model',
      modelSupportsImages: true,
      createdFromManualQaAt: '2026-07-13T12:00:00.000Z',
      sourceItems: [{
        itemId: 'qa-v2-001',
        lineageId: 'delete-ticket',
        behavior: 'Deleting a ticket removes it from the board.',
        observation: 'The ticket remained after confirmation.',
        expectedResult: 'The ticket disappears and stays removed after refresh.',
        evidence: [{
          id: 'screenshot-one',
          originalName: 'failure.png',
          mediaType: 'image/png',
          size: 128,
          sha256: 'a'.repeat(64),
          relativePath: 'manual-qa/v2/evidence/item-qa-v2-001/screenshot-one.png',
        }],
        links: [{ id: 'issue-reference', url: 'https://example.com/issue', label: 'Issue' }],
      }],
      imageDelivery: 'attached',
    }
    writeJsonl(setup.paths.beadsPath, [
      { id: 'qa-fix-valid', title: 'Fix deletion', targetFiles: ['/outside/settings.json', 'src/local.json'], status: 'pending', iteration: 1, qaOrigin: origin },
      {
        id: 'qa-fix-unsafe-link',
        title: 'Reject unsafe origin',
        status: 'pending',
        iteration: 1,
        qaOrigin: {
          ...origin,
          sourceItems: [{ ...origin.sourceItems[0], links: [{ id: 'unsafe', url: 'javascript:alert(1)' }] }],
        },
      },
    ])

    const runtimeBeads = getTicketByRef(setup.ticket.id)?.runtime.beads
    expect(runtimeBeads?.[0]?.targetFiles).toEqual(['/outside/settings.json', 'src/local.json'])
    expect(runtimeBeads?.[0]?.qaOrigin).toEqual(origin)
    expect(runtimeBeads?.[1]?.qaOrigin).toBeNull()
  })

  it('projects snake_case bead fields through the canonical reader', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Runtime bead aliases' })
    const origin = {
      schemaVersion: 1,
      actionId: 'manual-qa-submit-aliases',
      sourceTicketId: setup.ticket.id,
      sourceTicketExternalId: setup.ticket.externalId,
      version: 1,
      modelId: null,
      modelSupportsImages: null,
      createdFromManualQaAt: '2026-07-14T12:00:00.000Z',
      sourceItems: [{
        itemId: 'qa-alias-001',
        lineageId: 'alias-lineage',
        behavior: 'The board shows alias metadata.',
        observation: 'The board showed the metadata.',
        expectedResult: 'The metadata remains visible.',
        evidence: [],
        links: [],
      }],
    }
    writeJsonl(setup.paths.beadsPath, [{
      id: 'alias-bead',
      title: 'Alias bead',
      status: 'pending',
      iteration: 1,
      qa_origin: origin,
      started_at: '2026-07-14T12:01:00.000Z',
      updated_at: '2026-07-14T12:02:00.000Z',
      completed_at: '2026-07-14T12:03:00.000Z',
    }])

    expect(getTicketByRef(setup.ticket.id)?.runtime.beads[0]).toMatchObject({
      id: 'alias-bead',
      startedAt: '2026-07-14T12:01:00.000Z',
      updatedAt: '2026-07-14T12:02:00.000Z',
      completedAt: '2026-07-14T12:03:00.000Z',
      qaOrigin: origin,
    })
  })

  it('keeps valid runtime beads and exposes damaged tracker lines', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Runtime bead diagnostics' })
    writeFileSync(setup.paths.beadsPath, '{"id":"valid-bead","status":"pending"}\nnot-json\n')

    const runtime = getTicketByRef(setup.ticket.id)?.runtime
    expect(runtime?.beads.map((bead) => bead.id)).toEqual(['valid-bead'])
    expect(runtime?.beadsDiagnostics).toEqual({ malformedLines: [2], unrepresentableLines: [] })
  })

  it('parses an unchanged bead file once across refreshes and again when it changes', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Runtime bead cache' })
    // A wrong-typed field is skipped with a warning (an unparseable line is only counted).
    writeFileSync(setup.paths.beadsPath, '{"id":"first-bead","status":"pending"}\n{"id":"bad-bead","status":"pending","testCommands":"npm test"}\n')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const malformedWarnings = () => warn.mock.calls.filter(([message]) => String(message).includes(setup.paths.beadsPath)).length
    try {
      expect(getTicketByRef(setup.ticket.id)?.runtime.beads.map((bead) => bead.id)).toEqual(['first-bead'])
      getTicketByRef(setup.ticket.id)
      listTickets()
      expect(malformedWarnings()).toBe(1)

      appendFileSync(setup.paths.beadsPath, '{"id":"second-bead","status":"pending"}\n')
      const runtime = getTicketByRef(setup.ticket.id)?.runtime
      expect(runtime?.beads.map((bead) => bead.id)).toEqual(['first-bead', 'second-bead'])
      expect(runtime?.beadsDiagnostics).toEqual({ malformedLines: [], unrepresentableLines: [2] })
      expect(malformedWarnings()).toBe(2)
    } finally {
      warn.mockRestore()
    }
  })

  it('isolates an unreadable tracker and keeps a healthy ticket visible', async () => {
    const broken = await createInitializedTestTicket(runtimeRepoManager, { title: 'Unreadable tracker', shortname: 'BROKE' })
    const healthy = await createInitializedTestTicket(runtimeRepoManager, { title: 'Healthy tracker', shortname: 'HEALTH' })
    rmSync(broken.paths.beadsPath, { force: true })
    mkdirSync(broken.paths.beadsPath, { recursive: true })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      const projected = listTickets()
      expect(projected.find((ticket) => ticket.id === healthy.ticket.id)?.title).toBe('Healthy tracker')
      const brokenProjection = projected.find((ticket) => ticket.id === broken.ticket.id)
      expect(brokenProjection?.runtime.beads).toEqual([])
      expect(brokenProjection?.runtime.beadsDiagnostics).toMatchObject({
        malformedLines: [],
        unrepresentableLines: [],
        readError: expect.any(String),
      })
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(broken.ticket.externalId))
    } finally {
      warning.mockRestore()
    }
  })

  it('classifies each runtime bead target on every read and sees a link swapped in between', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Runtime bead targets' })
    const outside = join(setup.paths.projectRoot, 'outside-targets')
    mkdirSync(outside, { recursive: true })
    mkdirSync(join(setup.paths.worktreePath, 'swapped'), { recursive: true })
    symlinkSync(outside, join(setup.paths.worktreePath, 'linked'), 'junction')
    writeJsonl(setup.paths.beadsPath, [
      { id: 'first', status: 'pending', targetFiles: ['linked/a.ts', 'src/a.ts', 'swapped/a.ts'] },
      { id: 'second', status: 'pending', targetFiles: ['src/b.ts', 'linked/nested/b.ts', '/outside/b.ts'] },
    ])
    const externalTargets = () => getTicketByRef(setup.ticket.id)?.runtime.beads.map((bead) => bead.externalTargetFiles)

    expect(externalTargets()).toEqual([['linked/a.ts'], ['linked/nested/b.ts', '/outside/b.ts']])
    rmSync(join(setup.paths.worktreePath, 'swapped'), { recursive: true })
    symlinkSync(outside, join(setup.paths.worktreePath, 'swapped'), 'junction')
    expect(externalTargets()).toEqual([['linked/a.ts', 'swapped/a.ts'], ['linked/nested/b.ts', '/outside/b.ts']])
  })

  it('reads the previous status and the iteration cap from the same workflow snapshot', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Snapshot fields' })
    const context = getTicketContext(setup.ticket.id)!
    const setSnapshot = (xstateSnapshot: string) => context.projectDb.update(tickets)
      .set({ status: 'BLOCKED_ERROR', xstateSnapshot })
      .where(eq(tickets.id, context.localTicketId))
      .run()

    setSnapshot('{not json')
    const fallback = getTicketByRef(setup.ticket.id)!
    expect(fallback.previousStatus).toBeNull()
    const maxIterations = fallback.runtime.maxIterations! + 4
    setSnapshot(JSON.stringify({ context: { previousStatus: 'CODING', maxIterations } }))
    expect(getTicketByRef(setup.ticket.id)).toMatchObject({
      previousStatus: 'CODING',
      runtime: { maxIterations, maxIterationsPerBead: maxIterations },
    })
  })

  it('finds a ticket by id lookup exactly when the full ticket context finds it', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Narrow lookup' })
    const full = getTicketContext(setup.ticket.id)!
    expect(getTicketIdContext(setup.ticket.id)).toStrictEqual({
      ticketRef: full.ticketRef,
      projectRoot: full.projectRoot,
      localTicketId: full.localTicketId,
      projectDb: full.projectDb,
    })
    const { projectId, externalId } = parseTicketRef(setup.ticket.id)!
    for (const ref of ['not-a-ref', `0:${externalId}`, `${projectId + 1000}:${externalId}`, `${projectId}:MISSING-1`]) {
      expect(getTicketContext(ref), ref).toBeUndefined()
      expect(getTicketIdContext(ref), ref).toBeUndefined()
    }
  })

  it('preserves the bead update timestamp used to time the active iteration', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Runtime bead timestamp' })
    writeJsonl(setup.paths.beadsPath, [{
      id: 'active-bead',
      title: 'Active bead',
      status: 'in_progress',
      iteration: 2,
      startedAt: '2026-07-16T12:00:00.000Z',
      updatedAt: '2026-07-17T04:45:20.704Z',
    }])

    expect(getTicketByRef(setup.ticket.id)?.runtime.beads[0]).toMatchObject({
      startedAt: '2026-07-16T12:00:00.000Z',
      updatedAt: '2026-07-17T04:45:20.704Z',
    })
  })

  it('projects active implementation time without blocked retry pauses and includes setup/testing breakdowns', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Implementation timing' })
    const context = getTicketContext(setup.ticket.id)
    if (!context) throw new Error('Expected ticket context')

    writeJsonl(setup.paths.beadsPath, [{
      id: 'completed-bead',
      title: 'Completed bead',
      status: 'completed',
      iteration: 2,
      startedAt: '2026-07-20T10:12:00.000Z',
      completedAt: '2026-07-20T11:42:00.000Z',
      updatedAt: '2026-07-20T11:42:00.000Z',
    }, {
      id: 'manual-qa-fix',
      title: 'Manual QA fix',
      status: 'completed',
      iteration: 1,
      startedAt: '2026-07-20T12:00:00.000Z',
      completedAt: '2026-07-20T12:20:00.000Z',
      updatedAt: '2026-07-20T12:20:00.000Z',
      qaOrigin: {
        schemaVersion: 1,
        actionId: 'manual-qa-submit-one',
        sourceTicketId: setup.ticket.id,
        sourceTicketExternalId: setup.ticket.externalId,
        version: 1,
        modelId: null,
        modelSupportsImages: null,
        createdFromManualQaAt: '2026-07-20T11:50:00.000Z',
        sourceItems: [{
          itemId: 'qa-001',
          lineageId: 'qa-001',
          behavior: 'Expected behavior',
          observation: 'Observed behavior',
          expectedResult: 'Correct behavior',
          evidence: [],
          links: [],
        }],
      },
    }])
    context.projectDb.insert(ticketStatusHistory).values([
      { ticketId: context.localTicketId, newStatus: 'PREPARING_EXECUTION_ENV', changedAt: '2026-07-20T10:00:00.000Z' },
      { ticketId: context.localTicketId, newStatus: 'CODING', changedAt: '2026-07-20T10:12:00.000Z' },
      { ticketId: context.localTicketId, newStatus: 'BLOCKED_ERROR', changedAt: '2026-07-20T11:12:00.000Z' },
      { ticketId: context.localTicketId, newStatus: 'CODING', changedAt: '2026-07-20T11:32:00.000Z' },
      { ticketId: context.localTicketId, newStatus: 'RUNNING_FINAL_TEST', changedAt: '2026-07-20T11:42:00.000Z' },
      { ticketId: context.localTicketId, newStatus: 'WAITING_MANUAL_QA', changedAt: '2026-07-20T11:50:00.000Z' },
      { ticketId: context.localTicketId, newStatus: 'CODING', changedAt: '2026-07-20T12:00:00.000Z' },
      { ticketId: context.localTicketId, newStatus: 'RUNNING_FINAL_TEST', changedAt: '2026-07-20T12:20:00.000Z' },
      { ticketId: context.localTicketId, newStatus: 'COMPLETED', changedAt: '2026-07-20T12:28:00.000Z' },
    ]).run()
    context.projectDb.update(tickets)
      .set({ status: 'COMPLETED' })
      .where(eq(tickets.id, context.localTicketId))
      .run()

    expect(getTicketByRef(setup.ticket.id)?.implementationTiming).toEqual({
      activeDurationMs: 70 * 60_000,
      startedAt: '2026-07-20T10:12:00.000Z',
      lastPlannedBeadFinishedAt: '2026-07-20T11:42:00.000Z',
      manualQaFixDurationMs: 20 * 60_000,
      manualQaFixStartedAt: '2026-07-20T12:00:00.000Z',
      workspacePreparationDurationMs: 12 * 60_000,
      workspacePreparationStartedAt: '2026-07-20T10:00:00.000Z',
      finalTestingDurationMs: 16 * 60_000,
      finalTestingStartedAt: '2026-07-20T11:42:00.000Z',
      // Nobody was asked anything in this run, so none of the durations above
      // had time taken back out of them.
      questionWaitingMs: 0,
    })
  })

  it('bills a question wait to waiting time rather than to coding', async () => {
    const setup = await createInitializedTestTicket(runtimeRepoManager, { title: 'Question wait timing' })
    const context = getTicketContext(setup.ticket.id)
    if (!context) throw new Error('Expected ticket context')

    context.projectDb.insert(ticketStatusHistory).values([
      { ticketId: context.localTicketId, newStatus: 'CODING', changedAt: '2026-07-20T10:00:00.000Z' },
      { ticketId: context.localTicketId, newStatus: 'COMPLETED', changedAt: '2026-07-20T11:00:00.000Z' },
    ]).run()
    context.projectDb.update(tickets)
      .set({ status: 'COMPLETED' })
      .where(eq(tickets.id, context.localTicketId))
      .run()
    // Ten of those sixty minutes were spent waiting on a person.
    context.projectDb.insert(questionWaits).values({
      ticketId: context.localTicketId,
      startedAt: '2026-07-20T10:20:00.000Z',
      endedAt: '2026-07-20T10:30:00.000Z',
    }).run()

    const timing = getTicketByRef(setup.ticket.id)?.implementationTiming
    // A question does not change the ticket's status, so nothing in the status
    // history records the wait — it was billed as coding, which inflated the
    // ticket's active duration and trained the ETA on throughput the model
    // never actually achieved.
    expect(timing?.questionWaitingMs).toBe(10 * 60_000)
    expect(timing?.activeDurationMs).toBe(50 * 60_000)
  })
})
