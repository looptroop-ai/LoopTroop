/**
 * The unattended driver against real ticket workspaces and the real ticket
 * routes: each human gate is passed, and recorded as passed by the app.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { initializeDatabase } from '../../db/init'
import { sqlite } from '../../db/index'
import { clearProjectDatabaseCache } from '../../db/project'
import { Database } from '../../db/sqliteShim'
import { getProjectDbPath } from '../../storage/paths'
import { safeAtomicWrite } from '../../io/atomicWrite'
import { contentSha256 } from '../../lib/contentHash'
import { sendTicketEvent } from '../../machines/persistence'
import { publishExecutionSetupPlanGeneration, saveExecutionSetupPlan } from '../../phases/executionSetupPlan/document'
import { lockExecutionSetupPlanDetectedHooks } from '../../phases/executionSetupPlan/hookEvidence'
import {
  buildPersistedBatch,
  createInterviewSessionSnapshot,
  INTERVIEW_SESSION_ARTIFACT,
  recordPreparedBatch,
  serializeInterviewSessionSnapshot,
} from '../../phases/interview/sessionState'
import { claimPlanningEdit, releasePlanningEdit } from '../../routes/ticketHandlers/routeUtils'
import { ticketRouter } from '../../routes/tickets'
import { buildInterviewDocumentYaml } from '../../structuredOutput'
import { buildYamlDocument } from '../../structuredOutput/yamlUtils'
import {
  createTicket,
  ensureActivePhaseAttempt,
  getLatestPhaseArtifact,
  getTicketByRef,
  insertPhaseArtifact,
  listUnattendedTicketsAt,
  patchTicket,
  upsertLatestPhaseArtifact,
} from '../../storage/tickets'
import { createFixtureRepoManager } from '../../test/fixtureRepo'
import { buildInterviewDocument, buildPrdDocument } from '../../test/factories'
import { createInitializedTestTicket } from '../../test/integration'
import { syncWaitingPullRequestTicket } from '../mergeCompletion'
import { completeCloseUnmerged } from '../phases/pullRequestPhase'
import { listSkipEvents } from '../skipReceipts'
import { passUnattendedGate } from '../unattendedDriver'

vi.mock('../../opencode/sessionManager', async importOriginal => ({
  ...await importOriginal<typeof import('../../opencode/sessionManager')>(),
  abortTicketSessions: vi.fn(() => Promise.resolve(true)),
}))

vi.mock('../phases/pullRequestPhase', async importOriginal => ({
  ...await importOriginal<typeof import('../phases/pullRequestPhase')>(),
  refreshPullRequestState: vi.fn(() => Promise.resolve({
    number: 7,
    url: 'https://github.test/acme/repo/pull/7',
    state: 'draft',
    baseRefName: 'main',
    headRefName: 'LOOP-1',
    headRefOid: 'abc123',
  })),
}))

const NEXT_STATUS: Record<string, string> = {
  SKIP_ALL_TO_APPROVAL: 'WAITING_INTERVIEW_APPROVAL',
  APPROVE: 'DRAFTING_PRD',
  APPROVE_EXECUTION_SETUP_PLAN: 'PREPARING_EXECUTION_ENV',
  REGENERATE_EXECUTION_SETUP_PLAN: 'GENERATING_EXECUTION_SETUP_PLAN',
  CLOSE_UNMERGED_COMPLETE: 'CLEANING_ENV',
}

vi.mock('../../machines/persistence', async () => {
  const storage = await import('../../storage/tickets')
  return {
    createTicketActor: vi.fn(),
    revertTicketToApprovalStatus: vi.fn((ticketRef: string, status: string) => storage.patchTicket(String(ticketRef), { status })),
    ensureActorForTicket: vi.fn(() => ({ id: 'mock-actor' })),
    sendTicketEvent: vi.fn((ticketRef: string | number, event: { type: string }) => {
      const status = NEXT_STATUS[event.type]
      if (status) storage.patchTicket(String(ticketRef), { status })
      return { value: event.type }
    }),
    getTicketState: vi.fn(() => null),
    stopActor: vi.fn(() => true),
  }
})

const repoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-unattended-driver-',
  files: { 'README.md': '# Unattended driver test\n' },
})

async function setupTicket(status: string) {
  const setup = await createInitializedTestTicket(repoManager, {
    projectName: 'LoopTroop', shortname: 'LOOP', title: 'Unattended', description: 'Run without questions.',
  })
  patchTicket(setup.ticket.id, { status, branchName: setup.ticket.externalId, lockedUnattendedEnabled: true })
  return setup
}

const status = (ticketId: string) => getTicketByRef(ticketId)?.status

function receipt(ticketId: string, phase: string): Record<string, unknown> {
  return JSON.parse(getLatestPhaseArtifact(ticketId, 'approval_receipt', phase)?.content ?? '{}') as Record<string, unknown>
}

function writeSetupReport(ticketId: string, ready: boolean) {
  // As the workflow does on entering the drafting status.
  ensureActivePhaseAttempt(ticketId, 'GENERATING_EXECUTION_SETUP_PLAN')
  upsertLatestPhaseArtifact(ticketId, 'execution_setup_plan_report', 'GENERATING_EXECUTION_SETUP_PLAN', JSON.stringify({
    status: ready ? 'draft' : 'failed',
    ready,
    source: 'auto',
    errors: ready ? [] : ['missing bootstrap step'],
  }))
}

function setupPlan(ticketId: string, externalId: string) {
  const command = { mode: 'process' as const, program: 'npm', args: ['ci'], cwd: '.', env: {} }
  return lockExecutionSetupPlanDetectedHooks(ticketId, {
    schemaVersion: 1,
    ticketId: externalId,
    artifact: 'execution_setup_plan',
    status: 'draft',
    hostContext: { platform: 'linux', environment: 'native', arch: 'x64', availableShells: ['posix'], preferredShell: 'posix' },
    summary: 'Prepare the workspace.',
    readiness: { status: 'partial', actionsRequired: true, evidence: ['Manifest present.'], gaps: ['Not installed.'] },
    tempRoots: ['.ticket/runtime/execution-setup'],
    workspaceInputs: [],
    workspaceProbes: [],
    gitHooks: { policy: 'validate_advisory', detected: [], validationCommands: [] },
    steps: [{ id: 'bootstrap', title: 'Bootstrap', purpose: 'Install.', commands: [command], required: true, rationale: 'Needed.', cautions: [] }],
    projectCommands: { prepare: [command], testFull: [], lintFull: [], typecheckFull: [] },
    qualityGatePolicy: { tests: 'bead-test-commands-first', lint: 'impacted-or-package', typecheck: 'impacted-or-package', fullProjectFallback: 'never-block-on-unrelated-baseline' },
    cautions: [],
  })
}

function saveSetupPlan(ticketId: string, externalId: string) {
  saveExecutionSetupPlan(ticketId, setupPlan(ticketId, externalId))
}

/** As generation hands a ready plan to approval. */
function publishSetupPlan(ticketId: string, externalId: string) {
  writeSetupReport(ticketId, true)
  publishExecutionSetupPlanGeneration(ticketId, {
    status: 'draft', ready: true, source: 'auto', errors: [], generatedAt: '2026-01-01T00:00:00.000Z',
    generatedBy: 'openai/gpt-5-mini', modelOutput: '', plan: setupPlan(ticketId, externalId),
  }, [])
}

describe('unattended driver gates', () => {
  beforeEach(() => {
    clearProjectDatabaseCache()
    initializeDatabase()
    sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
    vi.mocked(sendTicketEvent).mockClear()
  })

  afterAll(() => {
    clearProjectDatabaseCache()
    repoManager.cleanup()
  })

  it('lists only running unattended tickets that sit at a gate', async () => {
    const { ticket, project } = await setupTicket('WAITING_PRD_APPROVAL')
    const attended = createTicket({ projectId: project.id, title: 'Attended' })
    patchTicket(attended.id, { status: 'WAITING_PRD_APPROVAL' })

    expect(listUnattendedTicketsAt(['WAITING_PRD_APPROVAL'])).toEqual([{ id: ticket.id, status: 'WAITING_PRD_APPROVAL' }])
    expect(listUnattendedTicketsAt(['WAITING_BEADS_APPROVAL'])).toEqual([])
  })

  it('skips the whole interview once the first batch exists', async () => {
    const { ticket } = await setupTicket('WAITING_INTERVIEW_ANSWERS')

    // Nothing persisted yet: the model is still writing the questions.
    expect(await passUnattendedGate(ticket.id, 'WAITING_INTERVIEW_ANSWERS')).toBeNull()
    expect(status(ticket.id)).toBe('WAITING_INTERVIEW_ANSWERS')

    const questions = [{ id: 'Q01', phase: 'Foundation', question: 'What matters most?' }]
    const base = createInterviewSessionSnapshot({ winnerId: 'openai/gpt-5-mini', compiledQuestions: questions, maxInitialQuestions: 1 })
    const batch = buildPersistedBatch({
      questions, progress: { current: 1, total: 1 }, isComplete: false, isFinalFreeForm: false, aiCommentary: '', batchNumber: 1,
    }, 'prom4', base)
    insertPhaseArtifact(ticket.id, {
      phase: 'WAITING_INTERVIEW_ANSWERS',
      artifactType: INTERVIEW_SESSION_ARTIFACT,
      content: serializeInterviewSessionSnapshot(recordPreparedBatch(base, batch)),
    })

    await passUnattendedGate(ticket.id, 'WAITING_INTERVIEW_ANSWERS')

    expect(status(ticket.id)).toBe('WAITING_INTERVIEW_APPROVAL')
    expect(listSkipEvents(ticket.id).map(event => event.skippedBy)).toEqual(expect.arrayContaining(['system']))
    expect(listSkipEvents(ticket.id).map(event => event.skippedBy)).not.toContain('user')
  })

  it('approves the interview and the PRD as unattended, not as the user', async () => {
    const { ticket, paths } = await setupTicket('WAITING_INTERVIEW_APPROVAL')
    safeAtomicWrite(`${paths.ticketDir}/interview.yaml`, buildInterviewDocumentYaml(buildInterviewDocument(ticket.externalId)))

    await passUnattendedGate(ticket.id, 'WAITING_INTERVIEW_APPROVAL')
    expect(receipt(ticket.id, 'WAITING_INTERVIEW_APPROVAL').approved_by).toBe('unattended')
    expect(readFileSync(`${paths.ticketDir}/interview.yaml`, 'utf8')).toContain('approved_by: unattended')

    patchTicket(ticket.id, { status: 'WAITING_PRD_APPROVAL' })
    const interviewHash = contentSha256(readFileSync(`${paths.ticketDir}/interview.yaml`, 'utf8'))
    safeAtomicWrite(`${paths.ticketDir}/prd.yaml`, buildYamlDocument(buildPrdDocument(ticket.externalId, interviewHash)))

    await passUnattendedGate(ticket.id, 'WAITING_PRD_APPROVAL')
    expect(receipt(ticket.id, 'WAITING_PRD_APPROVAL').approved_by).toBe('unattended')
    expect(vi.mocked(sendTicketEvent).mock.calls.map(([, event]) => event.type)).toEqual(['APPROVE', 'APPROVE'])
  })

  it('leaves an approval alone while a manual edit holds the ticket', async () => {
    const { ticket, paths } = await setupTicket('WAITING_INTERVIEW_APPROVAL')
    safeAtomicWrite(`${paths.ticketDir}/interview.yaml`, buildInterviewDocumentYaml(buildInterviewDocument(ticket.externalId)))
    const claim = claimPlanningEdit(ticket.id) ?? ''
    expect(claim).not.toBe('')

    expect(await passUnattendedGate(ticket.id, 'WAITING_INTERVIEW_APPROVAL')).toBeNull()
    expect(sendTicketEvent).not.toHaveBeenCalled()

    releasePlanningEdit(ticket.id, claim)
    await passUnattendedGate(ticket.id, 'WAITING_INTERVIEW_APPROVAL')
    expect(sendTicketEvent).toHaveBeenCalledTimes(1)
  })

  it('throws what the route refused, so the sweep can report it', async () => {
    const { ticket, paths } = await setupTicket('WAITING_BEADS_APPROVAL')
    mkdirSync(dirname(paths.beadsPath), { recursive: true })
    writeFileSync(paths.beadsPath, '')

    await expect(passUnattendedGate(ticket.id, 'WAITING_BEADS_APPROVAL'))
      .rejects.toThrow('Bead plan cannot be approved as written: Beads artifact is empty')
    expect(status(ticket.id)).toBe('WAITING_BEADS_APPROVAL')
  })

  it('approves a valid bead plan', async () => {
    const { ticket, paths } = await setupTicket('WAITING_BEADS_APPROVAL')
    mkdirSync(dirname(paths.beadsPath), { recursive: true })
    writeFileSync(paths.beadsPath, `${JSON.stringify({
      id: 'bead-001', title: 'Add the flag', description: 'Add it.', prdRefs: ['E01-S01'],
      acceptanceCriteria: ['Flag exists'], tests: ['flag is read'],
      testCommands: [{ mode: 'process', program: 'npm', args: ['test'], cwd: '.', env: {} }],
      targetFiles: ['src/flag.ts'], contextGuidance: { patterns: [], anti_patterns: [] },
      dependencies: { blocked_by: [], blocks: [] }, priority: 1, status: 'pending', issueType: 'task', labels: [],
    })}\n`)

    await passUnattendedGate(ticket.id, 'WAITING_BEADS_APPROVAL')

    expect(receipt(ticket.id, 'WAITING_BEADS_APPROVAL').approved_by).toBe('unattended')
    expect(sendTicketEvent).toHaveBeenCalledExactlyOnceWith(ticket.id, { type: 'APPROVE' })
  })

  it('reports a project it cannot read once, not on every sweep', async () => {
    const { repoDir } = await setupTicket('WAITING_PRD_APPROVAL')
    // All of them: the cache is keyed by the attached spelling of the path, which Windows may not share.
    clearProjectDatabaseCache()
    const database = new Database(getProjectDbPath(repoDir))
    database.pragma('user_version = 99')
    database.close()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    expect(listUnattendedTicketsAt(['WAITING_PRD_APPROVAL'])).toEqual([])
    expect(listUnattendedTicketsAt(['WAITING_PRD_APPROVAL'])).toEqual([])

    expect(warn.mock.calls.filter(([message]) => String(message).startsWith('[unattended]'))).toHaveLength(1)
    warn.mockRestore()
  })

  it('waits for the ticket that holds the execution band before approving beads', async () => {
    const { ticket, project } = await setupTicket('WAITING_BEADS_APPROVAL')
    const running = createTicket({ projectId: project.id, title: 'Running' })
    patchTicket(running.id, { status: 'CODING' })

    expect(await passUnattendedGate(ticket.id, 'WAITING_BEADS_APPROVAL')).toContain(running.externalId)
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('regenerates a failed setup plan a bounded number of times, then stops', async () => {
    const { ticket } = await setupTicket('WAITING_EXECUTION_SETUP_APPROVAL')
    writeSetupReport(ticket.id, false)

    for (let round = 0; round < 2; round += 1) {
      patchTicket(ticket.id, { status: 'WAITING_EXECUTION_SETUP_APPROVAL' })
      writeSetupReport(ticket.id, false)
      expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toBeNull()
      expect(status(ticket.id)).toBe('GENERATING_EXECUTION_SETUP_PLAN')
    }
    patchTicket(ticket.id, { status: 'WAITING_EXECUTION_SETUP_APPROVAL' })
    writeSetupReport(ticket.id, false)

    expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toContain('still fails validation')
    expect(status(ticket.id)).toBe('WAITING_EXECUTION_SETUP_APPROVAL')
  })

  it('approves a ready setup plan, but not one that keeps coming back', async () => {
    const { ticket } = await setupTicket('WAITING_EXECUTION_SETUP_APPROVAL')
    saveSetupPlan(ticket.id, ticket.externalId)
    writeSetupReport(ticket.id, true)

    for (let round = 0; round < 3; round += 1) {
      patchTicket(ticket.id, { status: 'WAITING_EXECUTION_SETUP_APPROVAL' })
      expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toBeNull()
      expect(status(ticket.id)).toBe('PREPARING_EXECUTION_ENV')
    }
    expect(receipt(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL').approved_by).toBe('unattended')
    patchTicket(ticket.id, { status: 'WAITING_EXECUTION_SETUP_APPROVAL' })

    expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toContain('keeps coming back')
    expect(status(ticket.id)).toBe('WAITING_EXECUTION_SETUP_APPROVAL')
  })

  it('approves a valid setup plan for a Fast Track ticket and records Fast Track as the approver', async () => {
    const { ticket } = await setupTicket('WAITING_EXECUTION_SETUP_APPROVAL')
    patchTicket(ticket.id, { lockedUnattendedEnabled: false, lockedFastTrackEnabled: true })
    publishSetupPlan(ticket.id, ticket.externalId)
    expect(listUnattendedTicketsAt(['WAITING_EXECUTION_SETUP_APPROVAL', 'WAITING_BEADS_APPROVAL']))
      .toEqual([{ id: ticket.id, status: 'WAITING_EXECUTION_SETUP_APPROVAL' }])

    expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toBeNull()

    expect(status(ticket.id)).toBe('PREPARING_EXECUTION_ENV')
    expect(receipt(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL').approved_by).toBe('fast_track')

    for (let round = 0; round < 2; round += 1) {
      patchTicket(ticket.id, { status: 'WAITING_EXECUTION_SETUP_APPROVAL' })
      await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')
    }
    patchTicket(ticket.id, { status: 'WAITING_EXECUTION_SETUP_APPROVAL' })
    expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toContain('keeps coming back')
  })

  it('leaves a failed or pulled-back setup plan of a Fast Track ticket for a person', async () => {
    const { ticket } = await setupTicket('WAITING_EXECUTION_SETUP_APPROVAL')
    patchTicket(ticket.id, { lockedUnattendedEnabled: false, lockedFastTrackEnabled: true })

    expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toContain('taken back for editing')
    writeSetupReport(ticket.id, false)
    expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toContain('did not pass validation')

    expect(status(ticket.id)).toBe('WAITING_EXECUTION_SETUP_APPROVAL')
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('leaves a setup plan that changed after it was generated to a person, on a Fast Track ticket', async () => {
    const { ticket } = await setupTicket('WAITING_EXECUTION_SETUP_APPROVAL')
    patchTicket(ticket.id, { lockedUnattendedEnabled: false, lockedFastTrackEnabled: true })
    publishSetupPlan(ticket.id, ticket.externalId)
    // A person saves an edit, or the approval route refreshes the host and hook evidence.
    saveExecutionSetupPlan(ticket.id, { ...setupPlan(ticket.id, ticket.externalId), summary: 'Edited.' })

    expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toContain('changed after it was generated')

    expect(status(ticket.id)).toBe('WAITING_EXECUTION_SETUP_APPROVAL')
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('leaves a setup plan that a person pulled back for editing', async () => {
    const { ticket } = await setupTicket('BLOCKED_ERROR')
    // The first draft failed validation and the second was approved.
    saveSetupPlan(ticket.id, ticket.externalId)
    writeSetupReport(ticket.id, false)
    patchTicket(ticket.id, {
      errorMessage: 'npm ci failed',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'PREPARING_EXECUTION_ENV' } }),
    })
    const app = new Hono()
    app.route('/api', ticketRouter)
    const response = await app.request(`/api/tickets/${ticket.id}/edit-execution-setup-plan`, { method: 'POST' })
    expect(response.status).toBe(200)
    expect(status(ticket.id)).toBe('WAITING_EXECUTION_SETUP_APPROVAL')
    vi.mocked(sendTicketEvent).mockClear()

    expect(await passUnattendedGate(ticket.id, 'WAITING_EXECUTION_SETUP_APPROVAL')).toContain('taken back for editing')
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('finishes at pull request review without merging', async () => {
    const { ticket } = await setupTicket('WAITING_PR_REVIEW')
    patchTicket(ticket.id, { branchName: 'LOOP-1' })
    insertPhaseArtifact(ticket.id, {
      phase: 'CREATING_PULL_REQUEST',
      artifactType: 'pull_request_report',
      content: JSON.stringify({
        status: 'passed', prNumber: 7, prUrl: 'https://github.test/acme/repo/pull/7', prState: 'draft',
        headBranch: 'LOOP-1', baseBranch: 'main',
      }),
    })

    await passUnattendedGate(ticket.id, 'WAITING_PR_REVIEW')

    expect(status(ticket.id)).toBe('CLEANING_ENV')
    const report = JSON.parse(getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')?.content ?? '{}') as Record<string, unknown>
    expect(report).toMatchObject({ disposition: 'closed_unmerged', prNumber: 7, landedCommitSha: null, closedBy: 'system' })
    expect(listSkipEvents(ticket.id).map(event => event.skippedBy)).toEqual(['system'])
  })

  it('records the app, not the user, when a restart finishes a half-done close', async () => {
    const { ticket } = await setupTicket('WAITING_PR_REVIEW')
    patchTicket(ticket.id, { branchName: 'LOOP-1' })
    insertPhaseArtifact(ticket.id, {
      phase: 'INTEGRATING_CHANGES',
      artifactType: 'integration_report',
      content: JSON.stringify({ status: 'passed', candidateCommitSha: 'abc123' }),
    })
    const prReport = {
      status: 'passed' as const, prNumber: 7, prUrl: 'https://github.test/acme/repo/pull/7', prState: 'draft' as const,
      headBranch: 'LOOP-1', baseBranch: 'main', prHeadSha: 'abc123',
    }
    insertPhaseArtifact(ticket.id, { phase: 'CREATING_PULL_REQUEST', artifactType: 'pull_request_report', content: JSON.stringify(prReport) })
    // The daemon stopped after the decision was saved and before its receipt was.
    const runtime = getTicketByRef(ticket.id)?.runtime
    completeCloseUnmerged({
      ticketId: ticket.id,
      baseBranch: runtime?.baseBranch ?? '',
      headBranch: 'LOOP-1',
      candidateCommitSha: 'abc123',
      prReport: prReport as never,
      closedBy: 'system',
    })

    await syncWaitingPullRequestTicket(ticket.id)

    expect(status(ticket.id)).toBe('CLEANING_ENV')
    expect(listSkipEvents(ticket.id).map(event => event.skippedBy)).toEqual(['system'])
  })

  it('does nothing for a ticket that already left the gate', async () => {
    const { ticket } = await setupTicket('CODING')

    expect(await passUnattendedGate(ticket.id, 'WAITING_PRD_APPROVAL')).toBeNull()
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })
})
