import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { initializeDatabase } from '../../db/init'
import { sqlite } from '../../db/index'
import { interviewBatchClaims, opencodeSessions } from '../../db/schema'
import { clearProjectDatabaseCache } from '../../db/project'
import { attachProject } from '../../storage/projects'
import {
  createTicket,
  ensureActivePhaseAttempt,
  getTicketByRef,
  getTicketContext,
  isAttemptTrackedPhase,
  listPhaseArtifacts,
  listPhaseAttempts,
  patchTicket,
  recordTicketErrorOccurrence,
  upsertLatestPhaseArtifact,
} from '../../storage/tickets'
import { createFixtureRepoManager } from '../../test/fixtureRepo'
import { WORKFLOW_PHASES } from '@shared/workflowMeta'
import { readPhaseRetryNote } from '../../workflow/retryNotes'
import { createInterviewSessionSnapshot, buildPersistedBatch, recordPreparedBatch, recordBatchAnswers } from '../../phases/interview/sessionState'
import {
  claimInterviewBatch,
  getPendingInterviewBatchStop,
  getPendingInterviewBatchStopToken,
  markInterviewBatchStopPending,
  persistInterviewSession,
  readInterviewSessionSnapshotArtifact,
  snapshotFingerprint,
} from '../../workflow/phases/interviewPhase'
import { interviewQASessions } from '../../workflow/phases/state'
import { broadcaster } from '../../sse/broadcaster'
import {
  clearAllPendingSessionContinuationsForTests,
  getPendingSessionContinuationForTicketPhase,
} from '../../opencode/sessionContinuation'

const { getSessionMock, abortSessionMock } = vi.hoisted(() => ({ getSessionMock: vi.fn(), abortSessionMock: vi.fn() }))

vi.mock('../../opencode/factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../opencode/factory')>()
  return {
    ...actual,
    getOpenCodeAdapter: vi.fn(() => ({ getSession: getSessionMock, abortSession: abortSessionMock })),
  }
})

vi.mock('../../machines/persistence', async () => {
  const storage = await import('../../storage/tickets')

  return {
    createTicketActor: vi.fn(),
    ensureActorForTicket: vi.fn(() => ({ id: 'mock-actor' })),
    sendTicketEvent: vi.fn((ticketRef: string | number, event: { type: string }) => {
      const ticket = storage.getTicketByRef(String(ticketRef))
      if ((event.type === 'RETRY' || event.type === 'CONTINUE') && ticket?.previousStatus) {
        storage.patchTicket(String(ticketRef), {
          status: ticket.previousStatus,
          errorMessage: null,
        })
      }
      return { value: event.type }
    }),
    getTicketState: vi.fn((ticketRef: string | number) => {
      const ticket = storage.getTicketByRef(String(ticketRef))
      if (!ticket) return null
      return { state: ticket.status, context: {}, status: 'active' }
    }),
    stopActor: vi.fn(() => true),
    revertTicketToApprovalStatus: vi.fn(),
  }
})

vi.mock('../../workflow/phases/beadsPhase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workflow/phases/beadsPhase')>()
  return {
    ...actual,
    recoverCodingBeadWithReset: vi.fn(async () => ({ id: 'B1' })),
  }
})

vi.mock('../../workflow/phases/executionPhase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workflow/phases/executionPhase')>()
  return {
    ...actual,
    hasSuccessfulExecutionCheckpointForFinalization: vi.fn(() => false),
    recoverSuccessfulExecutionCheckpointForFinalization: vi.fn(() => null),
  }
})

import { sendTicketEvent } from '../../machines/persistence'
import { recoverCodingBeadWithReset } from '../../workflow/phases/beadsPhase'
import { hasSuccessfulExecutionCheckpointForFinalization, recoverSuccessfulExecutionCheckpointForFinalization } from '../../workflow/phases/executionPhase'
import { isTicketCancellationPending, markTicketCancellationPending } from '../../workflow/runner'
import { ticketRouter } from '../tickets'

const repoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-ticket-retry-route-',
  files: {
    'README.md': '# Retry route test\n',
  },
})

function setupRetryTicketApp() {
  const repoDir = repoManager.createRepo()
  const project = attachProject({
    folderPath: repoDir,
    name: 'LoopTroop',
    shortname: 'LOOP',
  })
  const ticket = createTicket({
    projectId: project.id,
    title: 'Retry route',
    description: 'Verify retry attempt history.',
  })

  const app = new Hono()
  app.route('/api', ticketRouter)

  return { app, ticket }
}

function insertSetupSession(ticketRef: string, state: 'active' | 'abandoned', phaseAttempt = 5) {
  const context = getTicketContext(ticketRef)
  if (!context) throw new Error(`Missing ticket context for ${ticketRef}`)
  context.projectDb.insert(opencodeSessions).values({
    sessionId: 'ses-setup-current',
    ticketId: context.localTicketId,
    phase: 'PREPARING_EXECUTION_ENV',
    phaseAttempt,
    state,
  }).run()
}

function insertCouncilSession(ticketRef: string) {
  const context = getTicketContext(ticketRef)
  if (!context) throw new Error(`Missing ticket context for ${ticketRef}`)
  context.projectDb.insert(opencodeSessions).values({
    sessionId: 'ses-council-member',
    ticketId: context.localTicketId,
    phase: 'DRAFTING_BEADS',
    phaseAttempt: 1,
    memberId: 'test/model-b',
    state: 'active',
  }).run()
}

function recordFailedRetryStep(ticketId: string, phase: string, sessionId: string, step: string) {
  const context = getTicketContext(ticketId)
  if (!context) throw new Error('Missing ticket storage')
  context.projectDb.insert(opencodeSessions).values({
    ticketId: context.localTicketId, sessionId, phase, phaseAttempt: 1, step, state: 'abandoned',
  }).run()
  recordTicketErrorOccurrence(ticketId, {
    blockedFromStatus: phase, errorMessage: 'AI step failed',
    diagnostics: {
      kind: 'opencode_provider', source: 'provider', summary: 'AI step failed',
      sessionId, statusCode: 429, isRetryable: true,
    },
  })
}

function councilSessionState(ticketRef: string) {
  const context = getTicketContext(ticketRef)
  return context?.projectDb.select().from(opencodeSessions).all()
    .find((session) => session.sessionId === 'ses-council-member')?.state
}

describe('ticketRouter POST /tickets/:id/retry', () => {
  beforeEach(() => {
    clearProjectDatabaseCache()
    initializeDatabase()
    sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
    clearAllPendingSessionContinuationsForTests()
    vi.clearAllMocks()
    getSessionMock.mockResolvedValue({ id: 'ses-setup-current', projectPath: '/tmp/project' })
    abortSessionMock.mockResolvedValue(true)
  })

  afterAll(() => {
    clearProjectDatabaseCache()
    repoManager.cleanup()
  })

  describe('the project execution slot while a retry is still working', () => {
    function setupTwoBlockedTickets(previousStatus: string) {
      const { app, ticket } = setupRetryTicketApp()
      const other = createTicket({ projectId: ticket.projectId, title: 'Other blocked ticket' })
      for (const { id } of [ticket, other]) {
        patchTicket(id, {
          status: 'BLOCKED_ERROR',
          xstateSnapshot: JSON.stringify({ context: { previousStatus } }),
        })
      }
      const retry = (id: string) => app.request(`/api/tickets/${id}/retry`, { method: 'POST' })
      return { app, ticket, other, retry }
    }

    it('lets only one of two parallel retries into the execution band', async () => {
      const { ticket, other, retry } = setupTwoBlockedTickets('RUNNING_FINAL_TEST')

      const [first, second] = await Promise.all([retry(ticket.id), retry(other.id)])

      expect([first!.status, second!.status]).toEqual([200, 409])
      expect((await second!.json() as { error: string }).error).toContain(
        `${other.externalId} can’t enter execution yet because ${ticket.externalId} is still running and currently at`,
      )
      expect(getTicketByRef(ticket.id)?.status).toBe('RUNNING_FINAL_TEST')
      expect(getTicketByRef(other.id)?.status).toBe('BLOCKED_ERROR')
    })

    it('refuses a beads approval while another ticket is being retried', async () => {
      const { app, ticket, other, retry } = setupTwoBlockedTickets('CODING')
      patchTicket(other.id, { status: 'WAITING_BEADS_APPROVAL' })
      let approval: Response | undefined
      vi.mocked(recoverCodingBeadWithReset).mockImplementationOnce(async () => {
        approval = await app.request(`/api/tickets/${other.id}/approve-beads`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedContentSha256: '0'.repeat(64) }),
        })
        return { id: 'B1' } as never
      })

      expect((await retry(ticket.id)).status).toBe(200)
      expect(approval?.status).toBe(409)
      expect((await approval!.json() as { error: string }).error).toContain(`because ${ticket.externalId} is still running`)
    })

    it('frees the slot when a retry is refused or fails', async () => {
      const { ticket, other, retry } = setupTwoBlockedTickets('CODING')
      vi.mocked(recoverCodingBeadWithReset).mockResolvedValueOnce(null as never)
      expect((await retry(ticket.id)).status).toBe(409)
      vi.mocked(recoverCodingBeadWithReset).mockRejectedValueOnce(new Error('reset failed'))
      expect((await retry(ticket.id)).status).toBe(409)
      vi.mocked(sendTicketEvent).mockImplementationOnce(() => { throw new Error('dispatch failed') })
      expect((await retry(ticket.id)).status).toBe(500)

      expect((await retry(other.id)).status).toBe(200)
      expect(getTicketByRef(other.id)?.status).toBe('CODING')
    })
  })

  afterEach(() => vi.restoreAllMocks())

  it('rejects an overlapping retry before it can stop the newly restarted work', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'DRAFTING_BEADS' } }),
      errorMessage: 'Model timed out',
    })
    ensureActivePhaseAttempt(ticket.id, 'DRAFTING_BEADS')
    insertCouncilSession(ticket.id)
    let confirmStop: ((stopped: boolean) => void) | undefined
    let signalStopStarted: (() => void) | undefined
    const stopStarted = new Promise<void>(resolve => { signalStopStarted = resolve })
    abortSessionMock.mockImplementationOnce(() => {
      signalStopStarted?.()
      return new Promise<boolean>(resolve => { confirmStop = resolve })
    })
    const first = app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })
    await stopStarted
    const overlap = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })
    expect(overlap.status).toBe(409)
    expect(abortSessionMock).toHaveBeenCalledTimes(1)
    confirmStop?.(true)
    expect((await first).status).toBe(200)
    expect(sendTicketEvent).toHaveBeenCalledTimes(1)
    expect(listPhaseAttempts(ticket.id, 'DRAFTING_BEADS')).toHaveLength(2)
  })

  it('returns a conflict when the recovery claim is lost while stopping the old session', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'DRAFTING_BEADS' } }),
      errorMessage: 'Model timed out',
    })
    ensureActivePhaseAttempt(ticket.id, 'DRAFTING_BEADS')
    insertCouncilSession(ticket.id)
    const context = getTicketContext(ticket.id)!
    abortSessionMock.mockImplementationOnce(async () => {
      context.projectDb.update(interviewBatchClaims).set({
        token: 'successor-claim',
        claimedAt: new Date().toISOString(),
        expiresAt: '9999-12-31T23:59:59.999Z',
      }).run()
      return true
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('ownership was lost') })
    expect(context.projectDb.select().from(interviewBatchClaims).get()?.token).toBe('successor-claim')
    expect(listPhaseAttempts(ticket.id, 'DRAFTING_BEADS')).toHaveLength(1)
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('tracks every retry-resumable non-implementation workflow status', () => {
    const expectedTracked = WORKFLOW_PHASES
      .filter((phase) => phase.groupId !== 'implementation' && phase.groupId !== 'done' && phase.groupId !== 'errors')
      .map((phase) => phase.id)
    const expectedUntracked = WORKFLOW_PHASES
      .filter((phase) => phase.groupId === 'implementation' || phase.groupId === 'done' || phase.groupId === 'errors')
      .map((phase) => phase.id)

    expect(expectedTracked).toEqual(expect.arrayContaining([
      'DRAFT',
      'PRE_FLIGHT_CHECK',
      'PREPARING_EXECUTION_ENV',
      'RUNNING_FINAL_TEST',
      'INTEGRATING_CHANGES',
      'CREATING_PULL_REQUEST',
      'WAITING_PR_REVIEW',
      'CLEANING_ENV',
    ]))
    expect(expectedUntracked).toEqual(expect.arrayContaining(['CODING', 'COMPLETED', 'CANCELED', 'BLOCKED_ERROR']))
    for (const phase of expectedTracked) {
      expect(isAttemptTrackedPhase(phase)).toBe(true)
    }
    for (const phase of expectedUntracked) {
      expect(isAttemptTrackedPhase(phase)).toBe(false)
    }
  })

  it('archives the failed tracked phase and writes retry artifacts to the fresh attempt', async () => {
    const { app, ticket } = setupRetryTicketApp()
    ensureActivePhaseAttempt(ticket.id, 'REFINING_PRD')
    upsertLatestPhaseArtifact(
      ticket.id,
      'prd_refined',
      'REFINING_PRD',
      JSON.stringify({ refinedContent: 'failed attempt artifact' }),
    )
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'REFINING_PRD' } }),
      errorMessage: 'Invalid PRD refinement output',
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
    const attempts = listPhaseAttempts(ticket.id, 'REFINING_PRD')
    expect(attempts[0]).toMatchObject({ attemptNumber: 2, state: 'active' })
    expect(attempts[1]).toMatchObject({
      attemptNumber: 1,
      state: 'archived',
      archivedReason: 'manual_retry_after_blocked_error',
    })
    expect(getTicketByRef(ticket.id)?.status).toBe('REFINING_PRD')

    upsertLatestPhaseArtifact(
      ticket.id,
      'prd_refined',
      'REFINING_PRD',
      JSON.stringify({ refinedContent: 'successful retry artifact' }),
    )

    const activeArtifacts = listPhaseArtifacts(ticket.id, { phase: 'REFINING_PRD' })
    const archivedArtifacts = listPhaseArtifacts(ticket.id, { phase: 'REFINING_PRD', phaseAttempt: 1 })
    expect(activeArtifacts[0]).toMatchObject({ phaseAttempt: 2 })
    expect(JSON.parse(activeArtifacts[0]!.content ?? '{}')).toMatchObject({ refinedContent: 'successful retry artifact' })
    expect(archivedArtifacts[0]).toMatchObject({ phaseAttempt: 1 })
    expect(JSON.parse(archivedArtifacts[0]!.content ?? '{}')).toMatchObject({ refinedContent: 'failed attempt artifact' })
  })

  it.each([
    {
      phase: 'PREPARING_EXECUTION_ENV' as const,
      artifactType: 'execution_setup_report',
      failedContent: { status: 'failed', summary: 'setup blocker' },
      successfulContent: { status: 'ready', summary: 'setup ready' },
    },
    {
      phase: 'RUNNING_FINAL_TEST' as const,
      artifactType: 'final_test_report',
      failedContent: { status: 'failed', summary: 'test blocker' },
      successfulContent: { status: 'passed', summary: 'tests passed' },
    },
  ])('versions manual retry artifacts for $phase', async ({ phase, artifactType, failedContent, successfulContent }) => {
    const { app, ticket } = setupRetryTicketApp()
    ensureActivePhaseAttempt(ticket.id, phase)
    upsertLatestPhaseArtifact(
      ticket.id,
      artifactType,
      phase,
      JSON.stringify(failedContent),
    )
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: phase } }),
      errorMessage: `${phase} failed`,
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
    const attempts = listPhaseAttempts(ticket.id, phase)
    expect(attempts[0]).toMatchObject({ attemptNumber: 2, state: 'active' })
    expect(attempts[1]).toMatchObject({
      attemptNumber: 1,
      state: 'archived',
      archivedReason: 'manual_retry_after_blocked_error',
    })
    expect(getTicketByRef(ticket.id)?.status).toBe(phase)

    upsertLatestPhaseArtifact(
      ticket.id,
      artifactType,
      phase,
      JSON.stringify(successfulContent),
    )

    const activeArtifacts = listPhaseArtifacts(ticket.id, { phase })
    const archivedArtifacts = listPhaseArtifacts(ticket.id, { phase, phaseAttempt: 1 })
    expect(activeArtifacts[0]).toMatchObject({ phaseAttempt: 2 })
    expect(JSON.parse(activeArtifacts[0]!.content ?? '{}')).toMatchObject(successfulContent)
    expect(archivedArtifacts[0]).toMatchObject({ phaseAttempt: 1 })
    expect(JSON.parse(archivedArtifacts[0]!.content ?? '{}')).toMatchObject(failedContent)
  })

  it('creates an archived DRAFT attempt when no active attempt row exists before retry', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'DRAFT' } }),
      errorMessage: 'Start blocked during initialization',
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
    const attempts = listPhaseAttempts(ticket.id, 'DRAFT')
    expect(attempts[0]).toMatchObject({ attemptNumber: 2, state: 'active' })
    expect(attempts[1]).toMatchObject({
      attemptNumber: 1,
      state: 'archived',
      archivedReason: 'manual_retry_after_blocked_error',
    })
    expect(getTicketByRef(ticket.id)?.status).toBe('DRAFT')
  })

  it('preserves saved interview answers while discarding the old AI conversation on retry', async () => {
    const { app, ticket } = setupRetryTicketApp()
    ensureActivePhaseAttempt(ticket.id, 'WAITING_INTERVIEW_ANSWERS')
    const context = getTicketContext(ticket.id)!
    const batchClaim = claimInterviewBatch(ticket.id)
    expect(batchClaim).toBeTruthy()
    expect(markInterviewBatchStopPending(ticket.id, batchClaim ?? '', 'answer')).toBe(true)
    context.projectDb.insert(opencodeSessions).values({
      sessionId: 'old-conversation',
      ticketId: context.localTicketId,
      phase: 'WAITING_INTERVIEW_ANSWERS',
      phaseAttempt: 1,
      state: 'active',
    }).run()
    let claimDuringStop: string | null = null
    abortSessionMock.mockImplementationOnce(async () => {
      claimDuringStop = context.projectDb.select({ token: interviewBatchClaims.token })
        .from(interviewBatchClaims).get()?.token ?? null
      return true
    })
    const question = { id: 'Q01', phase: 'Foundation' as const, question: 'What should change?' }
    const initial = createInterviewSessionSnapshot({
      winnerId: 'test/model',
      compiledQuestions: [question],
      maxInitialQuestions: 1,
    })
    const batch = buildPersistedBatch({
      questions: [question],
      progress: { current: 1, total: 1 },
      isComplete: false,
      isFinalFreeForm: false,
      aiCommentary: '',
      batchNumber: 1,
    }, 'prom4', initial)
    const prepared = recordPreparedBatch(initial, batch)
    const snapshot = recordBatchAnswers(prepared, { Q01: 'Keep my answer.' })
    persistInterviewSession(ticket.id, prepared)
    upsertLatestPhaseArtifact(ticket.id, 'interview_failed_submission', 'WAITING_INTERVIEW_ANSWERS', JSON.stringify({
      snapshot,
      baselineFingerprint: snapshotFingerprint(prepared),
    }))
    interviewQASessions.set(ticket.id, { sessionId: 'old-conversation', winnerId: 'test/model' })
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'WAITING_INTERVIEW_ANSWERS' } }),
      errorMessage: 'Interview follow-up failed',
    })
    const originalSendTicketEvent = vi.mocked(sendTicketEvent).getMockImplementation()
    let claimAtDispatch: string | null = null
    vi.mocked(sendTicketEvent).mockImplementationOnce((ticketRef, event) => {
      claimAtDispatch = context.projectDb.select({ token: interviewBatchClaims.token })
        .from(interviewBatchClaims).get()?.token ?? null
      return originalSendTicketEvent!(ticketRef, event)
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Continue with the saved answers.' }),
    })

    expect(response.status).toBe(200)
    expect(readInterviewSessionSnapshotArtifact(ticket.id)).toEqual(snapshot)
    expect(listPhaseArtifacts(ticket.id, { phase: 'WAITING_INTERVIEW_ANSWERS' }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ artifactType: 'interview_retry_requested', content: 'true' })]))
    expect(interviewQASessions.has(ticket.id)).toBe(false)
    expect(readPhaseRetryNote(ticket.id, 'WAITING_INTERVIEW_ANSWERS')).toBe('Continue with the saved answers.')
    expect(listPhaseAttempts(ticket.id, 'WAITING_INTERVIEW_ANSWERS')[0]).toMatchObject({ attemptNumber: 2, state: 'active' })
    expect(getPendingInterviewBatchStop(ticket.id)).toBeNull()
    expect(claimDuringStop).toContain(':recovery:')
    expect(claimAtDispatch).toBeTruthy()
    expect(claimAtDispatch).not.toContain('interview-stop-pending:')
    expect(context.projectDb.select().from(interviewBatchClaims).get()).toBeUndefined()
  })

  it('returns an unconfirmed interview stop reservation to a blocking pending marker', async () => {
    const { app, ticket } = setupRetryTicketApp()
    const context = getTicketContext(ticket.id)!
    const batchClaim = claimInterviewBatch(ticket.id)
    expect(batchClaim).toBeTruthy()
    expect(markInterviewBatchStopPending(ticket.id, batchClaim ?? '', 'answer')).toBe(true)
    context.projectDb.insert(opencodeSessions).values({
      sessionId: 'session-awaiting-stop',
      ticketId: context.localTicketId,
      phase: 'WAITING_INTERVIEW_ANSWERS',
      phaseAttempt: 1,
      state: 'active',
    }).run()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'WAITING_INTERVIEW_ANSWERS' } }),
      errorMessage: 'Interview follow-up failed',
    })
    abortSessionMock.mockResolvedValueOnce(false)

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(getPendingInterviewBatchStop(ticket.id)).toBe('answer')
    expect(getPendingInterviewBatchStopToken(ticket.id, 'answer')).toBeTruthy()
    expect(context.projectDb.select().from(interviewBatchClaims).get()?.token).not.toContain(':recovery:')
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('rejects retry when the blocked status has no previous status', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: {} }),
      errorMessage: 'Missing previous status',
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('rejects retry unless the ticket is in BLOCKED_ERROR', async () => {
    const { app, ticket } = setupRetryTicketApp()

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Retry only works from BLOCKED_ERROR state' })
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)?.status).toBe('DRAFT')
  })

  it('keeps the existing CODING reset path before dispatching retry', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Bead failed',
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(recoverSuccessfulExecutionCheckpointForFinalization).toHaveBeenCalledWith(ticket.id)
    expect(recoverCodingBeadWithReset).toHaveBeenCalledWith(ticket.id, expect.objectContaining({ requireReset: true }))
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
    expect(listPhaseAttempts(ticket.id, 'CODING')).toHaveLength(1)
    expect(listPhaseAttempts(ticket.id, 'CODING')[0]).toMatchObject({
      attemptNumber: 1,
      state: 'active',
      archivedReason: null,
    })
  })

  it('returns a conflict when the coding tracker cannot be read while validating a retry note', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Bead failed',
    })
    vi.mocked(hasSuccessfulExecutionCheckpointForFinalization).mockImplementationOnce(() => {
      throw new Error('Bead tracker has malformed JSON')
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Retry this bead safely.' }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: 'Retry is not available because the coding tracker could not be read safely',
      details: 'Bead tracker has malformed JSON',
    })
    expect(recoverCodingBeadWithReset).not.toHaveBeenCalled()
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('retries successful coding finalization without resetting or repeating the bead', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Commit failed after successful coding',
    })
    vi.mocked(recoverSuccessfulExecutionCheckpointForFinalization).mockReturnValueOnce({ id: 'B1' } as never)

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(recoverSuccessfulExecutionCheckpointForFinalization).toHaveBeenCalledWith(ticket.id)
    expect(recoverCodingBeadWithReset).not.toHaveBeenCalled()
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
  })

  it('rejects a note for successful coding awaiting finalization even without an error code', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Commit failed after successful coding',
    })
    vi.mocked(hasSuccessfulExecutionCheckpointForFinalization).mockReturnValueOnce(true)

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Do not repeat successful work.' }),
    })

    expect(response.status).toBe(409)
    expect(recoverSuccessfulExecutionCheckpointForFinalization).not.toHaveBeenCalled()
    expect(recoverCodingBeadWithReset).not.toHaveBeenCalled()
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)?.status).toBe('BLOCKED_ERROR')
  })

  it('clears a confirmed cancellation fence before resuming CODING', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Bead failed after cancellation cleanup was interrupted',
    })
    markTicketCancellationPending(ticket.id)
    expect(isTicketCancellationPending(ticket.id)).toBe(true)

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(isTicketCancellationPending(ticket.id)).toBe(false)
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
  })

  it('clears a confirmed cancellation fence before resuming another phase', async () => {
    const { app, ticket } = setupRetryTicketApp()
    ensureActivePhaseAttempt(ticket.id, 'REFINING_PRD')
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'REFINING_PRD' } }),
      errorMessage: 'Refinement failed after cancellation cleanup was interrupted',
    })
    markTicketCancellationPending(ticket.id)

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(isTicketCancellationPending(ticket.id)).toBe(false)
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
  })

  it('passes a verbatim user note into CODING recovery before retrying', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Bead failed',
    })
    const note = 'Try the smaller fix.\n  Keep this indentation.  '

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    })

    expect(response.status).toBe(200)
    expect(recoverSuccessfulExecutionCheckpointForFinalization).toHaveBeenCalledWith(ticket.id)
    expect(recoverCodingBeadWithReset).toHaveBeenCalledWith(ticket.id, expect.objectContaining({
      requireReset: true,
      userRetryNote: note,
    }))
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
  })

  it.each([
    { note: '   \n\t', expectedError: 'Retry note must contain non-whitespace text' },
    { note: 'x'.repeat(20_001), expectedError: 'Retry note must be 20,000 characters or fewer' },
  ])('rejects an invalid user retry note without recovering or resuming', async ({ note, expectedError }) => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Bead failed',
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: expectedError })
    expect(recoverCodingBeadWithReset).not.toHaveBeenCalled()
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)?.status).toBe('BLOCKED_ERROR')
  })

  it('rejects malformed JSON instead of treating it as a note-free retry', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Bead failed',
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"note":',
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'Retry request body must be valid JSON' })
    expect(recoverSuccessfulExecutionCheckpointForFinalization).not.toHaveBeenCalled()
    expect(recoverCodingBeadWithReset).not.toHaveBeenCalled()
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)?.status).toBe('BLOCKED_ERROR')
  })

  it('rejects retry notes for a local operation without archiving or resuming the phase', async () => {
    const { app, ticket } = setupRetryTicketApp()
    ensureActivePhaseAttempt(ticket.id, 'INTEGRATING_CHANGES')
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'INTEGRATING_CHANGES' } }),
      errorMessage: 'Integration failed',
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'This note is not valid here.' }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: 'Retry with extra note is only available for failed AI work',
    })
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(listPhaseAttempts(ticket.id, 'INTEGRATING_CHANGES')).toHaveLength(1)
    expect(getTicketByRef(ticket.id)?.status).toBe('BLOCKED_ERROR')
  })

  it('restarts workspace setup with a verbatim note in a fresh attempt instead of continuing its session', async () => {
    const { app, ticket } = setupRetryTicketApp()
    const broadcast = vi.spyOn(broadcaster, 'broadcast')
    ensureActivePhaseAttempt(ticket.id, 'PREPARING_EXECUTION_ENV')
    upsertLatestPhaseArtifact(
      ticket.id,
      'execution_setup_report',
      'PREPARING_EXECUTION_ENV',
      JSON.stringify({ status: 'failed', errors: ['Workspace probe failed'] }),
    )
    insertSetupSession(ticket.id, 'active')
    abortSessionMock.mockResolvedValueOnce(true)
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'PREPARING_EXECUTION_ENV' } }),
      errorMessage: 'Workspace probe failed',
    })

    const note = 'Check the original checkout.\n  Preserve this whitespace.  '
    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    })

    expect(response.status).toBe(200)
    expect(abortSessionMock).toHaveBeenCalledWith('ses-setup-current', { retire: true })
    expect(getSessionMock).not.toHaveBeenCalled()
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
    expect(getPendingSessionContinuationForTicketPhase(ticket.id, 'PREPARING_EXECUTION_ENV')).toBeNull()
    expect(readPhaseRetryNote(ticket.id, 'PREPARING_EXECUTION_ENV')).toBe(note)
    expect(broadcast).toHaveBeenCalledWith(ticket.id, 'log', expect.objectContaining({
      phase: 'PREPARING_EXECUTION_ENV',
      content: `Retry with extra note:\n${note}`,
      data: expect.objectContaining({ userRetryNote: note }),
    }))
    expect(listPhaseAttempts(ticket.id, 'PREPARING_EXECUTION_ENV')).toEqual([
      expect.objectContaining({ attemptNumber: 2, state: 'active' }),
      expect.objectContaining({ attemptNumber: 1, state: 'archived' }),
    ])
  })

  it.each([
    ['VERIFYING_PRD_COVERAGE', 'revision', 'audit'],
    ['VERIFYING_BEADS_COVERAGE', 'revision', 'audit'],
    ['DRAFTING_PRD', 'full_answers', 'prd_draft'],
    ['DRAFTING_PRD', 'prd_draft', 'full_answers'],
  ] as const)('keeps %s retry guidance only on its failed %s step', async (phase, failedStep, otherStep) => {
    const { app, ticket } = setupRetryTicketApp()
    recordFailedRetryStep(ticket.id, phase, 'failed-coverage-revision', failedStep)
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR', errorMessage: 'Revision failed',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: phase } }),
    })
    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Address the reported gaps.' }),
    })
    expect(response.status).toBe(200)
    expect(readPhaseRetryNote(ticket.id, phase, undefined, otherStep)).toBeUndefined()
    expect(readPhaseRetryNote(ticket.id, phase, undefined, failedStep)).toBe('Address the reported gaps.')
  })

  it('does not attach a multi-step retry note to the newest session when the failed session is unknown', async () => {
    const { app, ticket } = setupRetryTicketApp()
    const phase = 'VERIFYING_PRD_COVERAGE'
    ensureActivePhaseAttempt(ticket.id, phase)
    const context = getTicketContext(ticket.id)!
    context.projectDb.insert(opencodeSessions).values({
      ticketId: context.localTicketId,
      sessionId: 'newer-audit-session',
      phase,
      phaseAttempt: 1,
      step: 'audit',
      state: 'abandoned',
    }).run()
    recordTicketErrorOccurrence(ticket.id, {
      blockedFromStatus: phase,
      errorMessage: 'Revision failed',
      diagnostics: {
        kind: 'opencode_provider',
        source: 'provider',
        summary: 'Revision failed',
        sessionId: 'missing-failed-session',
        statusCode: 429,
        isRetryable: true,
      },
    })
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: phase } }),
      errorMessage: 'Revision failed',
    })
    expect(getTicketByRef(ticket.id)?.availableActions).not.toContain('retry_with_note')

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Address the failed revision.' }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: 'Retry with extra note is only available for failed AI work',
    })
    expect(readPhaseRetryNote(ticket.id, phase)).toBeUndefined()
    expect(listPhaseAttempts(ticket.id, phase)).toEqual([
      expect.objectContaining({ attemptNumber: 1, state: 'active' }),
    ])
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('hides retry-with-note when the exact failed multi-step session has no step', () => {
    const { ticket } = setupRetryTicketApp()
    const phase = 'VERIFYING_PRD_COVERAGE'
    ensureActivePhaseAttempt(ticket.id, phase)
    const context = getTicketContext(ticket.id)!
    context.projectDb.insert(opencodeSessions).values({
      ticketId: context.localTicketId,
      sessionId: 'failed-session-without-step',
      phase,
      phaseAttempt: 1,
      step: null,
      state: 'abandoned',
    }).run()
    recordTicketErrorOccurrence(ticket.id, {
      blockedFromStatus: phase,
      errorMessage: 'Revision failed',
      diagnostics: {
        kind: 'opencode_provider',
        source: 'provider',
        summary: 'Revision failed',
        sessionId: 'failed-session-without-step',
        statusCode: 429,
        isRetryable: true,
      },
    })
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: phase } }),
      errorMessage: 'Revision failed',
    })

    expect(getTicketByRef(ticket.id)?.availableActions).not.toContain('retry_with_note')
  })

  it('allows a workspace setup note when the previous session is gone', async () => {
    const { app, ticket } = setupRetryTicketApp()
    ensureActivePhaseAttempt(ticket.id, 'PREPARING_EXECUTION_ENV')
    insertSetupSession(ticket.id, 'abandoned')
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'PREPARING_EXECUTION_ENV' } }),
      errorMessage: 'Workspace setup failed',
    })
    getSessionMock.mockResolvedValueOnce(null)

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Create file x first.' }),
    })

    expect(response.status).toBe(200)
    expect(getSessionMock).not.toHaveBeenCalled()
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
    expect(getPendingSessionContinuationForTicketPhase(ticket.id, 'PREPARING_EXECUTION_ENV')).toBeNull()
    expect(listPhaseAttempts(ticket.id, 'PREPARING_EXECUTION_ENV')).toEqual([
      expect.objectContaining({ attemptNumber: 2, state: 'active' }),
      expect.objectContaining({ attemptNumber: 1, state: 'archived' }),
    ])
    expect(readPhaseRetryNote(ticket.id, 'PREPARING_EXECUTION_ENV')).toBe('Create file x first.')
  })

  it('does not resume when CODING recovery fails before a user note can be persisted', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Bead failed',
    })
    vi.mocked(recoverCodingBeadWithReset).mockImplementationOnce(async () => {
      throw new Error('unsafe reset')
    })

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Do not persist this.' }),
    })

    expect(response.status).toBe(409)
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)?.status).toBe('BLOCKED_ERROR')
  })

  it('does not resume when no failed or paused CODING bead can be identified', async () => {
    const { app, ticket } = setupRetryTicketApp()
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'CODING' } }),
      errorMessage: 'Coding stopped without an identifiable bead',
    })
    vi.mocked(recoverCodingBeadWithReset).mockResolvedValueOnce(null)

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Do not persist this.' }),
    })

    expect(response.status).toBe(409)
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)?.status).toBe('BLOCKED_ERROR')
  })

  it.each([
    'SCANNING_RELEVANT_FILES',
    'REFINING_PRD',
    'VERIFYING_PRD_COVERAGE',
    'REFINING_BEADS',
    'VERIFYING_BEADS_COVERAGE',
    'EXPANDING_BEADS',
    'GENERATING_EXECUTION_SETUP_PLAN',
  ] as const)('stores a note unchanged for a new %s attempt and preserves previous inputs', async (phase) => {
    const { app, ticket } = setupRetryTicketApp()
    ensureActivePhaseAttempt(ticket.id, phase)
    upsertLatestPhaseArtifact(ticket.id, 'saved_input', phase, 'Original saved input')
    if (phase === 'VERIFYING_PRD_COVERAGE' || phase === 'VERIFYING_BEADS_COVERAGE') {
      recordFailedRetryStep(ticket.id, phase, `failed-${phase}`, 'revision')
    }
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: phase } }),
      errorMessage: 'AI step failed',
    })
    const note = 'Try this approach.\n  Preserve this exactly.  '

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    })

    expect(response.status).toBe(200)
    const retryNote = phase === 'VERIFYING_PRD_COVERAGE' || phase === 'VERIFYING_BEADS_COVERAGE'
      ? readPhaseRetryNote(ticket.id, phase, undefined, 'revision')
      : readPhaseRetryNote(ticket.id, phase)
    expect(retryNote).toBe(note)
    expect(listPhaseAttempts(ticket.id, phase)[0]).toMatchObject({ attemptNumber: 2, state: 'active' })
    expect(listPhaseArtifacts(ticket.id, { phase, phaseAttempt: 1 }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ artifactType: 'saved_input', content: 'Original saved input' })]))
    expect(getPendingSessionContinuationForTicketPhase(ticket.id, phase)).toBeNull()
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
  })

  it.each([
    'REFINING_PRD',
    'VERIFYING_PRD_COVERAGE',
    'REFINING_BEADS',
    'VERIFYING_BEADS_COVERAGE',
    'EXPANDING_BEADS',
  ] as const)('requires a confirmed stop before restarting %s or saving its note', async (phase) => {
    const { app, ticket } = setupRetryTicketApp()
    ensureActivePhaseAttempt(ticket.id, phase)
    const context = getTicketContext(ticket.id)!
    context.projectDb.insert(opencodeSessions).values({
      sessionId: 'ses-stuck-planning',
      ticketId: context.localTicketId,
      phase,
      phaseAttempt: 1,
      step: phase === 'VERIFYING_PRD_COVERAGE' || phase === 'VERIFYING_BEADS_COVERAGE' ? 'revision' : null,
      state: 'active',
    }).run()
    if (phase === 'VERIFYING_PRD_COVERAGE' || phase === 'VERIFYING_BEADS_COVERAGE') {
      recordTicketErrorOccurrence(ticket.id, {
        blockedFromStatus: phase,
        errorMessage: 'AI session stuck',
        diagnostics: {
          kind: 'opencode_provider',
          source: 'provider',
          summary: 'AI session stuck',
          sessionId: 'ses-stuck-planning',
          statusCode: 429,
          isRetryable: true,
        },
      })
    }
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: phase } }),
      errorMessage: 'AI session stuck',
    })
    abortSessionMock.mockResolvedValueOnce(false)

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Restart this work.' }),
    })

    expect(response.status).toBe(409)
    expect(abortSessionMock).toHaveBeenCalledWith('ses-stuck-planning', { retire: true })
    expect(readPhaseRetryNote(ticket.id, phase)).toBeUndefined()
    expect(listPhaseAttempts(ticket.id, phase)).toEqual([
      expect.objectContaining({ attemptNumber: 1, state: 'active' }),
    ])
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('keeps a retry note in attempt history without applying it to a later plain retry', async () => {
    const { app, ticket } = setupRetryTicketApp()
    const block = () => patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'REFINING_PRD' } }),
      errorMessage: 'Refinement failed',
    })
    ensureActivePhaseAttempt(ticket.id, 'REFINING_PRD')
    block()
    const notedRetry = await app.request(`/api/tickets/${ticket.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Only for this attempt.' }),
    })
    expect(notedRetry.status).toBe(200)
    block()

    const plainRetry = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(plainRetry.status).toBe(200)
    expect(readPhaseRetryNote(ticket.id, 'REFINING_PRD')).toBeUndefined()
    expect(listPhaseArtifacts(ticket.id, { phase: 'REFINING_PRD', phaseAttempt: 2 }))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ artifactType: 'user_retry_note', content: JSON.stringify({ note: 'Only for this attempt.' }) }),
      ]))
  })

  // A council member whose stop OpenCode never confirmed leaves its session row
  // active. Retrying without stopping it first would reconnect the new round
  // to that session instead of starting the model fresh.
  it.each([
    { confirmed: false, status: 409, state: 'active' },
    { confirmed: true, status: 200, state: 'abandoned' },
  ])('stops a council session left active before retrying the step (confirmed: $confirmed)', async ({ confirmed, status, state }) => {
    const { app, ticket } = setupRetryTicketApp()
    ensureActivePhaseAttempt(ticket.id, 'DRAFTING_BEADS')
    insertCouncilSession(ticket.id)
    recordTicketErrorOccurrence(ticket.id, {
      blockedFromStatus: 'DRAFTING_BEADS',
      errorMessage: 'Could not confirm abort of OpenCode session ses-council-member',
    })
    patchTicket(ticket.id, {
      status: 'BLOCKED_ERROR',
      xstateSnapshot: JSON.stringify({ context: { previousStatus: 'DRAFTING_BEADS' } }),
      errorMessage: 'Could not confirm abort of OpenCode session ses-council-member',
    })
    abortSessionMock.mockResolvedValue(confirmed)

    const response = await app.request(`/api/tickets/${ticket.id}/retry`, { method: 'POST' })

    expect(response.status).toBe(status)
    expect(abortSessionMock).toHaveBeenCalledWith('ses-council-member', { retire: true })
    expect(councilSessionState(ticket.id)).toBe(state)
    if (confirmed) {
      expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'RETRY' })
    } else {
      expect(sendTicketEvent).not.toHaveBeenCalled()
      expect(listPhaseAttempts(ticket.id, 'DRAFTING_BEADS')).toEqual([
        expect.objectContaining({ attemptNumber: 1, state: 'active' }),
      ])
    }
  })
})
