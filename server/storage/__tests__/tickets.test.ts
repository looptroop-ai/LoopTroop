import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { initializeDatabase } from '../../db/init'
import { sqlite } from '../../db/index'
import { clearProjectDatabaseCache, getProjectDatabase } from '../../db/project'
import { readTicketMeta } from '../../ticket/metadata'
import * as ticketMetadata from '../../ticket/metadata'
import * as ticketFileStorage from '../../ticket/containedPath'
import { createFixtureRepoManager } from '../../test/fixtureRepo'
import { attachProject, getProjectContextById, updateProject } from '../projects'
import {
  createTicket,
  createManualQaImprovementTicket,
  DISPLAY_ONLY_MOCK_BRANCH_NAME,
  deleteTicket,
  findProjectExecutionBandConflict,
  getTicketByRef,
  getTicketPaths,
  insertPhaseArtifact,
  listTickets,
  listNonTerminalTickets,
  lockTicketStartConfiguration,
  patchTicket,
  recordTicketErrorOccurrence,
  rollbackTicketStartConfiguration,
  resolveLatestTicketErrorOccurrence,
  updateTicket,
} from '../tickets'
import { getTicketAiLogPath, getTicketDebugLogPath, normalizeFolderPath } from '../paths'
import {
  buildManualQaProjection,
  persistManualQaChecklist,
  persistManualQaSummary,
  reserveManualQaVersion,
} from '../../phases/manualQa'

const lockRepoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-ticket-lock-',
  files: {
    'README.md': '# LoopTroop Ticket Lock Test\n',
  },
})

const errorRepoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-ticket-error-',
  files: {
    'README.md': '# LoopTroop Ticket Error Test\n',
  },
})

const mockRepoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-ticket-mock-',
  files: {
    'README.md': '# LoopTroop Mock Ticket Test\n',
  },
})

describe('ticket start configuration locking', () => {
  beforeEach(() => {
    clearProjectDatabaseCache()
    initializeDatabase()
    sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
  })

  afterAll(() => {
    clearProjectDatabaseCache()
    lockRepoManager.cleanup()
  })

  it('does not advance the ticket counter when the insert fails', async () => {
    // Attached IDs and each project's local ID belong to separate databases.
    attachProject({ folderPath: lockRepoManager.createRepo(), name: 'Other', shortname: 'OTHER' })
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'LOOP' })
    const { getProjectContextById } = await import('../projects')
    const { projects, tickets } = await import('../../db/schema')
    const { eq } = await import('drizzle-orm')

    const first = createTicket({ projectId: project.id, title: 'First' })
    expect(first.externalId).toBe('LOOP-1')

    // The next id is already taken, so the insert fails after the counter has
    // been advanced. Apart, the two statements burn a number every time.
    const context = getProjectContextById(project.id)!
    expect(context.project.id).not.toBe(project.id)
    context.projectDb.update(tickets)
      .set({ externalId: 'LOOP-2' })
      .where(eq(tickets.externalId, first.externalId))
      .run()

    expect(() => createTicket({ projectId: project.id, title: 'Collides' })).toThrow()

    const counterAfter = context.projectDb.select().from(projects).where(eq(projects.id, context.project.id)).get()?.ticketCounter
    expect(counterAfter).toBe(1)
  })

  it.each(['.ticket', '.ticket/runtime'])('rolls back a draft and its counter when %s materialization is unsafe', async (unsafePath) => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'LOOP' })
    const { getProjectContextById } = await import('../projects')
    const { projects, tickets } = await import('../../db/schema')
    const { eq } = await import('drizzle-orm')
    const reserved = join(repoDir, '.looptroop', 'worktrees', 'LOOP-1')
    const outside = join(repoDir, 'outside-ticket')
    mkdirSync(reserved, { recursive: true })
    mkdirSync(outside)
    if (unsafePath === '.ticket/runtime') mkdirSync(join(reserved, '.ticket'))
    symlinkSync(outside, join(reserved, unsafePath), 'junction')

    expect(() => createTicket({ projectId: project.id, title: 'Unsafe destination' })).toThrow()
    const context = getProjectContextById(project.id)!
    expect(context.projectDb.select().from(tickets).all()).toHaveLength(0)
    expect(context.projectDb.select().from(projects).where(eq(projects.id, context.project.id)).get()?.ticketCounter).toBe(0)
    expect(existsSync(join(outside, 'meta', 'ticket.meta.json'))).toBe(false)
    expect(existsSync(join(outside, 'state.yaml'))).toBe(false)
  })

  it('persists the started model selection into ticket metadata and blocks later model changes', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({
      folderPath: repoDir,
      name: 'LoopTroop',
      shortname: 'LOOP',
    })
    const ticket = createTicket({
      projectId: project.id,
      title: 'Freeze ticket council',
      description: 'Ticket models should lock when work starts.',
    })

    const startedAt = '2026-03-13T12:00:00.000Z'
    const lockedMainImplementer = 'openai/gpt-5-codex'
    const lockedCouncilMembers = ['openai/gpt-5-codex', 'openai/gpt-5-mini']

    const lockedTicket = lockTicketStartConfiguration(ticket.id, {
      branchName: ticket.externalId,
      startedAt,
      lockedMainImplementer,
      lockedCouncilMembers,
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    })

    expect(lockedTicket?.lockedMainImplementer).toBe(lockedMainImplementer)
    expect(lockedTicket?.lockedCouncilMembers).toEqual(lockedCouncilMembers)
    expect(lockedTicket?.lockedCoverageFollowUpBudgetPercent).toBe(20)
    expect(lockedTicket?.lockedMaxCoveragePasses).toBe(2)
    expect(lockedTicket?.lockedMaxPrdCoveragePasses).toBe(5)
    expect(lockedTicket?.lockedMaxBeadsCoveragePasses).toBe(5)
    expect(lockedTicket?.lockedStructuredRetryCount).toBe(3)
    expect(lockedTicket?.lockedManualQaEnabled).toBe(false)
    expect(lockedTicket?.lockedManualQaSource).toBe('profile')
    expect(lockedTicket?.lockedGitHookPolicy).toBe('validate_advisory')
    expect(lockedTicket?.lockedGitHookPolicySource).toBe('profile')
    expect(lockedTicket?.startedAt).toBe(startedAt)

    const meta = readTicketMeta(repoDir, ticket.externalId)
    expect(meta.startedAt).toBe(startedAt)
    expect(meta.lockedMainImplementer).toBe(lockedMainImplementer)
    expect(meta.lockedCouncilMembers).toEqual(lockedCouncilMembers)

    const repeatedLock = lockTicketStartConfiguration(ticket.id, {
      branchName: ticket.externalId,
      startedAt: '2026-03-13T13:00:00.000Z',
      lockedMainImplementer,
      lockedCouncilMembers,
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    })

    expect(repeatedLock?.startedAt).toBe(startedAt)
    expect(readTicketMeta(repoDir, ticket.externalId).startedAt).toBe(startedAt)

    expect(() => patchTicket(ticket.id, {
      lockedMainImplementer: 'anthropic/claude-sonnet-4',
    })).toThrow(/immutable after start/i)

    expect(() => patchTicket(ticket.id, {
      lockedCouncilMembers: JSON.stringify(['openai/gpt-5-codex', 'anthropic/claude-sonnet-4']),
    })).toThrow(/immutable after start/i)

    // Reordering the same members is the case a set comparison let through.
    // `members[0]` is the main implementer, so a permutation changes who
    // implements the ticket and has to fail the lock like any other change.
    expect(() => patchTicket(ticket.id, {
      lockedCouncilMembers: JSON.stringify([...lockedCouncilMembers].reverse()),
    })).toThrow(/immutable after start/i)

    // The same roster in the same order is not a change.
    expect(() => patchTicket(ticket.id, {
      lockedCouncilMembers: JSON.stringify(lockedCouncilMembers),
    })).not.toThrow()

    expect(() => patchTicket(ticket.id, {
      lockedManualQaEnabled: true,
    })).toThrow(/Manual QA configuration is immutable after start/i)

    expect(() => patchTicket(ticket.id, {
      lockedGitHookPolicy: 'observe_only',
    })).toThrow(/Git hook configuration is immutable after start/i)

    const progressUpdate = patchTicket(ticket.id, {
      percentComplete: 25,
    })

    expect(progressUpdate?.percentComplete).toBe(25)
    expect(getTicketByRef(ticket.id)?.lockedCouncilMembers).toEqual(lockedCouncilMembers)
    // getTicketPaths derives from the stored project root, which was normalized
    // on attach; repoDir is the raw fixture path and differs on Windows.
    const normalizedRepoDir = normalizeFolderPath(repoDir)
    expect(getTicketPaths(ticket.id)?.debugLogPath).toBe(getTicketDebugLogPath(normalizedRepoDir, ticket.externalId))
    expect(getTicketPaths(ticket.id)?.aiLogPath).toBe(getTicketAiLogPath(normalizedRepoDir, ticket.externalId))
  })

  it('restores metadata when the database lock fails and allows a later start retry', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'RETRY' })
    const ticket = createTicket({ projectId: project.id, title: 'Retry configuration lock' })
    const context = getProjectContextById(project.id)!
    const input = {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    }
    const beforeMeta = readTicketMeta(repoDir, ticket.externalId)

    context.projectDb.$client.exec('PRAGMA query_only = ON')
    try {
      expect(() => lockTicketStartConfiguration(ticket.id, input)).toThrow()
    } finally {
      context.projectDb.$client.exec('PRAGMA query_only = OFF')
    }

    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: null,
      startedAt: null,
      lockedMainImplementer: null,
      lockedCouncilMembers: [],
    })
    expect(readTicketMeta(repoDir, ticket.externalId)).toEqual(beforeMeta)

    expect(lockTicketStartConfiguration(ticket.id, input)).toMatchObject({
      status: 'DRAFT',
      startedAt: input.startedAt,
      lockedMainImplementer: input.lockedMainImplementer,
      lockedCouncilMembers: input.lockedCouncilMembers,
    })
    expect(readTicketMeta(repoDir, ticket.externalId)).toMatchObject({
      startedAt: input.startedAt,
      lockedMainImplementer: input.lockedMainImplementer,
      lockedCouncilMembers: input.lockedCouncilMembers,
    })
  })

  it('replaces a provisional DRAFT lock when a retry changes start settings', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'DRAFTRETRY' })
    const ticket = createTicket({ projectId: project.id, title: 'Retry provisional configuration' })
    const initial = {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    }
    lockTicketStartConfiguration(ticket.id, initial)

    const retry = {
      ...initial,
      startedAt: '2026-09-28T11:00:00.000Z',
      lockedMainImplementer: 'anthropic/claude-sonnet-4',
      lockedCouncilMembers: ['anthropic/claude-sonnet-4', 'openai/gpt-5-mini'],
      lockedManualQaEnabled: true,
      lockedManualQaSource: 'ticket' as const,
    }
    expect(lockTicketStartConfiguration(ticket.id, retry)).toMatchObject({
      status: 'DRAFT',
      startedAt: retry.startedAt,
      lockedMainImplementer: retry.lockedMainImplementer,
      lockedCouncilMembers: retry.lockedCouncilMembers,
      lockedManualQaEnabled: true,
    })
    expect(readTicketMeta(repoDir, ticket.externalId)).toMatchObject({
      startedAt: retry.startedAt,
      lockedMainImplementer: retry.lockedMainImplementer,
      lockedCouncilMembers: retry.lockedCouncilMembers,
    })
  })

  it('keeps start locks when rollback is requested after the ticket leaves DRAFT', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'ROLLBACKSTATE' })
    const ticket = createTicket({ projectId: project.id, title: 'Preserve a started ticket' })
    const input = {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    }
    lockTicketStartConfiguration(ticket.id, input)
    const metadataBefore = readTicketMeta(repoDir, ticket.externalId)
    patchTicket(ticket.id, { status: 'SCANNING_RELEVANT_FILES' })

    expect(rollbackTicketStartConfiguration(ticket.id)).toBeUndefined()
    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'SCANNING_RELEVANT_FILES',
      lockedMainImplementer: input.lockedMainImplementer,
      lockedCouncilMembers: input.lockedCouncilMembers,
    })
    expect(readTicketMeta(repoDir, ticket.externalId)).toEqual(metadataBefore)
  })

  it('keeps start locks when the ticket advances between rollback preflight and its transaction', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'ROLLBACKRACE' })
    const ticket = createTicket({ projectId: project.id, title: 'Preserve a concurrent start' })
    const input = {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    }
    lockTicketStartConfiguration(ticket.id, input)
    const context = getProjectContextById(project.id)!
    const originalTransaction = context.projectDb.transaction.bind(context.projectDb)
    vi.spyOn(context.projectDb, 'transaction').mockImplementationOnce((callback) => {
      patchTicket(ticket.id, { status: 'SCANNING_RELEVANT_FILES' })
      return originalTransaction(callback)
    })

    expect(rollbackTicketStartConfiguration(ticket.id)).toBeUndefined()
    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'SCANNING_RELEVANT_FILES',
      lockedMainImplementer: input.lockedMainImplementer,
      lockedCouncilMembers: input.lockedCouncilMembers,
    })
    expect(readTicketMeta(repoDir, ticket.externalId)).toMatchObject({
      startedAt: input.startedAt,
      lockedMainImplementer: input.lockedMainImplementer,
      lockedCouncilMembers: input.lockedCouncilMembers,
    })
  })

  it('keeps ticket reads available and preserves corrupt metadata when locking is refused', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'CORRUPT' })
    const ticket = createTicket({ projectId: project.id, title: 'Recover corrupt metadata' })
    const metadataPath = join(getTicketPaths(ticket.id)!.ticketDir, 'meta', 'ticket.meta.json')
    writeFileSync(metadataPath, '{bad')

    expect(getTicketByRef(ticket.id)?.id).toBe(ticket.id)
    expect(listTickets(project.id).map(({ id }) => id)).toContain(ticket.id)

    writeFileSync(metadataPath, '{bad')
    expect(() => lockTicketStartConfiguration(ticket.id, {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    })).toThrow(SyntaxError)

    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: null,
      startedAt: null,
      lockedMainImplementer: null,
      lockedCouncilMembers: [],
    })
    expect(readFileSync(metadataPath, 'utf8')).toBe('{bad')
  })

  it('does not replace ticket metadata when reading it for a lock fails', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'READFAIL' })
    const ticket = createTicket({ projectId: project.id, title: 'Preserve unreadable metadata' })
    const metadataPath = join(getTicketPaths(ticket.id)!.ticketDir, 'meta', 'ticket.meta.json')
    rmSync(metadataPath)
    mkdirSync(metadataPath)

    expect(() => lockTicketStartConfiguration(ticket.id, {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    })).toThrow('Expected a regular file without a replaced link')

    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: null,
      startedAt: null,
      lockedMainImplementer: null,
      lockedCouncilMembers: [],
    })
    expect(existsSync(metadataPath)).toBe(true)
  })

  it('clears the database lock before a metadata-clear failure and can retry', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'ROLLBACK' })
    const ticket = createTicket({ projectId: project.id, title: 'Retry start rollback' })
    const input = {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    }
    lockTicketStartConfiguration(ticket.id, input)
    vi.spyOn(ticketFileStorage, 'writeProjectTicketFile').mockImplementationOnce(() => {
      throw new Error('Metadata volume is temporarily unavailable')
    })

    expect(() => rollbackTicketStartConfiguration(ticket.id)).toThrow('Metadata volume is temporarily unavailable')
    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: null,
      startedAt: null,
      lockedMainImplementer: null,
      lockedCouncilMembers: [],
    })
    expect(readTicketMeta(repoDir, ticket.externalId)).toMatchObject({
      startedAt: input.startedAt,
      lockedMainImplementer: input.lockedMainImplementer,
      lockedCouncilMembers: input.lockedCouncilMembers,
    })

    expect(rollbackTicketStartConfiguration(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: null,
      startedAt: null,
      lockedMainImplementer: null,
      lockedCouncilMembers: [],
    })
    expect(readTicketMeta(repoDir, ticket.externalId)).not.toHaveProperty('lockedMainImplementer')
  })

  it('leaves metadata untouched when the database reset fails', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'ROLLBACKRACE' })
    const ticket = createTicket({ projectId: project.id, title: 'Protect rollback consistency' })
    const context = getProjectContextById(project.id)!
    lockTicketStartConfiguration(ticket.id, {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    })
    context.projectDb.$client.exec('PRAGMA query_only = ON')
    try {
      expect(() => rollbackTicketStartConfiguration(ticket.id)).toThrow()
    } finally {
      context.projectDb.$client.exec('PRAGMA query_only = OFF')
    }

    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
    })
    expect(readTicketMeta(repoDir, ticket.externalId)).toMatchObject({
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
    })

    expect(rollbackTicketStartConfiguration(ticket.id)).toMatchObject({
      status: 'DRAFT',
      lockedMainImplementer: null,
      lockedCouncilMembers: [],
    })
  })

  it('rolls back SQLite changes when the restored ticket is no longer DRAFT', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'ROLLBACKSTATUS' })
    const ticket = createTicket({ projectId: project.id, title: 'Reject a changed rollback status' })
    const context = getProjectContextById(project.id)!
    const trigger = 'force_non_draft_during_ticket_start_rollback'
    lockTicketStartConfiguration(ticket.id, {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    })
    context.projectDb.$client.exec(`
      CREATE TRIGGER ${trigger} AFTER UPDATE OF locked_main_implementer ON tickets
      WHEN NEW.locked_main_implementer IS NULL
      BEGIN
        UPDATE tickets SET status = 'SCANNING_RELEVANT_FILES' WHERE id = NEW.id;
      END;
    `)
    try {
      expect(() => rollbackTicketStartConfiguration(ticket.id))
        .toThrow(`Ticket ${ticket.id} is not in DRAFT status during start rollback`)
    } finally {
      context.projectDb.$client.exec(`DROP TRIGGER ${trigger}`)
    }

    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: ticket.externalId,
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
    })
    expect(readTicketMeta(repoDir, ticket.externalId)).toMatchObject({
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
    })
  })

  it('validates required start models and keeps locked council variants immutable', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'VAR' })
    const ticket = createTicket({ projectId: project.id, title: 'Lock model variants' })
    const lock = {
      branchName: ticket.externalId,
      startedAt: '2026-09-28T10:00:00.000Z',
      lockedMainImplementer: 'openai/gpt-5-codex',
      lockedCouncilMembers: ['openai/gpt-5-codex', 'openai/gpt-5-mini'],
      lockedInterviewQuestions: 50,
      lockedCoverageFollowUpBudgetPercent: 20,
      lockedMaxCoveragePasses: 2,
      lockedMaxPrdCoveragePasses: 5,
      lockedMaxBeadsCoveragePasses: 5,
      lockedStructuredRetryCount: 3,
    }

    expect(() => lockTicketStartConfiguration(ticket.id, {
      ...lock,
      lockedMainImplementer: '   ',
    })).toThrow('Locked main implementer is required.')
    expect(() => lockTicketStartConfiguration(ticket.id, {
      ...lock,
      lockedCouncilMembers: [],
    })).toThrow('Locked council members are required.')

    const variants = {
      'openai/gpt-5-codex': 'high',
      'openai/gpt-5-mini': 'medium',
    }
    expect(lockTicketStartConfiguration(ticket.id, {
      ...lock,
      lockedMainImplementerVariant: 'high',
      lockedCouncilMemberVariants: variants,
    })?.lockedCouncilMemberVariants).toEqual(variants)

    expect(() => patchTicket(ticket.id, {
      lockedMainImplementerVariant: 'low',
    })).toThrow(/immutable after start/i)
    expect(() => patchTicket(ticket.id, {
      lockedCouncilMemberVariants: JSON.stringify({ ...variants, 'anthropic/claude-sonnet-4': 'high' }),
    })).toThrow(/immutable after start/i)
    expect(() => patchTicket(ticket.id, {
      lockedCouncilMemberVariants: JSON.stringify({ ...variants, 'openai/gpt-5-mini': 'low' }),
    })).toThrow(/immutable after start/i)
    expect(() => patchTicket(ticket.id, { lockedCouncilMemberVariants: null }))
      .toThrow(/immutable after start/i)
    expect(() => patchTicket(ticket.id, { lockedCouncilMemberVariants: JSON.stringify(variants) })).not.toThrow()
  })

  it('rejects invalid storage-level ticket input and blank Manual QA improvement identifiers', () => {
    expect(() => createTicket({ projectId: 1, title: '' })).toThrow(/Invalid createTicket input: title/)
    const input = {
      projectId: 1,
      originId: 'origin-one',
      actionId: 'action-one',
      title: 'Improvement',
      description: 'Follow-up work',
      manualQaEnabled: true,
    }
    expect(() => createManualQaImprovementTicket({ ...input, originId: '  ' }))
      .toThrow('Manual QA improvement creation requires origin and action IDs.')
    expect(() => createManualQaImprovementTicket({ ...input, actionId: '\t' }))
      .toThrow('Manual QA improvement creation requires origin and action IDs.')
  })

  it('keeps Git hook policy project-owned for Draft tickets', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({
      folderPath: repoDir,
      name: 'LoopTroop Hook Settings',
      shortname: 'HOOK',
      gitHookPolicy: 'observe_only',
    })
    const ticket = createTicket({ projectId: project.id, title: 'Project hook policy' })

    expect(ticket).toMatchObject({
      effectiveGitHookPolicy: 'observe_only',
      effectiveGitHookPolicySource: 'project',
    })
    expect(ticket).not.toHaveProperty('gitHookPolicy')
    updateProject(project.id, { gitHookPolicy: 'use_native_hooks' })
    expect(getTicketByRef(ticket.id)).toMatchObject({
      effectiveGitHookPolicy: 'use_native_hooks',
      effectiveGitHookPolicySource: 'project',
    })
  })

  it('asks for a fresh base branch before deciding whether to delete the ticket branch', async () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'SAFE' })
    const ticket = createTicket({ projectId: project.id, title: 'Fresh base branch on delete' })
    const resolveBase = vi.spyOn(ticketMetadata, 'resolveTicketBaseBranch')
    try {
      expect(await deleteTicket(ticket.id)).toBe(true)
      expect(resolveBase).toHaveBeenCalledWith(expect.any(String), ticket.externalId, { fresh: true })
    } finally {
      resolveBase.mockRestore()
    }
  })

  it('falls back to the detected base branch and unlinks an aliased ticket worktree without following it', async () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'SAFE' })
    const ticket = createTicket({ projectId: project.id, title: 'Remove a replaced worktree alias' })
    const worktreePath = join(repoDir, '.looptroop', 'worktrees', ticket.externalId)
    const outsidePath = join(repoDir, 'outside-worktree')
    mkdirSync(outsidePath)
    writeFileSync(join(outsidePath, 'keep.txt'), 'user data')
    rmSync(worktreePath, { recursive: true, force: true })
    symlinkSync(outsidePath, worktreePath, 'junction')

    expect(await deleteTicket(ticket.id)).toBe(true)
    expect(getTicketByRef(ticket.id)).toBeUndefined()
    expect(existsSync(worktreePath)).toBe(false)
    expect(existsSync(join(outsidePath, 'keep.txt'))).toBe(true)
  })

  it('keeps ticket data when filesystem cleanup fails after the database deletion', async () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'SAFE' })
    const ticket = createTicket({ projectId: project.id, title: 'Retain data after refused cleanup' })
    const worktreesRoot = join(repoDir, '.looptroop', 'worktrees')
    const savedWorktreesRoot = join(repoDir, '.looptroop', 'worktrees-saved')
    const outsidePath = join(repoDir, 'outside-worktrees')
    const retainedMetaPath = join(worktreesRoot, ticket.externalId, '.ticket', 'meta', 'ticket.meta.json')
    let warningCalls: unknown[][] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      renameSync(worktreesRoot, savedWorktreesRoot)
      mkdirSync(outsidePath)
      symlinkSync(outsidePath, worktreesRoot, 'junction')
      expect(await deleteTicket(ticket.id)).toBe(true)
      warningCalls = [...warn.mock.calls]
    } finally {
      warn.mockRestore()
      rmSync(worktreesRoot, { recursive: true, force: true })
      if (existsSync(savedWorktreesRoot)) renameSync(savedWorktreesRoot, worktreesRoot)
    }

    expect(warningCalls).toHaveLength(1)
    expect(warningCalls[0]?.[0]).toContain('Filesystem cleanup failed')
    expect(getTicketByRef(ticket.id)).toBeUndefined()
    expect(existsSync(retainedMetaPath)).toBe(true)
  })

  it('recovers the same improvement ticket after database creation but before origin files exist', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'Manual QA recovery', shortname: 'MQR' })
    const first = createManualQaImprovementTicket({
      projectId: project.id,
      originId: 'manual-qa:MQR-1:v1:improvement-one',
      actionId: 'submit-one',
      title: 'Follow-up improvement',
      description: 'Keep the selected filter.',
      priority: 2,
      manualQaEnabled: true,
    })
    // This return point represents the crash window before operations.ts writes
    // `.ticket/meta/manual-qa-origin.json` and copies evidence.
    rmSync(getTicketPaths(first.id)!.ticketDir, { recursive: true, force: true })
    const restored = createManualQaImprovementTicket({
      projectId: project.id,
      originId: 'manual-qa:MQR-1:v1:improvement-one',
      actionId: 'submit-one',
      title: 'Follow-up improvement',
      description: 'Keep the selected filter.',
      priority: 2,
      manualQaEnabled: true,
    })
    expect(restored.id).toBe(first.id)
    expect(restored.externalId).toBe(first.externalId)
    expect(restored.priority).toBe(2)
    expect(restored.manualQaOverride).toBe(true)
    expect(readTicketMeta(repoDir, restored.externalId).externalId).toBe(restored.externalId)
  })

  it('projects loop-aware visited statuses with a monotonic workflow revision', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'VIS' })
    const ticket = createTicket({ projectId: project.id, title: 'Visit Manual QA twice' })

    patchTicket(ticket.id, { status: 'RUNNING_FINAL_TEST' })
    patchTicket(ticket.id, { status: 'GENERATING_QA_CHECKLIST' })
    patchTicket(ticket.id, { status: 'WAITING_MANUAL_QA' })
    const waiting = getTicketByRef(ticket.id)
    patchTicket(ticket.id, { status: 'CODING' })
    const looped = getTicketByRef(ticket.id)

    expect(waiting?.workflowRevision).toBe(3)
    expect(looped?.workflowRevision).toBe(4)
    expect(looped?.visitedStatuses).toEqual([
      'DRAFT',
      'RUNNING_FINAL_TEST',
      'GENERATING_QA_CHECKLIST',
      'WAITING_MANUAL_QA',
      'CODING',
    ])
  })

  it('decodes append-only Manual QA artifact envelopes in public and runtime projections', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'QAP' })
    const ticket = createTicket({ projectId: project.id, title: 'Project Manual QA outcome' })
    insertPhaseArtifact(ticket.id, {
      phase: 'RUNNING_FINAL_TEST',
      artifactType: 'final_test_report',
      content: JSON.stringify({ status: 'passed', passed: true }),
    })
    insertPhaseArtifact(ticket.id, {
      phase: 'WAITING_MANUAL_QA',
      artifactType: 'manual_qa_summary',
      content: JSON.stringify({
        idempotencyKey: '2:created_fixes',
        value: { version: 2, outcome: 'created_fixes' },
      }),
    })

    const projected = getTicketByRef(ticket.id)
    expect(projected?.manualQa).toMatchObject({
      activeVersion: null,
      completedRoundCount: 1,
      latestOutcome: 'created_fixes',
    })
    expect(projected?.runtime.finalTestStatus).toBe('pending')

    insertPhaseArtifact(ticket.id, {
      phase: 'GENERATING_QA_CHECKLIST',
      artifactType: 'manual_qa_generation_reservation',
      content: JSON.stringify({ version: 3, state: 'reserved' }),
    })
    expect(getTicketByRef(ticket.id)?.manualQa).toMatchObject({
      activeVersion: 3,
      artifactAvailability: { checklist: false, results: false, coverage: false, summary: false },
    })

    insertPhaseArtifact(ticket.id, {
      phase: 'GENERATING_QA_CHECKLIST',
      artifactType: 'manual_qa_checklist',
      content: JSON.stringify({ version: 3, artifact: 'manual_qa_checklist' }),
    })
    expect(getTicketByRef(ticket.id)?.manualQa).toMatchObject({
      activeVersion: 3,
      artifactAvailability: { checklist: true, results: false, coverage: false, summary: false },
    })
  })

  it('indexes Manual QA rounds with artifact availability and phase-attempt identity', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'Manual QA versions', shortname: 'MQV' })
    const ticket = createTicket({ projectId: project.id, title: 'Read prior Manual QA while generating' })
    const ticketDir = getTicketPaths(ticket.id)!.ticketDir
    persistManualQaChecklist(ticketDir, {
      schemaVersion: 1,
      artifact: 'manual_qa_checklist',
      ticketId: ticket.externalId,
      version: 1,
      generatedAt: '2026-07-13T00:00:00.000Z',
      summary: 'Verify the first round.',
      notApplicablePrdRefs: [],
      items: [{
        id: 'qa-v1-001',
        lineageId: 'first-round',
        priorItemIds: [],
        title: 'Verify behavior',
        source: 'prd',
        behavior: 'The behavior remains visible.',
        severity: 'required',
        recheckState: 'new',
        prerequisites: [],
        actions: ['Exercise the behavior.'],
        expectedResult: 'The behavior is visible.',
        watchNotes: [],
        beadRefs: [],
        prdRefs: [],
      }],
    })
    persistManualQaSummary(ticketDir, {
      schemaVersion: 1,
      artifact: 'manual_qa_summary',
      ticketId: ticket.externalId,
      version: 1,
      outcome: 'passed',
      createdFixBeadIds: [],
      improvementTicketIds: [],
      waivedItemIds: [],
      waivedItems: [],
      startedAt: '2026-07-13T00:00:00.000Z',
      completedAt: '2026-07-13T00:01:00.000Z',
      durationMs: 60_000,
      itemCounts: { pass: 1, fail: 0, waive: 0, improvement: 0, pending: 0 },
      requiredItemCount: 1,
      optionalItemCount: 0,
      evidenceCount: 0,
      nextAction: 'integrate',
      coverage: { covered: 0, partiallyCovered: 0, uncovered: 0, notApplicable: 0 },
      modelCapability: null,
    })
    insertPhaseArtifact(ticket.id, {
      phase: 'WAITING_MANUAL_QA',
      artifactType: 'manual_qa_summary',
      content: JSON.stringify({ version: 1, outcome: 'passed' }),
    })
    reserveManualQaVersion(ticketDir, ticket.id, 2, 'generation-v2')

    expect(buildManualQaProjection(ticket.id)).toMatchObject({
      activeVersion: 2,
      completedRoundCount: 1,
      artifactAvailable: false,
      versions: [
        {
          version: 1,
          status: 'completed',
          artifactAvailable: true,
          phaseAttempt: 1,
          outcome: 'passed',
          completedAt: '2026-07-13T00:01:00.000Z',
        },
        {
          version: 2,
          status: 'generating',
          artifactAvailable: false,
          phaseAttempt: null,
          outcome: null,
          completedAt: null,
        },
      ],
    })
  })

  it('allows ticket Manual QA overrides only while Draft', () => {
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'OVR' })
    const ticket = createTicket({ projectId: project.id, title: 'Draft override', manualQaOverride: null })

    expect(updateTicket(ticket.id, { manualQaOverride: true })?.manualQaOverride).toBe(true)
    expect(updateTicket(ticket.id, { aiQuestionsOverride: true, aiQuestionWindowOverride: 180_000 }))
      .toMatchObject({ aiQuestionsOverride: true, aiQuestionWindowOverride: 180_000 })
    patchTicket(ticket.id, { status: 'SCANNING_RELEVANT_FILES' })
    expect(() => updateTicket(ticket.id, { manualQaOverride: false })).toThrow(/DRAFT status/)
    expect(() => updateTicket(ticket.id, { aiQuestionsOverride: false })).toThrow(/DRAFT status/)
    expect(() => updateTicket(ticket.id, { aiQuestionWindowOverride: 120_000 })).toThrow(/DRAFT status/)
    expect(() => patchTicket(ticket.id, { manualQaOverride: null })).toThrow(/DRAFT status/)
    expect(() => patchTicket(ticket.id, { aiQuestionsOverride: false })).toThrow(/DRAFT status/)
    expect(() => patchTicket(ticket.id, { aiQuestionWindowOverride: 120_000 })).toThrow(/DRAFT status/)
    expect(getTicketByRef(ticket.id)?.manualQaOverride).toBe(true)
  })

  it('keeps already-started tickets with missing Manual QA locks disabled', () => {
    sqlite.exec('INSERT INTO profiles (manual_qa_enabled) VALUES (1)')
    const repoDir = lockRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'LEG' })
    const ticket = createTicket({ projectId: project.id, title: 'Legacy active ticket' })
    patchTicket(ticket.id, {
      status: 'CODING',
      startedAt: '2026-07-01T00:00:00.000Z',
      lockedManualQaEnabled: null,
      lockedManualQaSource: null,
    })

    expect(getTicketByRef(ticket.id)).toMatchObject({
      effectiveManualQaEnabled: false,
      effectiveManualQaSource: 'profile',
    })
  })
})

describe('display-only mock tickets', () => {
  beforeEach(() => {
    clearProjectDatabaseCache()
    initializeDatabase()
    sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
  })

  afterAll(() => {
    clearProjectDatabaseCache()
    mockRepoManager.cleanup()
  })

  it('keeps mock tickets visible, cancelable, and excluded from startup hydration', () => {
    const repoDir = mockRepoManager.createRepo()
    const project = attachProject({
      folderPath: repoDir,
      name: 'LoopTroop',
      shortname: 'LOOP',
    })

    const mockTicket = createTicket({
      projectId: project.id,
      title: 'Display-only mock',
      description: 'Mock tickets should not run.',
    })
    patchTicket(mockTicket.id, {
      branchName: DISPLAY_ONLY_MOCK_BRANCH_NAME,
      status: 'SCANNING_RELEVANT_FILES',
    })

    const realTicket = createTicket({
      projectId: project.id,
      title: 'Real running ticket',
      description: 'Real tickets should still hydrate.',
    })
    patchTicket(realTicket.id, {
      status: 'SCANNING_RELEVANT_FILES',
    })

    expect(getTicketByRef(mockTicket.id)?.availableActions).toEqual(['cancel'])
    expect(getTicketByRef(mockTicket.id)?.isDisplayOnlyMock).toBe(true)
    expect(getTicketByRef(realTicket.id)?.isDisplayOnlyMock).toBe(false)
    expect(getTicketByRef(realTicket.id)?.availableActions.length).toBeGreaterThan(0)
    expect(listNonTerminalTickets().map((ticket) => ticket.id)).toEqual([realTicket.id])

    patchTicket(mockTicket.id, { status: 'CANCELED' })
    expect(getTicketByRef(mockTicket.id)?.availableActions).toEqual([])
  })

  it('ignores mock tickets when checking project execution-band conflicts', () => {
    const repoDir = mockRepoManager.createRepo()
    const project = attachProject({
      folderPath: repoDir,
      name: 'LoopTroop',
      shortname: 'LOOP',
    })

    const mockTicket = createTicket({
      projectId: project.id,
      title: 'Mock PR review ticket',
      description: 'This display-only mock should not reserve execution.',
    })
    patchTicket(mockTicket.id, {
      branchName: DISPLAY_ONLY_MOCK_BRANCH_NAME,
      status: 'WAITING_PR_REVIEW',
    })

    expect(findProjectExecutionBandConflict(project.id)).toBeNull()

    const realTicket = createTicket({
      projectId: project.id,
      title: 'Real execution ticket',
      description: 'This real ticket should still reserve execution.',
    })
    patchTicket(realTicket.id, {
      status: 'CODING',
    })

    expect(findProjectExecutionBandConflict(project.id)).toMatchObject({
      ticketId: realTicket.id,
      externalId: realTicket.externalId,
      status: 'CODING',
    })
  })
})

describe('ticket error occurrences', () => {
  beforeEach(() => {
    clearProjectDatabaseCache()
    initializeDatabase()
    sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
  })

  afterAll(() => {
    clearProjectDatabaseCache()
    errorRepoManager.cleanup()
  })

  it('rolls a status change back when its history row cannot be written', () => {
    const repoDir = errorRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'ERR' })
    const ticket = createTicket({ projectId: project.id, title: 'Atomic status change' })
    const before = getTicketByRef(ticket.id)!
    // A TEMP trigger lives on one connection: open it through the root the app uses, which on
    // Windows is normalized to forward slashes and so is not the same cache key as `repoDir`.
    const projectSqlite = getProjectDatabase(getProjectContextById(project.id)!.projectRoot).sqlite
    projectSqlite.exec(`CREATE TEMP TRIGGER fail_status_history BEFORE INSERT ON ticket_status_history
      BEGIN SELECT RAISE(ABORT, 'injected history failure'); END`)
    try {
      expect(() => patchTicket(ticket.id, { status: 'CANCELED', errorMessage: 'gone' })).toThrow()
    } finally {
      projectSqlite.exec('DROP TRIGGER fail_status_history')
    }
    const after = getTicketByRef(ticket.id)!
    expect(after.status).toBe(before.status)
    expect(after.errorMessage).toBe(before.errorMessage)
    expect(after.updatedAt).toBe(before.updatedAt)

    expect(patchTicket(ticket.id, { status: 'CANCELED' })?.status).toBe('CANCELED')
    const history = projectSqlite.prepare('SELECT previous_status, new_status FROM ticket_status_history ORDER BY id DESC LIMIT 1').get()
    expect(history).toEqual({ previous_status: before.status, new_status: 'CANCELED' })
  })

  it('filters error codes, ignores missing tickets, and safely drops malformed stored diagnostics', async () => {
    const repoDir = errorRepoManager.createRepo()
    const project = attachProject({ folderPath: repoDir, name: 'LoopTroop', shortname: 'ERR' })
    const ticket = createTicket({ projectId: project.id, title: 'Normalize stored failures' })
    const occurrence = recordTicketErrorOccurrence(ticket.id, {
      blockedFromStatus: 'CODING',
      errorMessage: 'A provider failure',
      errorCodes: [' PROVIDER_FAIL ', '', '   ', 17 as unknown as string],
      occurredAt: '2026-09-28T10:00:00.000Z',
    })!

    expect(occurrence.errorCodes).toEqual([' PROVIDER_FAIL '])
    expect(recordTicketErrorOccurrence('missing-ticket-ref', {
      blockedFromStatus: 'CODING',
      errorMessage: null,
    })).toBeUndefined()
    expect(resolveLatestTicketErrorOccurrence('missing-ticket-ref', {
      resolutionStatus: 'RETRIED',
      resumedToStatus: 'CODING',
    })).toBeUndefined()

    const { getProjectContextById } = await import('../projects')
    const { ticketErrorOccurrences } = await import('../../db/schema')
    const { eq } = await import('drizzle-orm')
    const context = getProjectContextById(project.id)!
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let warningCalls: unknown[][] = []
    const malformedDiagnostics = [
      JSON.stringify({ statusCode: 'not-a-number', detail: 'x'.repeat(250) }),
      JSON.stringify({ kind: 'unknown' }),
      'x'.repeat(250),
    ]

    try {
      for (const [index, raw] of malformedDiagnostics.entries()) {
        const activeOccurrence = index === 0
          ? occurrence
          : recordTicketErrorOccurrence(ticket.id, {
            blockedFromStatus: 'CODING',
            errorMessage: 'A provider failure',
          })!
        context.projectDb.update(ticketErrorOccurrences)
          .set({ diagnosticDetails: raw })
          .where(eq(ticketErrorOccurrences.id, activeOccurrence.id))
          .run()
        expect(resolveLatestTicketErrorOccurrence(ticket.id, {
          resolutionStatus: 'RETRIED',
          resumedToStatus: 'CODING',
          resolvedAt: `2026-09-28T10:0${index + 1}:00.000Z`,
        })?.diagnostics).toBeNull()
      }
    } finally {
      warningCalls = [...warn.mock.calls]
      warn.mockRestore()
    }

    expect(warningCalls).toHaveLength(3)
    expect(warningCalls[0]?.[0]).toContain('...')
    expect(warningCalls[1]?.[0]).toContain('Invalid stored diagnostics payload')
    expect(warningCalls[2]?.[0]).toContain('Failed to parse stored diagnostics JSON')

    expect(resolveLatestTicketErrorOccurrence(ticket.id, {
      resolutionStatus: 'RETRIED',
      resumedToStatus: 'CODING',
    })).toBeUndefined()
  })

  it('persists sanitized connection context for current and resolved error occurrences', () => {
    const project = attachProject({
      folderPath: errorRepoManager.createRepo(),
      name: 'LoopTroop',
      shortname: 'LOOP',
    })
    const ticket = createTicket({
      projectId: project.id,
      title: 'Retain connection diagnostics',
      description: 'Connection context should remain available in error history.',
    })
    const occurrence = recordTicketErrorOccurrence(ticket.id, {
      blockedFromStatus: 'VERIFYING_PRD_COVERAGE',
      errorMessage: 'PRD coverage revision could not finish.',
      diagnostics: {
        kind: 'transport',
        source: 'opencode',
        summary: 'Communication with OpenCode failed.',
        sessionId: 'ses-connection-failure',
        operation: 'Waiting for the session to become idle',
        transportCode: 'ECONNRESET',
        causeMessage: 'socket closed; Authorization: Bearer privatevalue123',
        errorName: 'TypeError',
        stackTrace: 'TypeError: fetch failed\n    at probe (doctor.ts:1)\naccess_token=privatevalue456',
        failedChecks: [{
          name: 'OpenCode Execution Capability',
          category: 'connectivity',
          message: 'Execution-mode probe failed: fetch failed',
          details: 'refresh_token=privatevalue789',
        }],
      },
    })
    const expectedDiagnostics = {
      operation: 'Waiting for the session to become idle',
      transportCode: 'ECONNRESET',
      causeMessage: 'socket closed; Authorization: [redacted]',
      errorName: 'TypeError',
      stackTrace: 'TypeError: fetch failed\n    at probe (doctor.ts:1)\naccess_token=[redacted]',
      failedChecks: [{
        name: 'OpenCode Execution Capability',
        category: 'connectivity',
        message: 'Execution-mode probe failed: fetch failed',
        details: 'refresh_token=[redacted]',
      }],
    }

    expect(occurrence?.diagnostics).toMatchObject(expectedDiagnostics)
    expect(getTicketByRef(ticket.id)?.errorOccurrences[0]?.diagnostics).toMatchObject(expectedDiagnostics)
    resolveLatestTicketErrorOccurrence(ticket.id, {
      resolutionStatus: 'RETRIED',
      resumedToStatus: 'VERIFYING_PRD_COVERAGE',
    })
    expect(getTicketByRef(ticket.id)?.errorOccurrences[0]?.diagnostics).toMatchObject(expectedDiagnostics)
  })

  it('records repeated block/retry cycles as append-only occurrences and exposes them on the public ticket', () => {
    const repoDir = errorRepoManager.createRepo()
    const project = attachProject({
      folderPath: repoDir,
      name: 'LoopTroop',
      shortname: 'LOOP',
    })
    const ticket = createTicket({
      projectId: project.id,
      title: 'Track repeated errors',
      description: 'Repeated block/retry cycles should keep historical incidents.',
    })

    const firstErrorAt = '2026-03-13T12:00:00.000Z'
    const firstBlocked = recordTicketErrorOccurrence(ticket.id, {
      blockedFromStatus: 'CODING',
      errorMessage: 'First blocking failure',
      errorCodes: ['FIRST_FAIL'],
      diagnostics: {
        kind: 'opencode_provider',
        source: 'provider',
        summary: 'rate_limit_error: Model usage limit reached (HTTP 429)',
        modelId: 'openai/gpt-5.3-codex',
        sessionId: 'ses-limit',
        statusCode: 429,
        providerErrorType: 'rate_limit_error',
        providerErrorMessage: 'Model usage limit reached',
        isRetryable: true,
      },
      occurredAt: firstErrorAt,
    })
    expect(firstBlocked?.occurrenceNumber).toBe(1)

    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      errorMessage: 'First blocking failure',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
    })

    let publicTicket = getTicketByRef(ticket.id)
    expect(publicTicket?.status).toBe('BLOCKED_ERROR')
    expect(publicTicket?.previousStatus).toBe('CODING')
    expect(publicTicket?.reviewCutoffStatus).toBe('CODING')
    expect(publicTicket?.errorOccurrences).toHaveLength(1)
    expect(publicTicket?.activeErrorOccurrenceId).toBe(firstBlocked?.id)
    expect(publicTicket?.hasPastErrors).toBe(false)
    expect(publicTicket?.errorOccurrences[0]).toMatchObject({
      occurrenceNumber: 1,
      blockedFromStatus: 'CODING',
      errorMessage: 'First blocking failure',
      errorCodes: ['FIRST_FAIL'],
      diagnostics: expect.objectContaining({
        kind: 'opencode_provider',
        source: 'provider',
        summary: 'rate_limit_error: Model usage limit reached (HTTP 429)',
        modelId: 'openai/gpt-5.3-codex',
        sessionId: 'ses-limit',
        statusCode: 429,
        providerErrorType: 'rate_limit_error',
        providerErrorMessage: 'Model usage limit reached',
        isRetryable: true,
      }),
      occurredAt: firstErrorAt,
      resolvedAt: null,
      resolutionStatus: null,
      resumedToStatus: null,
    })

    resolveLatestTicketErrorOccurrence(ticket.id, {
      resolutionStatus: 'RETRIED',
      resumedToStatus: 'CODING',
      resolvedAt: '2026-03-13T12:05:00.000Z',
    })

    patchTicket(ticket.id, {
      status: 'CODING',
      errorMessage: null,
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'BLOCKED_ERROR' } }),
    })

    const secondErrorAt = '2026-03-13T12:10:00.000Z'
    const secondBlocked = recordTicketErrorOccurrence(ticket.id, {
      blockedFromStatus: 'REFINING_PRD',
      errorMessage: 'Second blocking failure',
      errorCodes: ['SECOND_FAIL'],
      occurredAt: secondErrorAt,
    })
    expect(secondBlocked?.occurrenceNumber).toBe(2)

    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      errorMessage: 'Second blocking failure',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'REFINING_PRD' } }),
    })

    publicTicket = getTicketByRef(ticket.id)
    expect(publicTicket?.errorOccurrences).toHaveLength(2)
    expect(publicTicket?.activeErrorOccurrenceId).toBe(secondBlocked?.id)
    expect(publicTicket?.hasPastErrors).toBe(true)
    expect(publicTicket?.errorOccurrences.map((occurrence) => occurrence.occurrenceNumber)).toEqual([1, 2])
    expect(publicTicket?.errorOccurrences[0]).toMatchObject({
      resolutionStatus: 'RETRIED',
      resumedToStatus: 'CODING',
      resolvedAt: '2026-03-13T12:05:00.000Z',
    })
    expect(publicTicket?.errorOccurrences[1]).toMatchObject({
      occurrenceNumber: 2,
      blockedFromStatus: 'REFINING_PRD',
      errorMessage: 'Second blocking failure',
      errorCodes: ['SECOND_FAIL'],
      resolvedAt: null,
      resolutionStatus: null,
      resumedToStatus: null,
    })

    resolveLatestTicketErrorOccurrence(ticket.id, {
      resolutionStatus: 'CANCELED',
      resumedToStatus: null,
      resolvedAt: '2026-03-13T12:12:00.000Z',
    })

    patchTicket(ticket.id, {
      status: 'CANCELED',
      errorMessage: null,
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'BLOCKED_ERROR' } }),
    })

    publicTicket = getTicketByRef(ticket.id)
    expect(publicTicket?.status).toBe('CANCELED')
    expect(publicTicket?.reviewCutoffStatus).toBe('REFINING_PRD')
    expect(publicTicket?.errorOccurrences[1]).toMatchObject({
      resolvedAt: '2026-03-13T12:12:00.000Z',
      resolutionStatus: 'CANCELED',
      resumedToStatus: null,
    })
  })
})
