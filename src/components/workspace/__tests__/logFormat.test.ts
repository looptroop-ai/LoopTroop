import { describe, expect, it, vi } from 'vitest'
import type { LogEntry } from '@/context/LogContext'
import { countLogTextLines } from '../logCountUtils'
import { filterBeadLogEntries, filterEntries, formatLocaleDateTime, formatLogLine, formatTimestampString } from '../logFormat'
import { isDebugLogEntry, normalizeLogRecord } from '@/context/logUtils'

function makeLog(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    id: 'provider-error',
    entryId: 'provider-error',
    line: 'Your authentication token has been invalidated. Please try signing in again. (HTTP 401, requestModel=gpt-5.3-codex)',
    source: 'model:openai/gpt-5.3-codex',
    status: 'PRE_FLIGHT_CHECK',
    timestamp: '2026-04-29T15:25:08.000Z',
    audience: 'ai',
    kind: 'error',
    modelId: 'openai/gpt-5.3-codex',
    sessionId: 'ses-probe',
    streaming: false,
    op: 'append',
    ...overrides,
  }
}

describe('logFormat filtering', () => {
  it('keeps quoted debug tags in normalized model output and excludes explicit debug attribution', () => {
    const model = normalizeLogRecord({ type: 'model_output', source: 'system', audience: 'all', content: '[DEBUG] quoted model prose' }, 'CODING')
    const trace = normalizeLogRecord({ type: 'debug', source: 'model:test/model', audience: 'all', content: 'private trace' }, 'CODING')
    expect(isDebugLogEntry(model)).toBe(false)
    expect(isDebugLogEntry(trace)).toBe(true)
    expect(filterEntries([model, trace], 'AI')).toEqual([model])
    expect(filterEntries([trace], 'test/model')).toEqual([])
    expect(filterBeadLogEntries([model, trace])).toEqual([model])
  })

  it('shows provider API errors in ALL and ERROR tabs', () => {
    const providerError = makeLog()

    expect(filterEntries([providerError], 'ALL')).toContain(providerError)
    expect(filterEntries([providerError], 'ERROR')).toContain(providerError)
  })

  it('does not classify raw AI text as SYS, ERROR, or CMD when it mentions log tags', () => {
    const rawModelOutput = makeLog({
      id: 'raw-model-output',
      entryId: 'raw-model-output',
      line: [
        '[MODEL] Review result:',
        '[ERROR] is an example string in the model response.',
        '[SYS] is also only response text.',
        '[CMD] $ npm test is recommended later.',
      ].join('\n'),
      kind: 'text',
    })

    expect(filterEntries([rawModelOutput], 'ERROR')).not.toContain(rawModelOutput)
    expect(filterEntries([rawModelOutput], 'SYS')).not.toContain(rawModelOutput)
    expect(filterEntries([rawModelOutput], 'CMD')).not.toContain(rawModelOutput)
    expect(filterEntries([rawModelOutput], 'ALL')).toContain(rawModelOutput)
  })

  it('does not classify leading ERROR text from a normal model response as an error row', () => {
    const rawModelOutput = makeLog({
      id: 'raw-leading-error-output',
      entryId: 'raw-leading-error-output',
      line: '[ERROR] This is quoted model output, not a runtime failure.',
      kind: 'text',
    })

    expect(filterEntries([rawModelOutput], 'ERROR')).not.toContain(rawModelOutput)
    expect(filterEntries([rawModelOutput], 'ALL')).toContain(rawModelOutput)
  })

  it('keeps AI error rows visible in ERROR', () => {
    const aiError = makeLog({
      id: 'ai-error',
      entryId: 'ai-error',
      line: '[ERROR] Session retry failed.',
      kind: 'error',
    })

    expect(filterEntries([aiError], 'ERROR')).toContain(aiError)
  })

  it('keeps model-attributed system milestones in SYS and the matching model tab', () => {
    const systemMilestone = makeLog({
      id: 'coverage-system',
      entryId: 'coverage-system',
      line: '[SYS] Coverage verification passed for PRD Candidate v2.',
      source: 'system',
      audience: 'all',
      kind: 'milestone',
      modelId: 'openai/gpt-5.4',
      sessionId: undefined,
    })

    expect(filterEntries([systemMilestone], 'SYS')).toContain(systemMilestone)
    expect(filterEntries([systemMilestone], 'openai/gpt-5.4')).toContain(systemMilestone)
  })

  it('keeps legacy-shaped AI detail rows out of SYS when model identity remains', () => {
    const legacyAiDetail = makeLog({
      id: 'legacy-ai-detail',
      entryId: 'legacy-ai-detail',
      line: '[SYS] This was model output cached with old system defaults.',
      source: 'system',
      audience: 'all',
      kind: 'text',
      modelId: 'openai/gpt-5.4',
      sessionId: 'session-1',
    })

    expect(filterEntries([legacyAiDetail], 'SYS')).not.toContain(legacyAiDetail)
    expect(filterEntries([legacyAiDetail], 'openai/gpt-5.4')).toContain(legacyAiDetail)
  })
})

describe('logFormat AI headers', () => {
  const modelId = 'nvidia/nvidia/nemotron-3-nano-30b-a3b'

  it.each([
    ['[MODEL] Result', 'text', `[OUTPUT-${modelId}] Result`],
    ['[ASSISTANT] Checking lint next.', 'assistant', `[ASSISTANT-${modelId}] Checking lint next.`],
    ['Reasoning', 'reasoning', `[THINKING-${modelId}] Reasoning`],
    ['[TOOL] bash completed', 'tool', `[TOOL-${modelId}] bash completed`],
  ] as const)('uses the full model ID for %s', (line, kind, expected) => {
    const entry = makeLog({
      line,
      kind,
      source: `model:${modelId}`,
      modelId,
    })

    expect(formatLogLine(entry, true).visibleText).toBe(expected)
  })

  it('moves the full prompt model ID into the standardized header without duplication', () => {
    const entry = makeLog({
      line: '[PROMPT] kilo/openrouter/free prompt #1\nWrite the implementation.',
      kind: 'prompt',
      source: 'model:kilo/openrouter/free',
      modelId: 'kilo/openrouter/free',
    })

    expect(formatLogLine(entry, true).visibleText).toBe(
      '[PROMPT-kilo/openrouter/free] Prompt #1\nWrite the implementation.',
    )
    expect(formatLogLine(entry, true).copyText).toBe(
      '[PROMPT-kilo/openrouter/free] Prompt #1\nWrite the implementation.',
    )
  })

  it('keeps model-specific tabs compact while using the clearer OUTPUT name', () => {
    const entry = makeLog({ line: '[MODEL] Result', kind: 'text' })

    expect(formatLogLine(entry, false).visibleText).toBe('[OUTPUT] Result')
  })
})

describe('formatLocaleDateTime', () => {
  const logRowFormat = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false } as const
  const beadFormat = { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' } as const
  // 2026 clock changes in New York, Bucharest and Lord Howe (a 30-minute shift), every 5 minutes for 2 hours either side.
  const clockChanges = ['2026-03-08T07:00Z', '2026-11-01T06:00Z', '2026-03-29T01:00Z', '2026-10-25T01:00Z', '2026-04-04T15:00Z', '2026-10-03T15:30Z']
  const dates = [
    ...clockChanges.flatMap(iso => Array.from({ length: 49 }, (_, step) => new Date(Date.parse(iso) + (step - 24) * 5 * 60_000))),
    ...Array.from({ length: 365 }, (_, day) => new Date(Date.UTC(2026, 0, 1 + day, day % 24, 7, 9, 123))),
  ]

  it.each(['local', 'America/New_York', 'Europe/Bucharest', 'Australia/Lord_Howe', 'Asia/Kathmandu'])('matches toLocaleString in the %s time zone', zone => {
    for (const format of [logRowFormat, beadFormat]) {
      const options: Intl.DateTimeFormatOptions = zone === 'local' ? format : { ...format, timeZone: zone }
      expect(dates.map(date => formatLocaleDateTime(date, options))).toEqual(dates.map(date => date.toLocaleString(undefined, options)))
    }
  })

  it('leaves log row timestamps unchanged', () => {
    expect(dates.map(date => formatTimestampString(date.toISOString()))).toEqual(dates.map(date =>
      `${date.toLocaleString(undefined, logRowFormat)}.${date.getMilliseconds().toString().padStart(3, '0')}`))
    expect(formatTimestampString('not a date')).toBe('--:--:--.---')
  })

  it('reuses a formatter only within the task that built it', async () => {
    const construct = vi.spyOn(Intl, 'DateTimeFormat')
    try {
      const options: Intl.DateTimeFormatOptions = { hour: 'numeric' }
      formatLocaleDateTime(dates[0]!, options)
      formatLocaleDateTime(dates[1]!, options)
      expect(construct).toHaveBeenCalledTimes(1)
      await Promise.resolve()
      expect(formatLocaleDateTime(dates[0]!, options)).toBe(dates[0]!.toLocaleString(undefined, options))
      expect(construct).toHaveBeenCalledTimes(2)
    } finally {
      construct.mockRestore()
    }
  })
})

describe('countLogTextLines', () => {
  it('returns the same counts when it reads them back from its cache', () => {
    const entries = [makeLog({ line: 'one' }), makeLog({ line: 'a\nb\r\nc\rd' }), makeLog({ line: '' }), makeLog({ line: 'tail\n' })]

    expect(countLogTextLines(entries)).toBe(7)
    expect(countLogTextLines(entries)).toBe(7)
    expect(countLogTextLines([entries[1]!, entries[1]!])).toBe(8)
    expect(countLogTextLines([{ ...entries[1]!, line: 'replaced' }])).toBe(1)
  })
})
