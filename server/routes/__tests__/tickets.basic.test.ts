import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { initializeDatabase } from '../../db/init'
import { sqlite } from '../../db/index'
import { clearProjectDatabaseCache } from '../../db/project'
import { attachProject, type PublicProject } from '../../storage/projects'
import { createTicket, getLatestPhaseArtifact, getTicketByRef, insertPhaseArtifact, patchTicket, upsertLatestPhaseArtifact, type PublicTicket } from '../../storage/tickets'
import {
  buildPersistedBatch,
  createInterviewSessionSnapshot,
  INTERVIEW_SESSION_ARTIFACT,
  recordPreparedBatch,
  serializeInterviewSessionSnapshot,
} from '../../phases/interview/sessionState'
import { createFixtureRepoManager } from '../../test/fixtureRepo'

vi.mock('../../workflow/runner', async () => (await import('../../test/routeMocks')).workflowRunnerMock())

vi.mock('../../machines/persistence', async () => (await import('../../test/routeMocks')).machinesPersistenceMock())

vi.mock('../../opencode/sessionManager', () => ({
  abortTicketSessions: vi.fn(async () => true),
}))

import { createTicketActor, ensureActorForTicket, sendTicketEvent } from '../../machines/persistence'
import { claimInterviewBatch, handleInterviewQABatch, processInterviewBatchAsync, releaseInterviewBatch } from '../../workflow/runner'
import {
  claimInterviewBatch as claimDurableInterviewBatch,
  claimInterviewBatchAfterConfirmedStop,
  getPendingInterviewBatchStopToken,
  markInterviewBatchStopPending,
  releaseInterviewBatch as releaseDurableInterviewBatch,
} from '../../workflow/phases/interviewPhase'
import { abortTicketSessions } from '../../opencode/sessionManager'
import { ticketRouter } from '../tickets'

const repoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-ticket-route-basic-',
  files: {
    'README.md': '# LoopTroop Ticket Basic Route Test\n',
  },
})

const app = new Hono()
app.route('/api', ticketRouter)

function createBasicTicket(input: {
  name?: string
  shortname?: string
  title?: string
  description?: string
  priority?: number
} = {}): { project: PublicProject; ticket: PublicTicket } {
  const repoDir = repoManager.createRepo()
  const project = attachProject({
    folderPath: repoDir,
    name: input.name ?? 'Basic Route',
    shortname: input.shortname ?? 'BASIC',
  })
  const ticket = createTicket({
    projectId: project.id,
    title: input.title ?? 'Basic route ticket',
    description: input.description ?? 'Characterization coverage for basic ticket routes.',
    priority: input.priority,
  })

  return { project, ticket }
}

function createInterviewBatchTicket(input: {
  batchNumber?: number
  maxInitialQuestions?: number
  progress?: { current: number; total: number }
} = {}): PublicTicket {
  const { ticket } = createBasicTicket()
  patchTicket(ticket.id, { status: 'WAITING_INTERVIEW_ANSWERS' })
  const maxInitialQuestions = input.maxInitialQuestions ?? 1
  const base = createInterviewSessionSnapshot({
    winnerId: 'openai/gpt-5-mini',
    compiledQuestions: [{ id: 'Q01', phase: 'Foundation', question: 'Why?' }],
    maxInitialQuestions,
  })
  const batchNumber = input.batchNumber ?? 1
  const batch = buildPersistedBatch({
    questions: [{ id: 'Q01', phase: 'Foundation', question: 'Why?' }],
    progress: input.progress ?? { current: 1, total: maxInitialQuestions },
    isComplete: false,
    isFinalFreeForm: false,
    aiCommentary: 'One question.',
    batchNumber,
  }, 'prom4', base)
  upsertLatestPhaseArtifact(
    ticket.id,
    INTERVIEW_SESSION_ARTIFACT,
    'WAITING_INTERVIEW_ANSWERS',
    serializeInterviewSessionSnapshot(recordPreparedBatch(base, batch)),
  )
  return ticket
}

describe('ticketRouter basic ticket routes', () => {
  beforeEach(() => {
    process.env.LOOPTROOP_OPENCODE_MODE = 'mock'
    clearProjectDatabaseCache()
    initializeDatabase()
    sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
    vi.clearAllMocks()
  })

  afterAll(() => {
    clearProjectDatabaseCache()
    repoManager.cleanup()
  })

  it('lists tickets across projects and supports project filtering', async () => {
    const first = createBasicTicket({
      name: 'Basic Route One',
      shortname: 'BASICA',
      title: 'First listed ticket',
    })
    const second = createBasicTicket({
      name: 'Basic Route Two',
      shortname: 'BASICB',
      title: 'Second listed ticket',
    })

    const allResponse = await app.request('/api/tickets')

    expect(allResponse.status).toBe(200)
    const allTickets = await allResponse.json() as Array<{ id: string; projectId: number; title: string }>
    expect(allTickets).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: first.ticket.id,
        projectId: first.project.id,
        title: 'First listed ticket',
      }),
      expect.objectContaining({
        id: second.ticket.id,
        projectId: second.project.id,
        title: 'Second listed ticket',
      }),
    ]))

    const filteredResponse = await app.request(`/api/tickets?projectId=${first.project.id}`)

    expect(filteredResponse.status).toBe(200)
    const filteredTickets = await filteredResponse.json() as Array<{ id: string; projectId: number }>
    expect(filteredTickets).toEqual([
      expect.objectContaining({
        id: first.ticket.id,
        projectId: first.project.id,
      }),
    ])

    const invalidResponse = await app.request('/api/tickets?project=not-a-number')

    expect(invalidResponse.status).toBe(400)
    expect(await invalidResponse.json()).toEqual({ error: 'Invalid project ID' })
  })

  it('returns a single ticket by id and 404 for a missing ticket', async () => {
    const { project, ticket } = createBasicTicket({
      title: 'Fetch me',
      description: 'Single ticket lookup.',
      priority: 4,
    })

    const response = await app.request(`/api/tickets/${ticket.id}`)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      id: ticket.id,
      projectId: project.id,
      externalId: ticket.externalId,
      title: 'Fetch me',
      description: 'Single ticket lookup.',
      priority: 4,
      status: 'DRAFT',
    })

    const missingResponse = await app.request('/api/tickets/missing-ticket')

    expect(missingResponse.status).toBe(404)
    expect(await missingResponse.json()).toEqual({ error: 'Ticket not found' })
  })

  it('creates a ticket and reports a missing project', async () => {
    const { project } = createBasicTicket()
    const created = await app.request('/api/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: project.id, title: 'Created through the API' }),
    })

    expect(created.status).toBe(201)
    const ticket = await created.json() as { id: string; projectId: number; title: string }
    expect(ticket).toMatchObject({ projectId: project.id, title: 'Created through the API' })
    expect(createTicketActor).toHaveBeenCalledWith(ticket.id, expect.objectContaining({
      ticketId: ticket.id,
      projectId: project.id,
      title: 'Created through the API',
    }))

    const missingProject = await app.request('/api/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 999_999, title: 'Missing project' }),
    })
    expect(missingProject.status).toBe(404)
    expect(await missingProject.json()).toEqual({ error: 'Project not found' })
  })

  it('exposes cleanup warning summaries from the latest cleanup report', async () => {
    const { ticket } = createBasicTicket()
    insertPhaseArtifact(ticket.id, {
      phase: 'CLEANING_ENV',
      artifactType: 'cleanup_report',
      content: JSON.stringify({
        status: 'warning',
        removedDirs: [],
        removedFiles: [],
        preservedPaths: [],
        errors: ['Failed to remove .ticket/runtime/tmp: EBUSY'],
      }),
    })
    const cleanupReport = getLatestPhaseArtifact(ticket.id, 'cleanup_report', 'CLEANING_ENV')
    expect(cleanupReport).toBeDefined()

    const response = await app.request(`/api/tickets/${ticket.id}`)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      cleanup: {
        status: 'warning',
        errorCount: 1,
        latestReportArtifactId: cleanupReport!.id,
      },
    })
  })

  it('patches editable ticket fields while protecting status changes', async () => {
    const { ticket } = createBasicTicket({
      title: 'Original title',
      description: 'Original description.',
      priority: 2,
    })

    const response = await app.request(`/api/tickets/${ticket.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Updated title',
        description: 'Updated description.',
        priority: 5,
      }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      id: ticket.id,
      title: 'Updated title',
      description: 'Updated description.',
      priority: 5,
      status: 'DRAFT',
    })
    expect(getTicketByRef(ticket.id)).toMatchObject({
      title: 'Updated title',
      description: 'Updated description.',
      priority: 5,
      status: 'DRAFT',
    })

    const protectedResponse = await app.request(`/api/tickets/${ticket.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'WAITING_INTERVIEW_ANSWERS' }),
    })

    expect(protectedResponse.status).toBe(403)
    expect(await protectedResponse.json()).toEqual({
      error: 'Status field is API-protected. Use workflow actions to change status.',
    })
    expect(getTicketByRef(ticket.id)?.status).toBe('DRAFT')
  })

  it('returns 400 for patch bodies that are not JSON objects', async () => {
    const { ticket } = createBasicTicket()

    for (const body of [null, 'status', []]) {
      const response = await app.request(`/api/tickets/${ticket.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'Invalid input' })
    }
    expect(getTicketByRef(ticket.id)?.status).toBe('DRAFT')
  })

  it('returns 404 for a missing ticket and rejects override edits after the draft phase', async () => {
    const missing = await app.request('/api/tickets/missing-ticket', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'No ticket' }),
    })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'Ticket not found' })

    const { ticket } = createBasicTicket()
    patchTicket(ticket.id, { status: 'WAITING_INTERVIEW_ANSWERS' })
    const response = await app.request(`/api/tickets/${ticket.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manualQaOverride: true }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Manual QA override can only be changed while the ticket is in DRAFT status.',
    })
  })

  it('keeps direct interview answer submission disabled', async () => {
    const { ticket } = createBasicTicket()
    patchTicket(ticket.id, { status: 'WAITING_INTERVIEW_ANSWERS' })

    const response = await app.request(`/api/tickets/${ticket.id}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer: 'Use batch answers.' }),
    })

    expect(response.status).toBe(410)
    expect(await response.json()).toEqual({
      error: 'Direct interview answer submission is no longer supported. Use /answer-batch instead.',
      ticketId: ticket.id,
      status: 'WAITING_INTERVIEW_ANSWERS',
    })
  })

  it('submits an interview answer batch through the synchronous mock route path', async () => {
    const ticket = createInterviewBatchTicket()
    vi.mocked(handleInterviewQABatch).mockResolvedValue({
      questions: [
        {
          id: 'Q02',
          phase: 'Follow-up',
          question: 'What should happen next?',
        },
      ],
      progress: { current: 2, total: 3 },
      isComplete: false,
      isFinalFreeForm: false,
      aiCommentary: 'Follow-up ready.',
      batchNumber: 2,
    })

    const response = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batchNumber: 1,
        answers: {
          Q01: 'Keep the route behavior unchanged.',
        },
      }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      questions: [
        {
          id: 'Q02',
          phase: 'Follow-up',
          question: 'What should happen next?',
        },
      ],
      progress: { current: 2, total: 3 },
      isComplete: false,
      isFinalFreeForm: false,
      aiCommentary: 'Follow-up ready.',
      batchNumber: 2,
    })
    expect(handleInterviewQABatch).toHaveBeenCalledWith(
      ticket.id,
      { Q01: 'Keep the route behavior unchanged.' },
      {},
      {},
      undefined,
      expect.any(String),
    )
    expect(ensureActorForTicket).toHaveBeenCalledWith(ticket.id)
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, {
      type: 'BATCH_ANSWERED',
      batchAnswers: { Q01: 'Keep the route behavior unchanged.' },
      selectedOptions: {},
    })
    // Held for the synchronous path too, and given back when it finishes.
    expect(claimInterviewBatch).toHaveBeenCalledWith(ticket.id, expect.any(Number))
    expect(releaseInterviewBatch).toHaveBeenCalledWith(ticket.id, expect.any(String))
  })

  it('refuses a second answer batch while one is already being processed', async () => {
    const ticket = createInterviewBatchTicket()
    vi.mocked(claimInterviewBatch).mockReturnValueOnce(null)

    const response = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchNumber: 1, answers: { Q01: 'A duplicate submission.' } }),
    })

    // The synchronous path used to skip the claim entirely, so a coverage or
    // mock-mode batch could enter alongside an in-flight AI batch and clear its
    // bookkeeping on the way past.
    expect(response.status).toBe(409)
    expect(handleInterviewQABatch).not.toHaveBeenCalled()
  })

  it('rejects stale and unknown answer-batch identities before claiming the ticket', async () => {
    const ticket = createInterviewBatchTicket({
      batchNumber: 2,
      maxInitialQuestions: 2,
      progress: { current: 1, total: 2 },
    })

    const stale = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchNumber: 1, answers: { Q01: 'Old answer.' } }),
    })
    expect(stale.status).toBe(409)
    expect(claimInterviewBatch).not.toHaveBeenCalled()

    const unknown = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batchNumber: 2,
        answers: { Q99: 'Unknown answer.' },
        selectedOptions: { Q99: ['unknown'] },
        skipReasons: { Q99: 'Unknown reason.' },
      }),
    })
    expect(unknown.status).toBe(400)
    expect(claimInterviewBatch).not.toHaveBeenCalled()
  })

  it('rejects malformed answer batches, incompatible selections, and reasons for answered questions', async () => {
    const notWaiting = createBasicTicket().ticket
    const wrongStatus = await app.request(`/api/tickets/${notWaiting.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchNumber: 1, answers: {} }),
    })
    expect(wrongStatus.status).toBe(409)
    expect(await wrongStatus.json()).toEqual({ error: 'Ticket is not waiting for interview answers' })

    const malformedTicket = createInterviewBatchTicket()
    const malformed = await app.request(`/api/tickets/${malformedTicket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    })
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toEqual({ error: 'Answer batch request body must be valid JSON' })

    const invalidPayloadTicket = createInterviewBatchTicket()
    const invalidPayload = await app.request(`/api/tickets/${invalidPayloadTicket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchNumber: 0, answers: {} }),
    })
    expect(invalidPayload.status).toBe(400)
    expect(await invalidPayload.json()).toMatchObject({ error: 'Invalid answers payload' })

    const invalidSelectionTicket = createInterviewBatchTicket()
    const invalidSelection = await app.request(`/api/tickets/${invalidSelectionTicket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchNumber: 1, answers: {}, selectedOptions: { Q01: ['option-a'] } }),
    })
    expect(invalidSelection.status).toBe(400)
    expect(await invalidSelection.json()).toMatchObject({
      error: 'Invalid answers payload',
      details: ['Question Q01 is free text and cannot carry selected options.'],
    })

    const reasonTicket = createInterviewBatchTicket()
    const reasonForAnswer = await app.request(`/api/tickets/${reasonTicket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batchNumber: 1,
        answers: { Q01: 'This is an answer, not a skip.' },
        skipReasons: { Q01: 'Not applicable.' },
      }),
    })
    expect(reasonForAnswer.status).toBe(400)
    expect(await reasonForAnswer.json()).toEqual({
      error: 'A skip reason was sent for a question that is not being skipped',
      questionIds: ['Q01'],
    })
    expect(claimInterviewBatch).not.toHaveBeenCalled()
  })

  it('moves a completed synchronous batch into the interview-complete state when the final answer is skipped', async () => {
    const ticket = createInterviewBatchTicket()
    vi.mocked(handleInterviewQABatch).mockResolvedValueOnce({
      questions: [],
      progress: { current: 1, total: 1 },
      isComplete: true,
      isFinalFreeForm: true,
      aiCommentary: 'The interview is complete.',
      batchNumber: 1,
    })

    const response = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchNumber: 1, answers: { Q01: '' } }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ isComplete: true, isFinalFreeForm: true })
    expect(handleInterviewQABatch).toHaveBeenCalledWith(ticket.id, { Q01: '' }, {}, {}, undefined, expect.any(String))
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'INTERVIEW_COMPLETE' })
  })

  it('announces a completed asynchronous batch after accepting it', async () => {
    const ticket = createInterviewBatchTicket()
    vi.mocked(claimInterviewBatch).mockImplementationOnce(claimDurableInterviewBatch)
    vi.mocked(releaseInterviewBatch).mockImplementationOnce(releaseDurableInterviewBatch)
    const previousMode = process.env.LOOPTROOP_OPENCODE_MODE
    delete process.env.LOOPTROOP_OPENCODE_MODE
    vi.mocked(processInterviewBatchAsync).mockResolvedValueOnce({
      questions: [],
      progress: { current: 1, total: 1 },
      isComplete: true,
      isFinalFreeForm: true,
      aiCommentary: 'The interview is complete.',
      batchNumber: 1,
    })

    try {
      const response = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchNumber: 1, answers: { Q01: 'The final answer.' } }),
      })

      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ accepted: true })
      await vi.waitFor(() => expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'INTERVIEW_COMPLETE' }))
    } finally {
      if (previousMode === undefined) delete process.env.LOOPTROOP_OPENCODE_MODE
      else process.env.LOOPTROOP_OPENCODE_MODE = previousMode
    }
  })

  it('releases the answer claim and returns an error when synchronous batch processing fails', async () => {
    const ticket = createInterviewBatchTicket()
    vi.mocked(handleInterviewQABatch).mockRejectedValueOnce(new Error('Synthetic batch failure.'))

    const response = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchNumber: 1, answers: { Q01: 'An answer.' } }),
    })

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'Failed to process batch',
      details: 'Synthetic batch failure.',
    })
    expect(releaseInterviewBatch).toHaveBeenCalledWith(ticket.id, expect.any(String))
  })

  it('blocks a failed asynchronous AI submission with diagnostics so recovery actions can be offered', async () => {
    const ticket = createInterviewBatchTicket()
    vi.mocked(claimInterviewBatch).mockImplementationOnce(claimDurableInterviewBatch)
    vi.mocked(releaseInterviewBatch).mockImplementationOnce(releaseDurableInterviewBatch)
    const previousMode = process.env.LOOPTROOP_OPENCODE_MODE
    delete process.env.LOOPTROOP_OPENCODE_MODE
    const diagnostics = {
      kind: 'transport',
      source: 'opencode',
      summary: 'The interview request lost its connection.',
      sessionId: 'interview-failed-session',
      modelId: 'test/model',
    }
    vi.mocked(processInterviewBatchAsync).mockRejectedValueOnce(Object.assign(
      new Error(diagnostics.summary),
      { blockedErrorDiagnostics: diagnostics },
    ))

    try {
      const response = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchNumber: 1, answers: { Q01: 'Keep this answer.' } }),
      })

      expect(response.status).toBe(202)
      await vi.waitFor(() => expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, expect.objectContaining({
        type: 'ERROR',
        message: diagnostics.summary,
        diagnostics: expect.objectContaining({ sessionId: diagnostics.sessionId, kind: diagnostics.kind }),
      })))
    } finally {
      if (previousMode === undefined) delete process.env.LOOPTROOP_OPENCODE_MODE
      else process.env.LOOPTROOP_OPENCODE_MODE = previousMode
    }
  })

  it('ignores an old asynchronous AI failure after the interview has moved on', async () => {
    const ticket = createInterviewBatchTicket()
    const previousMode = process.env.LOOPTROOP_OPENCODE_MODE
    delete process.env.LOOPTROOP_OPENCODE_MODE
    let rejectModel: ((error: Error) => void) | undefined
    vi.mocked(processInterviewBatchAsync).mockImplementationOnce(() => new Promise((_, reject) => { rejectModel = reject }))

    try {
      const response = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchNumber: 1, answers: { Q01: 'Keep this answer.' } }),
      })
      expect(response.status).toBe(202)
      patchTicket(ticket.id, { status: 'WAITING_INTERVIEW_APPROVAL' })
      rejectModel?.(Object.assign(new Error('Late AI failure'), {
        blockedErrorDiagnostics: { kind: 'transport', source: 'opencode', summary: 'Late AI failure', sessionId: 'old-session' },
      }))
      await new Promise(resolve => setImmediate(resolve))

      expect(sendTicketEvent).not.toHaveBeenCalledWith(ticket.id, expect.objectContaining({ type: 'ERROR' }))
      expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_INTERVIEW_APPROVAL')
    } finally {
      if (previousMode === undefined) delete process.env.LOOPTROOP_OPENCODE_MODE
      else process.env.LOOPTROOP_OPENCODE_MODE = previousMode
    }
  })

  it('refuses answer submission while a skip-all stop is awaiting confirmation', async () => {
    const ticket = createInterviewBatchTicket()
    const initialClaim = claimDurableInterviewBatch(ticket.id)
    expect(initialClaim).toBeTruthy()
    expect(markInterviewBatchStopPending(ticket.id, initialClaim!, 'skip')).toBe(true)
    const pendingStopToken = getPendingInterviewBatchStopToken(ticket.id, 'skip')
    expect(pendingStopToken).toBeTruthy()

    try {
      const response = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchNumber: 1, answers: { Q01: 'Do not overlap skip-all.' } }),
      })
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({
        error: 'A skip-all stop is awaiting confirmation; try again shortly',
      })
      expect(handleInterviewQABatch).not.toHaveBeenCalled()
    } finally {
      if (pendingStopToken) {
        const confirmedClaim = claimInterviewBatchAfterConfirmedStop(ticket.id, 'skip', pendingStopToken)
        if (confirmedClaim) releaseDurableInterviewBatch(ticket.id, confirmedClaim)
      }
    }
  })

  it('keeps a timeout claim when mocked processing cannot provide durable state', async () => {
    // The suite runs in mock mode, where every batch takes the synchronous
    // path. The asynchronous path is the one with the timeout arm.
    const previousMode = process.env.LOOPTROOP_OPENCODE_MODE
    delete process.env.LOOPTROOP_OPENCODE_MODE
    vi.useFakeTimers()
    try {
      const ticket = createInterviewBatchTicket()
      // Never settles, which is what a background task that ignores the abort
      // looks like. The safety route test covers confirmed cleanup with a real
      // process; this mock supplies no persisted receipt to restore here.
      vi.mocked(processInterviewBatchAsync).mockReturnValue(new Promise(() => {}))

      const response = await app.request(`/api/tickets/${ticket.id}/answer-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchNumber: 1, answers: { Q01: 'An answer that will hang.' } }),
      })
      expect(response.status).toBe(202)
      expect(releaseInterviewBatch).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
      expect(releaseInterviewBatch).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      if (previousMode === undefined) delete process.env.LOOPTROOP_OPENCODE_MODE
      else process.env.LOOPTROOP_OPENCODE_MODE = previousMode
    }
  })

  it('keeps a timeout claim when mocked processing cannot prove restoration', async () => {
    const previousMode = process.env.LOOPTROOP_OPENCODE_MODE
    delete process.env.LOOPTROOP_OPENCODE_MODE
    vi.useFakeTimers()
    try {
      const ticket = createInterviewBatchTicket()
      vi.mocked(processInterviewBatchAsync).mockReturnValue(new Promise(() => {}))

      const request = () => app.request(`/api/tickets/${ticket.id}/answer-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchNumber: 1, answers: { Q01: 'An answer that will hang.' } }),
      })

      expect((await request()).status).toBe(202)
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
      expect(abortTicketSessions).not.toHaveBeenCalled()
      expect(releaseInterviewBatch).not.toHaveBeenCalled()

      expect((await request()).status).toBe(202)
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
      expect(abortTicketSessions).not.toHaveBeenCalled()
      expect(releaseInterviewBatch).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      if (previousMode === undefined) delete process.env.LOOPTROOP_OPENCODE_MODE
      else process.env.LOOPTROOP_OPENCODE_MODE = previousMode
    }
  })
})
