/**
 * Fast Track's two model calls and the interview around them: one batch of
 * questions, answered or skipped without a model, then a bead plan that goes
 * straight to approval.
 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { generateDrafts } from '../../council/drafter'
import { parseInterviewSessionSnapshot, INTERVIEW_SESSION_ARTIFACT } from '../../phases/interview/sessionState'
import { requireCompiledInterviewArtifact } from '../../phases/interview/compiled'
import { readBeadsFile } from '../../phases/beads/beadsFile'
import { getLatestPhaseArtifact, patchTicket, readTicketFile } from '../../storage/tickets'
import { broadcaster } from '../../sse/broadcaster'
import { TEST } from '../../test/factories'
import { createInitializedTestTicket, createTestRepoManager, resetTestDb } from '../../test/integration'
import {
  claimInterviewBatch,
  handleFastTrackInterview,
  handleInterviewQABatch,
  handleInterviewQAStart,
  skipAllInterviewQuestionsToApproval,
  snapshotFingerprint,
} from '../phases/interviewPhase'
import { handleBeadsDraft, handleMockBeadsDraft } from '../phases/beadsPhase'

const { generateDraftsMock, mockMode } = vi.hoisted(() => ({
  generateDraftsMock: vi.fn(),
  mockMode: { on: false },
}))

vi.mock('../../opencode/factory', () => ({
  getOpenCodeAdapter: () => ({}),
  isMockOpenCodeMode: () => mockMode.on,
}))

vi.mock('../../council/drafter', async importOriginal => ({
  ...await importOriginal<typeof import('../../council/drafter')>(),
  generateDrafts: generateDraftsMock,
}))

const repoManager = createTestRepoManager('fast-track')

const BATCH = [
  '<INTERVIEW_BATCH>',
  'batch_number: 1',
  'progress: {current: 1, total: 1}',
  'is_final_free_form: false',
  'ai_commentary: The ticket leaves the format open.',
  'questions:',
  ...['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6'].flatMap(id => [
    `  - id: ${id}`,
    `    question: "Question ${id}?"`,
    '    answer_type: free_text',
  ]),
  '</INTERVIEW_BATCH>',
].join('\n')

const PLAN = [
  'beads:',
  '  - id: add-flag',
  '    title: Add the flag',
  '    prdRefs: []',
  '    description: Add the flag to the command.',
  '    contextGuidance:',
  '      patterns: [Follow the existing flags.]',
  '      anti_patterns: [Do not add a new parser.]',
  '    acceptanceCriteria: [The flag works.]',
  '    tests: [A test passes the flag.]',
  '    testCommands: []',
  '    testCommandReason: The repository has no test runner.',
].join('\n')

/** Runs the handler's own validator on a canned reply, as the real drafter would. */
function reply(content: string) {
  generateDraftsMock.mockImplementation(async (...args: Parameters<typeof generateDrafts>) => {
    const members = args[1]
    try {
      const validated = args[9]!(content)
      return {
        drafts: [{ memberId: members[0]!.modelId, outcome: 'completed', content: validated.normalizedContent ?? content, duration: 1 }],
        memberOutcomes: { [members[0]!.modelId]: 'completed' },
      }
    } catch (error) {
      return {
        drafts: [{ memberId: members[0]!.modelId, outcome: 'invalid_output', content: '', duration: 1, error: (error as Error).message }],
        memberOutcomes: { [members[0]!.modelId]: 'invalid_output' },
      }
    }
  })
}

async function makeTicket(status: string) {
  const setup = await createInitializedTestTicket(repoManager, { title: 'Add a flag', description: 'Add --verbose.' })
  patchTicket(setup.ticket.id, { status, lockedFastTrackEnabled: true, lockedFastTrackInterviewEnabled: true })
  const context = {
    ...setup.context,
    lockedMainImplementer: TEST.implementer,
    lockedFastTrackEnabled: true,
    lockedFastTrackInterviewEnabled: true,
  }
  return { ...setup, context }
}

const session = (ticketId: string) =>
  parseInterviewSessionSnapshot(getLatestPhaseArtifact(ticketId, INTERVIEW_SESSION_ARTIFACT)?.content)

const signal = () => new AbortController().signal

describe('Fast Track', () => {
  beforeEach(() => {
    resetTestDb()
    generateDraftsMock.mockReset()
    mockMode.on = false
  })

  afterAll(() => {
    resetTestDb()
    repoManager.cleanup()
  })

  it('asks one model for at most five questions and stores them as the current batch', async () => {
    const { ticket, context } = await makeTicket('COMPILING_INTERVIEW')
    reply(BATCH)
    const sendEvent = vi.fn()

    await handleFastTrackInterview(ticket.id, context, sendEvent, signal())

    expect(generateDraftsMock.mock.calls[0]![1]).toEqual([expect.objectContaining({ modelId: TEST.implementer })])
    expect(sendEvent).toHaveBeenCalledWith({ type: 'READY' })
    const snapshot = session(ticket.id)!
    expect(snapshot.currentBatch).toMatchObject({ source: 'fast_track', batchNumber: 1 })
    expect(snapshot.currentBatch!.questions.map(question => question.id)).toEqual(['Q1', 'Q2', 'Q3', 'Q4', 'Q5'])
    expect(snapshot.maxFollowUps).toBe(0)
    expect(requireCompiledInterviewArtifact(getLatestPhaseArtifact(ticket.id, 'interview_compiled')?.content).questionCount).toBe(5)
    expect(getLatestPhaseArtifact(ticket.id, 'interview_winner')?.content).toBe(JSON.stringify({ winnerId: TEST.implementer }))
  })

  it('goes straight to planning when the model has nothing to ask', async () => {
    const { ticket, context } = await makeTicket('COMPILING_INTERVIEW')
    reply([
      '<INTERVIEW_BATCH>',
      'batch_number: 1',
      'progress: {current: 1, total: 1}',
      'is_final_free_form: false',
      'ai_commentary: The ticket is complete.',
      'questions: []',
      '</INTERVIEW_BATCH>',
    ].join('\n'))
    const sendEvent = vi.fn()

    await handleFastTrackInterview(ticket.id, context, sendEvent, signal())

    expect(sendEvent).toHaveBeenCalledWith({ type: 'INTERVIEW_COMPLETE' })
    expect(sendEvent).toHaveBeenCalledTimes(1)
    expect(session(ticket.id)).toBeNull()
    expect(getLatestPhaseArtifact(ticket.id, 'interview_compiled')).toBeUndefined()
    expect(readTicketFile(ticket.id, 'interview.yaml')).toBeNull()
  })

  it('reports a reply that is not a question batch', async () => {
    const { ticket, context } = await makeTicket('COMPILING_INTERVIEW')
    reply('I have no questions.')
    const sendEvent = vi.fn()

    await expect(handleFastTrackInterview(ticket.id, context, sendEvent, signal())).rejects.toThrow('Fast Track questions failed')
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('takes the answers without a model call and writes the plan from them', async () => {
    const { ticket, context, paths } = await makeTicket('COMPILING_INTERVIEW')
    reply(BATCH)
    await handleFastTrackInterview(ticket.id, context, vi.fn(), signal())
    patchTicket(ticket.id, { status: 'WAITING_INTERVIEW_ANSWERS' })
    const broadcast = vi.spyOn(broadcaster, 'broadcast')
    const sendEvent = vi.fn()

    // Re-entering the status only shows the stored batch; no PROM4 session is started.
    await handleInterviewQAStart(ticket.id, context, sendEvent, signal())
    expect(broadcast).toHaveBeenCalledWith(ticket.id, 'needs_input', expect.objectContaining({ type: 'interview_batch' }))
    expect(sendEvent).not.toHaveBeenCalled()
    broadcast.mockRestore()

    const claim = claimInterviewBatch(ticket.id)!
    const result = await handleInterviewQABatch(ticket.id, { Q1: 'Plain text.' }, {}, {}, undefined, claim)
    expect(result.isComplete).toBe(true)
    expect(readTicketFile(ticket.id, 'interview.yaml')).toContain('Plain text.')

    // A restart between saving the answers and leaving the status still moves on.
    await handleInterviewQAStart(ticket.id, context, sendEvent, signal())
    expect(sendEvent).toHaveBeenCalledWith({ type: 'INTERVIEW_COMPLETE' })

    patchTicket(ticket.id, { status: 'DRAFTING_BEADS' })
    reply(PLAN)
    sendEvent.mockClear()
    await handleBeadsDraft(ticket.id, context, sendEvent, signal())

    expect(sendEvent).toHaveBeenCalledWith({ type: 'DRAFTS_READY' })
    const prompt = (generateDraftsMock.mock.lastCall![2] as Array<{ content: string }>)[0]!.content
    expect(prompt).toContain('There is no PRD')
    expect(prompt).toContain('Plain text.')
    expect(readBeadsFile(paths.beadsPath)).toEqual([
      expect.objectContaining({ id: 'add-flag', priority: 1, status: 'pending', prdRefs: [] }),
    ])
  })

  it('hands the planner the notes left on skipped questions, and drops PRD references', async () => {
    const { ticket, context, paths } = await makeTicket('COMPILING_INTERVIEW')
    reply(BATCH)
    await handleFastTrackInterview(ticket.id, context, vi.fn(), signal())
    patchTicket(ticket.id, { status: 'WAITING_INTERVIEW_ANSWERS' })
    await handleInterviewQABatch(ticket.id, { Q1: 'Plain text.' }, {}, { Q2: 'Keep the current default.' }, undefined, claimInterviewBatch(ticket.id)!)

    patchTicket(ticket.id, { status: 'DRAFTING_BEADS' })
    // There is no PRD, so a reference the model wrote anyway must not reach approval.
    reply(PLAN.replace('prdRefs: []', 'prdRefs: [US-1-1]'))
    await handleBeadsDraft(ticket.id, context, vi.fn(), signal())

    const prompt = (generateDraftsMock.mock.lastCall![2] as Array<{ content: string }>)[0]!.content
    expect(prompt).toContain('## Why These Questions Were Skipped\nThe person who skipped')
    expect(prompt).toContain('when you decide those questions in the plan.')
    expect(prompt).toContain('Keep the current default.')
    expect(readBeadsFile(paths.beadsPath)).toEqual([expect.objectContaining({ id: 'add-flag', prdRefs: [] })])
  })

  it('rewrites a missing interview.yaml before moving on after a restart', async () => {
    const { ticket, context, paths } = await makeTicket('COMPILING_INTERVIEW')
    reply(BATCH)
    await handleFastTrackInterview(ticket.id, context, vi.fn(), signal())
    patchTicket(ticket.id, { status: 'WAITING_INTERVIEW_ANSWERS' })
    await handleInterviewQABatch(ticket.id, { Q1: 'Plain text.' }, {}, {}, undefined, claimInterviewBatch(ticket.id)!)
    // The process stopped after saving the answers and before writing the file.
    rmSync(join(paths.ticketDir, 'interview.yaml'))
    const sendEvent = vi.fn()

    await handleInterviewQAStart(ticket.id, context, sendEvent, signal())

    expect(readTicketFile(ticket.id, 'interview.yaml')).toContain('Plain text.')
    expect(sendEvent).toHaveBeenCalledWith({ type: 'INTERVIEW_COMPLETE' })
  })

  it('skips the whole batch without writing a coverage result', async () => {
    const { ticket, context } = await makeTicket('COMPILING_INTERVIEW')
    reply(BATCH)
    await handleFastTrackInterview(ticket.id, context, vi.fn(), signal())
    patchTicket(ticket.id, { status: 'WAITING_INTERVIEW_ANSWERS' })

    skipAllInterviewQuestionsToApproval(ticket.id, {}, {
      claimToken: claimInterviewBatch(ticket.id)!,
      expectedSnapshotFingerprint: snapshotFingerprint(session(ticket.id)!),
    })

    expect(session(ticket.id)!.completedAt).not.toBeNull()
    expect(getLatestPhaseArtifact(ticket.id, 'interview_coverage', 'VERIFYING_INTERVIEW_COVERAGE')).toBeUndefined()
  })

  it('fails the interview status when no batch was ever stored', async () => {
    const { ticket, context } = await makeTicket('WAITING_INTERVIEW_ANSWERS')
    const sendEvent = vi.fn()

    await handleInterviewQAStart(ticket.id, context, sendEvent, signal())

    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'ERROR', codes: ['FAST_TRACK_NO_QUESTIONS'] }))
  })

  it('runs both steps in mock mode without OpenCode', async () => {
    const { ticket, context, paths } = await makeTicket('COMPILING_INTERVIEW')
    mockMode.on = true
    const sendEvent = vi.fn()

    await handleFastTrackInterview(ticket.id, context, sendEvent, signal())
    patchTicket(ticket.id, { status: 'DRAFTING_BEADS' })
    await handleMockBeadsDraft(ticket.id, context, sendEvent)

    expect(generateDraftsMock).not.toHaveBeenCalled()
    expect(session(ticket.id)!.currentBatch?.source).toBe('fast_track')
    expect(sendEvent.mock.calls.map(([event]) => event.type)).toEqual(['READY', 'DRAFTS_READY'])
    expect(readBeadsFile(paths.beadsPath).length).toBeGreaterThan(0)
  })
})
