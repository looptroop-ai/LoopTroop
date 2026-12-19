import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { makeTempDir, removeTempDir } from '../../test/tempDir'
import { TEST } from '../../test/factories'

vi.mock('../../sse/broadcaster', () => ({
  broadcaster: {
    broadcast: vi.fn(),
  },
}))

vi.mock('../questionWindows', async (importOriginal) => ({
  ...await importOriginal<typeof import('../questionWindows')>(),
  attachRequest: vi.fn(),
  markRequestReplied: vi.fn(),
  markRequestRejectedExternally: vi.fn(),
}))

vi.mock('../aiQuestionSettings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../aiQuestionSettings')>(),
  resolveAiQuestionSettings: vi.fn(() => ({ enabled: true, windowMs: 120_000 })),
}))

import * as ticketsModule from '../../storage/tickets'
import * as atomicAppendModule from '../../io/atomicAppend'
import * as projectionModule from '../../log/projection'
import { expandStoredLogEntry } from '../../log/storedEntry'
import { broadcaster } from '../../sse/broadcaster'
import * as questionWindowsModule from '../questionWindows'
import * as aiQuestionSettingsModule from '../aiQuestionSettings'
import * as phaseAttemptsModule from '../../storage/ticketPhaseAttempts'
import type { Message } from '../../opencode/types'

const projectRoot = makeTempDir('looptroop-opencode-log-canonicalization-')
const executionLogPath = resolve(projectRoot, 'execution-log.jsonl')
const debugLogPath = resolve(projectRoot, 'execution-log.debug.jsonl')
const aiLogPath = resolve(projectRoot, 'execution-log.ai.jsonl')

afterAll(() => removeTempDir(projectRoot))

vi.spyOn(ticketsModule, 'getTicketPaths').mockReturnValue({
  projectRoot,
  executionLogPath,
  debugLogPath,
  aiLogPath,
  worktreePath: resolve(projectRoot, 'worktree'),
  ticketDir: resolve(projectRoot, 'ticket-dir'),
  executionSetupDir: resolve(projectRoot, 'ticket-dir/.ticket/runtime/execution-setup'),
  executionSetupProfilePath: resolve(projectRoot, 'ticket-dir/.ticket/runtime/execution-setup-profile.json'),
  baseBranch: 'main',
  beadsPath: resolve(projectRoot, 'beads.jsonl'),
})
// Appends resolve only their own log file: point both lookups at the same temp files.
vi.spyOn(ticketsModule, 'getTicketStorageContext').mockReturnValue({ projectId: 1, projectRoot, externalId: 'T-1' })
const logPaths = { normal: executionLogPath, debug: debugLogPath, ai: aiLogPath }
vi.spyOn(projectionModule, 'resolveTicketLogPath').mockImplementation((_storage, channel) => logPaths[channel])

const mockAppend = vi.fn((_path: string, line: string) => ({
  offset: 0,
  length: Buffer.byteLength(`${line}\n`),
}))
vi.spyOn(atomicAppendModule, 'safeAtomicAppendWithin').mockImplementation((root, path, line) => mockAppend(resolve(root, path), line))
const mockBroadcast = vi.mocked(broadcaster.broadcast)

import {
  createOpenCodeStreamState,
  emitOpenCodeSessionLogs,
  emitOpenCodeStreamEvent,
} from '../phases/helpers'
import { emitDebugLog } from '../phases/logEmission'

// Lines are stored once on disk (see server/log/storedEntry.ts); assert on the entry readers see.
function getPersistedEntries() {
  return mockAppend.mock.calls.map(([, payload]) => expandStoredLogEntry(JSON.parse(payload)))
}

function getNormalPersistedEntries() {
  return mockAppend.mock.calls
    .filter(([logPath]) => logPath === executionLogPath)
    .map(([, payload]) => expandStoredLogEntry(JSON.parse(payload)))
}

function getAiPersistedEntries() {
  return mockAppend.mock.calls
    .filter(([logPath]) => logPath === aiLogPath)
    .map(([, payload]) => expandStoredLogEntry(JSON.parse(payload)))
}

function getPersistedTextEntries() {
  return getNormalPersistedEntries().filter((entry) => entry.kind === 'text')
}

describe('OpenCode log canonicalization', () => {
  beforeEach(() => {
    mockAppend.mockClear()
    mockBroadcast.mockClear()
  })

  it.each(['PRE_FLIGHT_CHECK', 'CODING', 'COUNCIL_DELIBERATING'] as const)('redacts live and raw persisted %s debug diagnostics including the error copy', (phase) => {
    const event = {
      type: 'debug_event' as const, sessionId: 'ses-private-diagnostic', eventName: 'session.retry.scheduled',
      summary: 'Authorization: Bearer stream-summary-secret', severity: 'error' as const,
      details: {
        attempt: 2, inputToken: 12, startToken: 'process-identity', cursor: 'cursor-real',
        error: { status: 502, authorization: 'stream-header-secret', response: '{"apiKey":"stream-body-secret"}' },
      },
    }
    const original = JSON.stringify(event)
    emitOpenCodeStreamEvent(TEST.ticketId, TEST.externalId, phase, TEST.model, event.sessionId, event, createOpenCodeStreamState())

    for (const evidence of [JSON.stringify(mockBroadcast.mock.calls), JSON.stringify(mockAppend.mock.calls)]) {
      expect(evidence).toContain('[redacted]')
      expect(evidence).not.toMatch(/stream-(?:summary|header|body)-secret/)
    }
    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'debug', data: expect.objectContaining({
        attempt: 2, inputToken: 12, startToken: 'process-identity', cursor: 'cursor-real',
        error: { status: 502, authorization: '[redacted]', response: '{"apiKey":"[redacted]"}' },
      }) }),
      expect.objectContaining({ type: 'error', source: 'error', audience: 'debug', content: '[ERROR] Authorization: [redacted]' }),
    ]))
    expect(JSON.stringify(event)).toBe(original)
  })

  it('retains separate physical DEBUG records when only their credential values differ', () => {
    for (const apiKey of ['stream-first-secret', 'stream-second-secret']) {
      emitDebugLog(TEST.ticketId, 'CODING', 'provider.failed', { sessionId: 'ses-repeat', error: { apiKey } })
    }

    const records = getPersistedEntries().filter((entry) => entry.type === 'debug')
    expect(records).toHaveLength(2)
    expect(records.map((entry) => entry.data.error)).toEqual([{ apiKey: '[redacted]' }, { apiKey: '[redacted]' }])
    expect(mockBroadcast.mock.calls.filter(([, , entry]) => entry.type === 'debug')).toHaveLength(2)
    expect(JSON.stringify(mockAppend.mock.calls)).not.toMatch(/stream-(?:first|second)-secret/)
  })

  it('persists a single canonical text row for a single text-part assistant response', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'COUNCIL_DELIBERATING', 'openai/gpt-5-mini', 'ses-1', {
      type: 'text',
      sessionId: 'ses-1',
      messageId: 'msg-1',
      partId: 'part-1',
      text: 'questions:\n  - id: Q01',
      streaming: true,
      complete: true,
    }, state)
    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'COUNCIL_DELIBERATING', 'openai/gpt-5-mini', 'ses-1', {
      type: 'done',
      sessionId: 'ses-1',
    }, state)

    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'COUNCIL_DELIBERATING',
      'openai/gpt-5-mini',
      'ses-1',
      'draft',
      'questions:\n  - id: Q01',
      [
        {
          id: 'msg-1',
          role: 'assistant',
          content: 'questions:\n  - id: Q01',
        },
      ],
      state,
    )

    const textEntries = getPersistedTextEntries()
    expect(textEntries).toEqual([
      expect.objectContaining({
        entryId: 'ses-1:msg-1:text',
        content: 'questions:\n  - id: Q01',
        kind: 'text',
        op: 'finalize',
      }),
    ])
    expect(getPersistedEntries().some((entry) => entry.entryId === 'ses-1:transcript-summary')).toBe(false)
  })

  it('persists structured model and session attribution on OpenCode summary rows across stages', () => {
    const memberId = 'openai/gpt-5-mini'
    const stages = ['draft', 'vote', 'coverage', 'refine'] as const

    for (const stage of stages) {
      emitOpenCodeSessionLogs(
        '1:T-42',
        'T-42',
        'COUNCIL_DELIBERATING',
        memberId,
        `ses-${stage}`,
        stage,
        `${stage} response`,
        [
          {
            id: `msg-${stage}`,
            role: 'assistant',
            content: `${stage} response`,
          },
        ],
        createOpenCodeStreamState(),
      )
    }

    const summaryEntries = getPersistedEntries().filter((entry) =>
      typeof entry.message === 'string' && entry.message.startsWith('OpenCode '),
    )

    expect(summaryEntries).toEqual(expect.arrayContaining(
      stages.map((stage) => expect.objectContaining({
        message: `OpenCode ${stage}: ${memberId} session=ses-${stage}, messages=1, responseChars=${`${stage} response`.length}.`,
        source: 'system',
        modelId: memberId,
        sessionId: `ses-${stage}`,
      })),
    ))
  })

  it.each(['', ' \n '])('attributes blank response %j to its session without claiming a restart', (response) => {
    emitOpenCodeSessionLogs(
      TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-empty', 'coding_main',
      response, [], createOpenCodeStreamState(), 'bead-empty', 2,
    )

    expect(getNormalPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: expect.stringContaining('session=ses-empty, messages=0, responseChars=0.'),
        modelId: TEST.model,
        sessionId: 'ses-empty',
        beadId: 'bead-empty',
        beadIteration: 2,
      }),
      expect.objectContaining({
        message: 'OpenCode returned no response text (stage: coding_main, messages: 0).',
        modelId: TEST.model,
        sessionId: 'ses-empty',
        beadId: 'bead-empty',
        beadIteration: 2,
      }),
    ]))
    expect(JSON.stringify(getPersistedEntries())).not.toContain('will be started')
    expect(JSON.stringify(getPersistedEntries())).not.toContain('was restarted')
  })

  it('backfills available transcript text without logging an empty-response milestone', () => {
    emitOpenCodeSessionLogs(
      TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-transcript', 'coding_main',
      '', [{ id: 'msg-transcript', role: 'assistant', content: 'Visible transcript response.' }],
      createOpenCodeStreamState(),
    )

    expect(getPersistedTextEntries()).toContainEqual(expect.objectContaining({
      sessionId: 'ses-transcript', content: 'Visible transcript response.',
    }))
    expect(getNormalPersistedEntries()).toContainEqual(expect.objectContaining({
      message: expect.stringContaining('session=ses-transcript, messages=1, responseChars=28.'),
      sessionId: 'ses-transcript',
    }))
    expect(getNormalPersistedEntries().some((entry) => String(entry.message).includes('no response text'))).toBe(false)
  })

  it('combines multiple text parts for the same assistant message into one persisted row', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'DRAFTING_PRD', 'openai/gpt-5-codex', 'ses-2', {
      type: 'text',
      sessionId: 'ses-2',
      messageId: 'msg-2',
      partId: 'part-a',
      text: 'prd:\n',
      streaming: true,
      complete: false,
    }, state)
    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'DRAFTING_PRD', 'openai/gpt-5-codex', 'ses-2', {
      type: 'text',
      sessionId: 'ses-2',
      messageId: 'msg-2',
      partId: 'part-b',
      text: '  title: Canonical PRD',
      streaming: true,
      complete: true,
    }, state)
    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'DRAFTING_PRD', 'openai/gpt-5-codex', 'ses-2', {
      type: 'done',
      sessionId: 'ses-2',
    }, state)

    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'DRAFTING_PRD',
      'openai/gpt-5-codex',
      'ses-2',
      'draft',
      'prd:\n  title: Canonical PRD',
      [
        {
          id: 'msg-2',
          role: 'assistant',
          content: 'prd:\n  title: Canonical PRD',
        },
      ],
      state,
    )

    const textEntries = getPersistedTextEntries()
    expect(textEntries).toHaveLength(1)
    expect(textEntries[0]).toMatchObject({
      entryId: 'ses-2:msg-2:text',
      content: 'prd:\n  title: Canonical PRD',
      op: 'finalize',
    })
  })

  it('classifies streamed tool-loop narration as assistant activity and only the terminal message as output', () => {
    const state = createOpenCodeStreamState()
    const base = ['1:T-42', 'T-42', 'CODING', 'openai/gpt-5.4', 'ses-loop'] as const

    emitOpenCodeStreamEvent(...base, {
      type: 'text',
      sessionId: 'ses-loop',
      messageId: 'msg-progress',
      partId: 'part-progress',
      text: 'Tests passed. Checking lint next.',
      streaming: false,
      complete: true,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'tool',
      sessionId: 'ses-loop',
      messageId: 'msg-progress',
      partId: 'part-tool',
      tool: 'bash',
      callId: 'call-tool',
      status: 'completed',
      output: 'lint passed',
      complete: true,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'text',
      sessionId: 'ses-loop',
      messageId: 'msg-final',
      partId: 'part-final',
      text: '<BEAD_STATUS>{"status":"done"}</BEAD_STATUS>',
      streaming: false,
      complete: true,
    }, state)
    emitOpenCodeStreamEvent(...base, { type: 'done', sessionId: 'ses-loop' }, state)

    emitOpenCodeSessionLogs(
      ...base,
      'coding_main',
      '<BEAD_STATUS>{"status":"done"}</BEAD_STATUS>',
      [
        { id: 'user-loop', role: 'user', content: 'Implement the bead.' },
        {
          id: 'msg-progress',
          role: 'assistant',
          content: 'Tests passed. Checking lint next.',
          parts: [{
            id: 'part-progress',
            sessionID: 'ses-loop',
            messageID: 'msg-progress',
            type: 'text',
            text: 'Tests passed. Checking lint next.',
          }],
        },
        {
          id: 'msg-final',
          role: 'assistant',
          content: '<BEAD_STATUS>{"status":"done"}</BEAD_STATUS>',
          parts: [{
            id: 'part-final',
            sessionID: 'ses-loop',
            messageID: 'msg-final',
            type: 'text',
            text: '<BEAD_STATUS>{"status":"done"}</BEAD_STATUS>',
          }],
        },
      ],
      state,
    )

    const assistantEntries = getNormalPersistedEntries()
      .filter((entry) => entry.entryId === 'ses-loop:msg-progress:text')
    const finalEntries = getNormalPersistedEntries()
      .filter((entry) => entry.entryId === 'ses-loop:msg-final:text')
    expect(assistantEntries).toEqual([
      expect.objectContaining({
        kind: 'assistant',
        content: '[ASSISTANT] Tests passed. Checking lint next.',
        op: 'finalize',
      }),
    ])
    expect(finalEntries).toEqual([
      expect.objectContaining({
        kind: 'text',
        content: '<BEAD_STATUS>{"status":"done"}</BEAD_STATUS>',
        op: 'finalize',
      }),
    ])
  })

  it('broadcasts progressive text upserts on the 10ms live cadence while only persisting the final row', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const state = createOpenCodeStreamState()

    try {
      emitOpenCodeStreamEvent('1:T-42', 'T-42', 'DRAFTING_PRD', 'openai/gpt-5-codex', 'ses-throttle', {
        type: 'text',
        sessionId: 'ses-throttle',
        messageId: 'msg-throttle',
        partId: 'part-throttle',
        text: 'a',
        streaming: true,
        complete: false,
      }, state)

      emitOpenCodeStreamEvent('1:T-42', 'T-42', 'DRAFTING_PRD', 'openai/gpt-5-codex', 'ses-throttle', {
        type: 'text',
        sessionId: 'ses-throttle',
        messageId: 'msg-throttle',
        partId: 'part-throttle',
        text: 'ab',
        streaming: true,
        complete: false,
      }, state)

      nowSpy.mockReturnValue(1010)
      emitOpenCodeStreamEvent('1:T-42', 'T-42', 'DRAFTING_PRD', 'openai/gpt-5-codex', 'ses-throttle', {
        type: 'text',
        sessionId: 'ses-throttle',
        messageId: 'msg-throttle',
        partId: 'part-throttle',
        text: 'abc',
        streaming: true,
        complete: false,
      }, state)

      emitOpenCodeStreamEvent('1:T-42', 'T-42', 'DRAFTING_PRD', 'openai/gpt-5-codex', 'ses-throttle', {
        type: 'done',
        sessionId: 'ses-throttle',
      }, state)

      const textBroadcasts = mockBroadcast.mock.calls
        .map(([, , payload]) => payload as Record<string, unknown>)
        .filter((payload) => payload.kind === 'text')

      expect(textBroadcasts.map((payload) => ({
        content: payload.content,
        op: payload.op,
        streaming: payload.streaming,
        phaseAttempt: payload.phaseAttempt,
      }))).toEqual([
        { content: 'a', op: 'upsert', streaming: true, phaseAttempt: 1 },
        { content: 'abc', op: 'upsert', streaming: true, phaseAttempt: 1 },
        { content: 'abc', op: 'finalize', streaming: false, phaseAttempt: 1 },
      ])
      expect(getPersistedTextEntries()).toEqual([
        expect.objectContaining({
          entryId: 'ses-throttle:msg-throttle:text',
          content: 'abc',
          op: 'finalize',
        }),
      ])
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('starts the live text cadence only once some part of the message has text', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(2000)
    const state = createOpenCodeStreamState()
    const base = [TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-empty-parts'] as const
    const text = (messageId: string, partId: string, value: unknown) => emitOpenCodeStreamEvent(...base, {
      type: 'text', sessionId: 'ses-empty-parts', messageId, partId,
      text: value as string, streaming: true, complete: false,
    }, state)
    const liveTexts = () => mockBroadcast.mock.calls
      .map(([, , payload]) => payload as Record<string, unknown>)
      .filter((payload) => payload.kind === 'text')
      .map((payload) => payload.content)

    try {
      text('msg-a', 'part-a', '')
      text('msg-a', 'part-b', '')
      expect(liveTexts()).toEqual([])
      expect(state.liveStreamEmissions.size).toBe(0)

      // The empty updates never armed the throttle, so the first text goes out at the same instant.
      text('msg-a', 'part-b', 'b')
      text('msg-a', 'part-a', 'a')
      expect(liveTexts()).toEqual(['b'])

      nowSpy.mockReturnValue(2010)
      text('msg-a', 'part-b', 'bc')
      expect(liveTexts()).toEqual(['b', 'abc'])

      // Malformed non-string texts count exactly as join('') renders them.
      text('msg-array', 'part-array', [])
      text('msg-zero', 'part-zero', 0)
      expect(liveTexts()).toEqual(['b', 'abc', '0'])
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('truncates oversized live debug broadcasts while keeping the persisted debug entry complete', () => {
    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'DRAFTING_PRD',
      'openai/gpt-5-codex',
      'ses-debug',
      'draft',
      'x'.repeat(10_000),
      [
        {
          id: 'msg-debug',
          role: 'assistant',
          content: 'x'.repeat(10_000),
        },
      ],
      createOpenCodeStreamState(),
    )

    const debugBroadcast = mockBroadcast.mock.calls
      .map(([, , payload]) => payload as Record<string, unknown>)
      .find((payload) => payload.type === 'debug' && String(payload.content).includes('opencode.draft.response'))
    expect(String(debugBroadcast?.content)).toContain('debug payload truncated for live stream')
    expect(String(debugBroadcast?.content).length).toBeLessThan(9000)
    expect(debugBroadcast?.phaseAttempt).toBe(1)

    const persistedDebug = getPersistedEntries()
      .find((entry) => entry.type === 'debug' && String(entry.content).includes('opencode.draft.response'))
    expect(String(persistedDebug?.content).length).toBeGreaterThan(10_000)
  })

  it('falls back to one raw output row when no streamed text was observed', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'SCANNING_RELEVANT_FILES',
      'openai/gpt-5-mini',
      'ses-3',
      'relevant_files_scan',
      'files:\n  - src/app.ts',
      [
        {
          id: 'msg-3',
          role: 'assistant',
          content: 'files:\n  - src/app.ts',
        },
      ],
      state,
    )

    const textEntries = getPersistedTextEntries()
    expect(textEntries).toEqual([
      expect.objectContaining({
        entryId: 'ses-3:msg-3:text',
        content: 'files:\n  - src/app.ts',
        kind: 'text',
        op: 'finalize',
      }),
    ])
    expect(getPersistedEntries().some((entry) => entry.entryId === 'ses-3:transcript-summary')).toBe(false)
  })

  it('backfills reasoning, tool, and step AI detail rows from completed session messages', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'SCANNING_RELEVANT_FILES',
      'openai/gpt-5.3-codex',
      'ses-snapshot',
      'relevant_files_scan',
      '<RESULT>done</RESULT>',
      [
        {
          id: 'msg-snapshot',
          role: 'assistant',
          content: '<RESULT>done</RESULT>',
          parts: [
            {
              id: 'step-start-1',
              sessionID: 'ses-snapshot',
              messageID: 'msg-snapshot',
              type: 'step-start',
            },
            {
              id: 'reasoning-1',
              sessionID: 'ses-snapshot',
              messageID: 'msg-snapshot',
              type: 'reasoning',
              text: 'thinking through relevant files',
            },
            {
              id: 'tool-1',
              sessionID: 'ses-snapshot',
              messageID: 'msg-snapshot',
              type: 'tool',
              callID: 'call-1',
              tool: 'bash',
              state: {
                status: 'completed',
                title: 'List source',
                input: { command: 'rg --files src' },
                output: 'src/App.tsx',
              },
            },
            {
              id: 'text-1',
              sessionID: 'ses-snapshot',
              messageID: 'msg-snapshot',
              type: 'text',
              text: '<RESULT>done</RESULT>',
            },
            {
              id: 'step-finish-1',
              sessionID: 'ses-snapshot',
              messageID: 'msg-snapshot',
              type: 'step-finish',
              reason: 'stop',
            },
          ],
        },
      ],
      state,
    )

    const aiEntries = getAiPersistedEntries()
    expect(aiEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-snapshot:step-start-1',
        kind: 'step',
        op: 'append',
        content: 'Step started.',
      }),
      expect.objectContaining({
        entryId: 'ses-snapshot:reasoning-1',
        kind: 'reasoning',
        op: 'finalize',
        content: 'thinking through relevant files',
      }),
      expect.objectContaining({
        entryId: 'ses-snapshot:tool-1',
        kind: 'tool',
        op: 'finalize',
        content: expect.stringContaining('[TOOL] bash completed: List source'),
      }),
      expect.objectContaining({
        entryId: 'ses-snapshot:step-finish-1',
        kind: 'step',
        op: 'finalize',
        content: 'Step finished: stop',
      }),
    ]))
    expect(aiEntries.find((entry) => entry.entryId === 'ses-snapshot:tool-1')?.content).toContain('"command": "rg --files src"')
    expect(aiEntries.find((entry) => entry.entryId === 'ses-snapshot:tool-1')?.content).toContain('Output:\nsrc/App.tsx')
  })

  it('backfills AI detail rows from every assistant message in a tool-use session snapshot', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'SCANNING_RELEVANT_FILES',
      'openai/gpt-5.3-codex',
      'ses-tools',
      'relevant_files_scan',
      '<RELEVANT_FILES_RESULT>done</RELEVANT_FILES_RESULT>',
      [
        {
          id: 'msg-previous-user',
          role: 'user',
          content: 'Previous prompt',
        },
        {
          id: 'msg-previous-assistant',
          role: 'assistant',
          content: 'Old progress narration.',
          parts: [
            {
              id: 'previous-text',
              sessionID: 'ses-tools',
              messageID: 'msg-previous-assistant',
              type: 'text',
              text: 'Old progress narration.',
            },
            {
              id: 'previous-tool-call',
              sessionID: 'ses-tools',
              messageID: 'msg-previous-assistant',
              type: 'tool',
              callID: 'call-previous-tool',
              tool: 'bash',
              state: {
                status: 'completed',
                title: 'Previous command',
                input: { command: 'echo previous' },
                output: 'previous',
              },
            },
          ],
        },
        {
          id: 'msg-current-user',
          role: 'user',
          content: 'Current prompt',
        },
        {
          id: 'msg-tool-turn',
          role: 'assistant',
          content: 'I will inspect the theme variables before answering.',
          parts: [
            {
              id: 'tool-turn-text',
              sessionID: 'ses-tools',
              messageID: 'msg-tool-turn',
              type: 'text',
              text: 'I will inspect the theme variables before answering.',
            },
            {
              id: 'tool-turn-step-start',
              sessionID: 'ses-tools',
              messageID: 'msg-tool-turn',
              type: 'step-start',
            },
            {
              id: 'tool-turn-reasoning',
              sessionID: 'ses-tools',
              messageID: 'msg-tool-turn',
              type: 'reasoning',
              text: 'I need to inspect theme files before answering.',
            },
            {
              id: 'tool-turn-call',
              sessionID: 'ses-tools',
              messageID: 'msg-tool-turn',
              type: 'tool',
              callID: 'call-tool-turn',
              tool: 'read',
              state: {
                status: 'completed',
                title: 'Read theme variables',
                input: { filePath: 'ui/src/scss/_vars.scss' },
                output: '$primaryColor: #e91e63;',
              },
            },
            {
              id: 'tool-turn-step-finish',
              sessionID: 'ses-tools',
              messageID: 'msg-tool-turn',
              type: 'step-finish',
              reason: 'tool',
            },
          ],
        },
        {
          id: 'msg-final-turn',
          role: 'assistant',
          content: '<RELEVANT_FILES_RESULT>done</RELEVANT_FILES_RESULT>',
          info: {
            id: 'msg-final-turn',
            sessionID: 'ses-tools',
            role: 'assistant',
            variant: 'xhigh',
          },
          parts: [
            {
              id: 'final-text',
              sessionID: 'ses-tools',
              messageID: 'msg-final-turn',
              type: 'text',
              text: '<RELEVANT_FILES_RESULT>done</RELEVANT_FILES_RESULT>',
            },
          ],
        },
      ],
      state,
    )

    const aiEntries = getAiPersistedEntries()
    expect(aiEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-tools:msg-tool-turn:text',
        kind: 'assistant',
        content: '[ASSISTANT] I will inspect the theme variables before answering.',
      }),
      expect.objectContaining({
        entryId: 'ses-tools:tool-turn-reasoning',
        kind: 'reasoning',
        content: 'I need to inspect theme files before answering.',
      }),
      expect.objectContaining({
        entryId: 'ses-tools:tool-turn-call',
        kind: 'tool',
        content: expect.stringContaining('[TOOL] read completed: Read theme variables'),
      }),
      expect.objectContaining({
        entryId: 'ses-tools:msg-final-turn:text',
        kind: 'text',
        content: '<RELEVANT_FILES_RESULT>done</RELEVANT_FILES_RESULT>',
        variant: 'xhigh',
      }),
    ]))
    expect(aiEntries.find((entry) => entry.entryId === 'ses-tools:tool-turn-call')?.content)
      .toContain('ui/src/scss/_vars.scss')
    expect(aiEntries.some((entry) => entry.entryId === 'ses-tools:previous-tool-call')).toBe(false)
    expect(aiEntries.some((entry) => entry.entryId === 'ses-tools:msg-previous-assistant:text')).toBe(false)
  })

  it('does not duplicate AI part rows already finalized from the live stream', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'CODING', 'openai/gpt-5.4', 'ses-live', {
      type: 'tool',
      sessionId: 'ses-live',
      messageId: 'msg-live',
      partId: 'part-tool',
      tool: 'bash',
      callId: 'call-live',
      status: 'completed',
      title: 'Run tests',
      input: { command: 'npm test' },
      output: 'pass',
      complete: true,
    }, state, 'bead-1')

    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'CODING',
      'openai/gpt-5.4',
      'ses-live',
      'coding_main',
      '<BEAD_STATUS>{"status":"done"}</BEAD_STATUS>',
      [
        {
          id: 'msg-live',
          role: 'assistant',
          content: '<BEAD_STATUS>{"status":"done"}</BEAD_STATUS>',
          parts: [
            {
              id: 'part-tool',
              sessionID: 'ses-live',
              messageID: 'msg-live',
              type: 'tool',
              callID: 'call-live',
              tool: 'bash',
              state: {
                status: 'completed',
                title: 'Run tests',
                input: { command: 'npm test' },
                output: 'pass',
              },
            },
          ],
        },
      ],
      state,
      'bead-1',
    )

    const aiToolEntries = getAiPersistedEntries().filter((entry) => entry.entryId === 'ses-live:part-tool')
    expect(aiToolEntries).toHaveLength(1)
  })

  it('retains beadId on finalized streamed text rows', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'CODING', 'openai/gpt-5.4', 'ses-bead', {
      type: 'text',
      sessionId: 'ses-bead',
      messageId: 'msg-bead',
      partId: 'part-bead',
      text: '<BEAD_STATUS>{"bead_id":"bead-1","status":"done","checks":{"tests":"pass","lint":"pass","typecheck":"pass","qualitative":"pass"}}</BEAD_STATUS>',
      streaming: true,
      complete: true,
    }, state, 'bead-1', 2)
    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'CODING', 'openai/gpt-5.4', 'ses-bead', {
      type: 'done',
      sessionId: 'ses-bead',
    }, state, 'bead-1', 2)

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-bead:msg-bead:text',
        beadId: 'bead-1',
        beadIteration: 2,
        kind: 'text',
        op: 'finalize',
      }),
    ]))
  })

  it('retains beadId on fallback session-history rows', () => {
    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'CODING',
      'openai/gpt-5.4',
      'ses-fallback',
      'coding_main',
      '<BEAD_STATUS>{"bead_id":"bead-1","status":"done","checks":{"tests":"pass","lint":"pass","typecheck":"pass","qualitative":"pass"}}</BEAD_STATUS>',
      [
        {
          id: 'msg-fallback',
          role: 'assistant',
          content: '<BEAD_STATUS>{"bead_id":"bead-1","status":"done","checks":{"tests":"pass","lint":"pass","typecheck":"pass","qualitative":"pass"}}</BEAD_STATUS>',
        },
      ],
      createOpenCodeStreamState(),
      'bead-1',
      3,
    )

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-fallback:msg-fallback:text',
        beadId: 'bead-1',
        beadIteration: 3,
        kind: 'text',
        op: 'finalize',
      }),
    ]))
  })

  it('persists step-start rows without marking them as streaming', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'COUNCIL_DELIBERATING', 'openai/gpt-5-mini', 'ses-step', {
      type: 'step',
      sessionId: 'ses-step',
      partId: 'part-step-1',
      step: 'start',
      complete: false,
    }, state)

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-step:part-step-1',
        kind: 'step',
        op: 'append',
        streaming: false,
        content: 'Step started.',
      }),
    ]))
  })

  it('persists model attribution on session retry error rows', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'DRAFTING_PRD', 'opencode/minimax-m2.5-free', 'ses-retry', {
      type: 'session_status',
      sessionId: 'ses-retry',
      status: 'retry',
      attempt: 1,
      message: '<none>',
    }, state)

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-retry:retry:1',
        content: 'Session retry #1: <none>',
        kind: 'error',
        source: 'model:opencode/minimax-m2.5-free',
        modelId: 'opencode/minimax-m2.5-free',
        sessionId: 'ses-retry',
      }),
    ]))
  })

  it('persists structured provider details on session error rows without storing raw request bodies', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'DRAFTING_PRD', 'kilo/nvidia/nemotron-3-super-120b-a12b:free', 'ses-error', {
      type: 'session_error',
      sessionId: 'ses-error',
      error: 'Provider returned error',
      details: {
        error: {
          name: 'AI_APICallError',
          statusCode: 402,
          url: 'https://api.kilo.ai/api/gateway/chat/completions',
          requestBodyValues: {
            model: 'anthropic/claude-haiku-4.5',
            messages: [{ role: 'system', content: 'very large prompt body' }],
          },
          responseBody: JSON.stringify({
            error: {
              title: 'Low Credit Warning!',
              message: 'Add credits to continue, or switch to a free model',
            },
          }),
          data: {
            error: {
              type: 'ModelError',
              message: 'Add credits to continue, or switch to a free model',
            },
          },
        },
      },
    }, state)

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-error:error',
        content: 'Low Credit Warning!: Add credits to continue, or switch to a free model (HTTP 402, requestModel=anthropic/claude-haiku-4.5)',
        kind: 'error',
        source: 'model:kilo/nvidia/nemotron-3-super-120b-a12b:free',
        modelId: 'kilo/nvidia/nemotron-3-super-120b-a12b:free',
        sessionId: 'ses-error',
        data: expect.objectContaining({
          errorDetails: expect.objectContaining({
            name: 'AI_APICallError',
            statusCode: 402,
            requestModel: 'anthropic/claude-haiku-4.5',
            responseErrorType: 'ModelError',
            responseErrorTitle: 'Low Credit Warning!',
            responseErrorMessage: 'Add credits to continue, or switch to a free model',
          }),
        }),
      }),
    ]))

    const errorEntry = getPersistedEntries().find((entry) => entry.entryId === 'ses-error:error')
    expect(errorEntry?.data?.errorDetails).not.toHaveProperty('requestBodyValues')
  })

  it('does not label the last progress narration as final output when the session fails', () => {
    const state = createOpenCodeStreamState()
    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'CODING', 'openai/gpt-5.4', 'ses-failed-progress', {
      type: 'text',
      sessionId: 'ses-failed-progress',
      messageId: 'msg-progress',
      partId: 'part-progress',
      text: 'Tests passed. Starting the build.',
      streaming: false,
      complete: true,
    }, state)
    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'CODING', 'openai/gpt-5.4', 'ses-failed-progress', {
      type: 'session_error',
      sessionId: 'ses-failed-progress',
      error: 'Provider disconnected',
    }, state)

    expect(getNormalPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-failed-progress:msg-progress:text',
        kind: 'assistant',
        content: '[ASSISTANT] Tests passed. Starting the build.',
      }),
      expect.objectContaining({
        entryId: 'ses-failed-progress:error',
        kind: 'error',
      }),
    ]))
  })

  it('persists generated OpenCode APIError details from readiness probe session errors', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'PRE_FLIGHT_CHECK', 'openai/gpt-5.3-codex', 'ses-probe', {
      type: 'session_error',
      sessionId: 'ses-probe',
      error: 'Provider request failed',
      details: {
        name: 'APIError',
        data: {
          message: 'Your authentication token has been invalidated. Please try signing in again.',
          statusCode: 401,
          isRetryable: false,
          responseBody: JSON.stringify({
            error: {
              type: 'invalid_request_error',
              code: 'token_invalidated',
              message: 'Your authentication token has been invalidated. Please try signing in again.',
            },
          }),
        },
      },
    }, state)

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'error',
        entryId: 'ses-probe:error',
        content: 'invalid_request_error: Your authentication token has been invalidated. Please try signing in again. (HTTP 401)',
        audience: 'ai',
        kind: 'error',
        source: 'model:openai/gpt-5.3-codex',
        modelId: 'openai/gpt-5.3-codex',
        sessionId: 'ses-probe',
        data: expect.objectContaining({
          errorDetails: expect.objectContaining({
            name: 'APIError',
            statusCode: 401,
            responseErrorType: 'invalid_request_error',
            responseErrorMessage: 'Your authentication token has been invalidated. Please try signing in again.',
          }),
        }),
      }),
    ]))
  })

  it('emits one canonical text row per assistant response when a session is reused', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'COUNCIL_DELIBERATING', 'openai/gpt-5-mini', 'ses-4', {
      type: 'text',
      sessionId: 'ses-4',
      messageId: 'msg-4a',
      partId: 'part-4a',
      text: 'first response',
      streaming: true,
      complete: true,
    }, state)
    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'COUNCIL_DELIBERATING', 'openai/gpt-5-mini', 'ses-4', {
      type: 'done',
      sessionId: 'ses-4',
    }, state)
    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'COUNCIL_DELIBERATING',
      'openai/gpt-5-mini',
      'ses-4',
      'draft',
      'first response',
      [
        {
          id: 'msg-4a',
          role: 'assistant',
          content: 'first response',
        },
      ],
      state,
    )

    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'COUNCIL_DELIBERATING', 'openai/gpt-5-mini', 'ses-4', {
      type: 'text',
      sessionId: 'ses-4',
      messageId: 'msg-4b',
      partId: 'part-4b',
      text: 'second response',
      streaming: true,
      complete: true,
    }, state)
    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'COUNCIL_DELIBERATING', 'openai/gpt-5-mini', 'ses-4', {
      type: 'done',
      sessionId: 'ses-4',
    }, state)
    emitOpenCodeSessionLogs(
      '1:T-42',
      'T-42',
      'COUNCIL_DELIBERATING',
      'openai/gpt-5-mini',
      'ses-4',
      'draft',
      'second response',
      [
        {
          id: 'msg-4a',
          role: 'assistant',
          content: 'first response',
        },
        {
          id: 'user-4',
          role: 'user',
          content: 'Please continue.',
        },
        {
          id: 'msg-4b',
          role: 'assistant',
          content: 'second response',
        },
      ],
      state,
    )

    const textEntries = getPersistedTextEntries()
    expect(textEntries).toHaveLength(2)
    expect(textEntries.map((entry) => entry.entryId)).toEqual([
      'ses-4:msg-4a:text',
      'ses-4:msg-4b:text',
    ])
    expect(textEntries.map((entry) => entry.content)).toEqual([
      'first response',
      'second response',
    ])
    expect(getPersistedEntries().some((entry) => String(entry.entryId).includes('transcript-summary'))).toBe(false)
  })

  it('persists OpenCode tool input, output, and error details as model-attributed AI rows', () => {
    emitOpenCodeStreamEvent('1:T-42', 'T-42', 'CODING', 'openai/gpt-5.4', 'ses-tool', {
      type: 'tool',
      sessionId: 'ses-tool',
      messageId: 'msg-tool',
      partId: 'part-tool',
      tool: 'bash',
      callId: 'call-1',
      status: 'error',
      title: 'Run tests',
      input: {
        command: 'npm test -- --runInBand',
        cwd: '/tmp/worktree',
      },
      output: 'stdout line',
      error: 'stderr line',
      durationMs: 1250,
      compactedAt: Date.UTC(2026, 6, 23, 10, 0, 0),
      attachments: [
        { filename: 'results.json', mime: 'application/json' },
        { mime: 'text/plain' },
      ],
      complete: true,
    }, createOpenCodeStreamState(), 'bead-1')

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-tool:part-tool',
        source: 'model:openai/gpt-5.4',
        modelId: 'openai/gpt-5.4',
        beadId: 'bead-1',
        kind: 'tool',
        content: expect.stringContaining('[TOOL] bash error (1.25s): Run tests'),
      }),
    ]))

    const toolEntry = getPersistedEntries().find((entry) => entry.entryId === 'ses-tool:part-tool')
    expect(toolEntry?.content).toContain('Input:')
    expect(toolEntry?.content).toContain('"command": "npm test -- --runInBand"')
    expect(toolEntry?.content).toContain('Output:\nstdout line')
    expect(toolEntry?.content).toContain('Error:\nstderr line')
    expect(toolEntry?.content).toContain('Attachments: 2')
    expect(toolEntry?.content).toContain('- results.json (application/json)')
    expect(toolEntry?.content).toContain('Compacted: 2026-07-23T10:00:00.000Z')
  })

  it('removes live text parts and clears orphaned or emptied messages', () => {
    const state = createOpenCodeStreamState()
    const base = [TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-remove'] as const

    emitOpenCodeStreamEvent(...base, {
      type: 'text', sessionId: 'ses-remove', messageId: 'msg-keep', partId: 'part-a',
      text: 'discarded', streaming: true, complete: false,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'text', sessionId: 'ses-remove', messageId: 'msg-keep', partId: 'part-b',
      text: 'kept', streaming: true, complete: false,
    }, state)
    emitOpenCodeStreamEvent(...base, { type: 'part_removed', sessionId: 'ses-remove' }, state)
    state.textPartToMessageIds.set('orphan-part', 'missing-message')
    emitOpenCodeStreamEvent(...base, {
      type: 'part_removed', sessionId: 'ses-remove', partId: 'orphan-part',
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'text', sessionId: 'ses-remove', messageId: 'msg-drop', partId: 'part-drop',
      text: 'removed entirely', streaming: true, complete: false,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'part_removed', sessionId: 'ses-remove', partId: 'part-a',
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'part_removed', sessionId: 'ses-remove', partId: 'part-drop',
    }, state)
    emitOpenCodeStreamEvent(...base, { type: 'done', sessionId: 'ses-remove' }, state)

    expect(state.liveTextMessages.size).toBe(0)
    expect(state.textPartToMessageIds.size).toBe(0)
    expect(getPersistedTextEntries()).toContainEqual(expect.objectContaining({
      entryId: 'ses-remove:msg-keep:text',
      content: 'kept',
      op: 'finalize',
    }))
    expect(getPersistedTextEntries()).not.toContainEqual(expect.objectContaining({
      entryId: 'ses-remove:msg-drop:text',
    }))
  })

  it('finalizes reasoning, steps, and pending text when the session becomes idle', () => {
    const state = createOpenCodeStreamState()
    const base = [TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-idle'] as const

    emitOpenCodeStreamEvent(...base, {
      type: 'reasoning', sessionId: 'ses-idle', partId: 'reason-1',
      text: 'considering options', streaming: true, complete: false,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'reasoning', sessionId: 'ses-idle', partId: 'reason-1',
      text: 'considering options carefully', streaming: false, complete: true,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'step', sessionId: 'ses-idle', partId: 'step-1',
      step: 'start', complete: false,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'step', sessionId: 'ses-idle', partId: 'step-1',
      step: 'finish', reason: 'stop', complete: true,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'text', sessionId: 'ses-idle', messageId: 'msg-pending', partId: 'text-pending',
      text: 'final answer', streaming: true, complete: false,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'session_status', sessionId: 'ses-idle', status: 'idle',
    }, state)

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({ entryId: 'ses-idle:reason-1', content: 'considering options carefully', op: 'finalize' }),
      expect.objectContaining({ entryId: 'ses-idle:step-1', content: 'Step finished: stop', op: 'finalize' }),
      expect.objectContaining({ entryId: 'ses-idle:msg-pending:text', content: 'final answer', op: 'finalize' }),
      expect.objectContaining({ entryId: 'ses-idle:status', content: 'Session status: idle.', op: 'finalize' }),
    ]))
    expect(state.liveKinds.size).toBe(0)
    expect(state.liveTextMessages.size).toBe(0)
  })

  it('logs provider retries and attaches normalized recovery actions to the status event', () => {
    const state = createOpenCodeStreamState()

    emitOpenCodeStreamEvent(TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-retry', {
      type: 'session_status',
      sessionId: 'ses-retry',
      status: 'retry',
      attempt: 87,
      message: '  retrying\n after a provider error  ',
      action: {
        provider: '  OpenAI  ',
        reason: '  rate limited ',
        title: ' Try again ',
        message: 'Wait briefly',
        label: 'Open support',
        link: 'https://support.example.test/retry?token=secret',
      },
    }, state)

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'ses-retry:provider-action:87',
        type: 'error',
        content: expect.stringContaining('Provider recovery required (retry #87) for OpenAI.'),
        data: expect.objectContaining({
          recoveryAction: expect.objectContaining({
            provider: 'OpenAI',
            reason: 'rate limited',
            link: 'https://support.example.test/retry?token=secret',
          }),
        }),
      }),
    ]))
  })

  it('routes asked, replied, and rejected question events through the question window and SSE payload', () => {
    const state = createOpenCodeStreamState()
    const ticketLookup = vi.spyOn(ticketsModule, 'getTicketByRef').mockReturnValue({
      title: 'Question ticket',
      status: 'CODING',
    } as ReturnType<typeof ticketsModule.getTicketByRef> & {})
    const phaseAttemptLookup = vi.spyOn(phaseAttemptsModule, 'resolvePhaseAttempt').mockReturnValue(3)

    try {
      const base = [TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-question'] as const
      emitOpenCodeStreamEvent(...base, {
        type: 'question',
        sessionId: 'ses-question',
        action: 'asked',
        requestId: 'req-1',
        questions: [{ question: 'Which database?', header: 'Storage', options: [{ label: 'SQLite', description: 'Local file' }] }],
        tool: { callID: 'call-1', messageID: 'msg-1' },
      }, state)
      emitOpenCodeStreamEvent(...base, {
        type: 'question', sessionId: 'ses-question', action: 'replied', requestId: 'req-1', answers: [['SQLite']],
      }, state)
      emitOpenCodeStreamEvent(...base, {
        type: 'question', sessionId: 'ses-question', action: 'rejected', requestId: 'req-2',
      }, state)

      expect(questionWindowsModule.attachRequest).toHaveBeenCalledWith(expect.objectContaining({
        ticketId: TEST.ticketId, sessionId: 'ses-question', requestId: 'req-1',
        memberId: TEST.model, phase: 'CODING', phaseAttempt: 3, windowMs: 120_000,
      }))
      expect(aiQuestionSettingsModule.resolveAiQuestionSettings).toHaveBeenCalledWith(TEST.ticketId)
      expect(phaseAttemptsModule.resolvePhaseAttempt).toHaveBeenCalledWith(TEST.ticketId, 'CODING')
      expect(questionWindowsModule.markRequestReplied).toHaveBeenCalledWith(TEST.ticketId, 'ses-question', 'req-1')
      expect(questionWindowsModule.markRequestRejectedExternally).toHaveBeenCalledWith(TEST.ticketId, 'ses-question', 'req-2')
      expect(mockBroadcast.mock.calls.filter(([, event]) => event === 'needs_input').map(([, , payload]) => payload)).toEqual([
        expect.objectContaining({
          type: 'opencode_question', action: 'asked', ticketTitle: 'Question ticket', status: 'CODING',
          questionCount: 1, requestId: 'req-1', questions: expect.any(Array),
        }),
        expect.objectContaining({ type: 'opencode_question_resolved', action: 'replied', answers: [['SQLite']] }),
        expect.objectContaining({ type: 'opencode_question_resolved', action: 'rejected', questions: [], questionCount: 0 }),
      ])
      expect(getAiPersistedEntries()).toEqual(expect.arrayContaining([
        expect.objectContaining({ content: '[QUESTION] AI asked 1 question: Which database?' }),
        expect.objectContaining({ content: '[QUESTION] AI question answered.' }),
        expect.objectContaining({ content: '[QUESTION] AI question rejected.' }),
      ]))
    } finally {
      ticketLookup.mockRestore()
      phaseAttemptLookup.mockRestore()
    }
  })

  it('records todo transitions, part summaries, edited files, debug errors, and permission details', () => {
    const state = createOpenCodeStreamState()
    const base = [TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-events'] as const

    emitOpenCodeStreamEvent(...base, {
      type: 'todo', sessionId: 'ses-events', todos: [{ content: 'Add coverage', status: 'pending', priority: 'medium' }],
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'todo', sessionId: 'ses-events', todos: [{ content: 'Add coverage', status: 'completed', priority: 'medium' }],
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'part_summary', sessionId: 'ses-events', partType: 'file', partId: 'file-info',
      summary: 'Read package metadata', severity: 'info', complete: true,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'part_summary', sessionId: 'ses-events', partType: 'patch', partId: 'patch-error',
      summary: 'Patch failed', severity: 'error', details: { path: 'src/app.ts' }, complete: true,
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'file_edited', sessionId: 'ses-events', file: 'src/app.ts',
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'debug_event', sessionId: 'ses-events', eventName: 'provider.failed', summary: 'Provider failed', severity: 'debug',
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'debug_event', sessionId: 'ses-events', eventName: 'provider.error', summary: 'Request rejected', severity: 'error',
    }, state)
    emitOpenCodeStreamEvent(...base, {
      type: 'permission', sessionId: 'ses-events', action: 'asked', permissionId: 'perm-1',
      permission: 'read', title: 'Read source', patterns: ['src/**'],
    }, state)

    expect(getPersistedEntries()).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: '[TASK] 1 completed: completed: Add coverage' }),
      expect.objectContaining({ entryId: 'ses-events:file-info', content: 'Read package metadata', type: 'info', kind: 'session' }),
      expect.objectContaining({ entryId: 'ses-events:patch-error', content: 'Patch failed', type: 'error', kind: 'error', data: { details: { path: 'src/app.ts' } } }),
      expect.objectContaining({ entryId: 'ses-events:file-edited:src/app.ts', content: '[TOOL] File edited: src/app.ts' }),
      expect.objectContaining({ entryId: 'ses-events:opencode:provider.error:error', content: '[ERROR] Request rejected', source: 'error', audience: 'debug' }),
    ]))
    const debugEntries = getPersistedEntries().filter((entry) => entry.type === 'debug')
    expect(debugEntries.some((entry) => String(entry.content).includes('opencode.provider.failed'))).toBe(true)
    expect(debugEntries.some((entry) => String(entry.content).includes('opencode.permission') && String(entry.content).includes('perm-1'))).toBe(true)
  })

  it('backfills tool attachments while ignoring malformed or empty metadata', () => {
    const messages: Message[] = [{
      id: 'msg-attachment',
      role: 'assistant',
      content: 'Finished reading attachments.',
      parts: [{
        id: 'tool-attachment',
        sessionID: 'ses-attachment',
        messageID: 'msg-attachment',
        type: 'tool',
        callID: 'call-attachment',
        tool: 'read',
        state: {
          status: 'completed',
          attachments: [
            null as unknown as Record<string, unknown>,
            { name: 'report.csv', mediaType: 'text/csv' },
            { filename: 'trace.log', mime: 'text/plain' },
            { filename: '', mime: '' },
          ],
        },
      }],
    }]

    emitOpenCodeSessionLogs(
      TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-attachment', 'coding_main',
      'Finished reading attachments.', messages, createOpenCodeStreamState(),
    )

    const toolEntry = getAiPersistedEntries().find((entry) => entry.entryId === 'ses-attachment:tool-attachment')
    expect(toolEntry?.content).toContain('Attachments: 2')
    expect(toolEntry?.content).toContain('- report.csv (text/csv)')
    expect(toolEntry?.content).toContain('- trace.log (text/plain)')
  })

  it('uses a response fallback when an errored assistant message has no text parts', () => {
    const state = createOpenCodeStreamState()
    const messages: Message[] = [{
      id: 'msg-error',
      role: 'assistant',
      content: '',
      info: {
        id: 'msg-error',
        sessionID: 'ses-error-fallback',
        role: 'assistant',
        error: {
          name: 'APIError',
          message: 'Model generation failed',
          statusCode: 503,
          isRetryable: true,
        },
      },
    }]

    emitOpenCodeSessionLogs(
      TEST.ticketId, TEST.externalId, 'CODING', TEST.model, 'ses-error-fallback', 'coding_main',
      'Last available response.', messages, state,
    )

    expect(getPersistedTextEntries()).toContainEqual(expect.objectContaining({
      entryId: 'ses-error-fallback:msg-error:text',
      content: 'Last available response.',
      op: 'append',
    }))
    expect(getAiPersistedEntries()).toContainEqual(expect.objectContaining({
      entryId: 'ses-error-fallback:msg-error:assistant-error',
      type: 'error',
      content: expect.stringContaining('Model generation failed'),
      data: expect.objectContaining({
        errorDetails: expect.objectContaining({ statusCode: 503, isRetryable: true }),
      }),
    }))
    expect(state.finalizedTextEntryIds.has('ses-error-fallback:msg-error:text')).toBe(true)
  })
})
