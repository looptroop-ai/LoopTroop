import { createElement, useEffect } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compareLogEntriesByTimestamp, compareTimestamps, formatLogLine, getServerLogCacheKey, mergeEntriesBatch, mergeEntry, normalizeLogRecord, normalizeStoredEntry, serverLogCache, SERVER_LOG_REFRESH_EVENT } from '@/context/logUtils'
import { LogProvider } from '@/context/LogContext'
import { useLogActions, useLogs, useLogState } from '@/context/useLogContext'
import { createJsonResponse } from '@/test/renderHelpers'
import { TEST } from '@/test/factories'
import type { LogEntry } from '@/context/logUtils'

let latestLogApi: ReturnType<typeof useLogs> = null

function LogHarness() {
  const logApi = useLogs()
  const loadLogsForPhase = logApi?.loadLogsForPhase
  const logs = logApi?.getLogsForPhase('CODING') ?? []

  useEffect(() => {
    latestLogApi = logApi
  }, [logApi])

  useEffect(() => {
    loadLogsForPhase?.('CODING')
  }, [loadLogsForPhase])

  return createElement('div', { 'data-testid': 'log-count' }, logs.length)
}

function PassiveLogHarness() {
  const logApi = useLogs()
  useEffect(() => { latestLogApi = logApi }, [logApi])
  return null
}

function getCodingLogs() {
  return latestLogApi?.getLogsForPhase('CODING') ?? []
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('formatLogLine', () => {
  it('keeps reasoning content unprefixed so the UI can render THINKING tags', () => {
    expect(formatLogLine({
      type: 'model_output',
      kind: 'reasoning',
      content: '**Planning phased question strategy**',
      source: 'model:openai/gpt-5.1-codex',
      audience: 'ai',
    }).line).toBe('**Planning phased question strategy**')
  })

  it('continues to prefix non-reasoning model output with MODEL tags', () => {
    expect(formatLogLine({
      type: 'model_output',
      kind: 'text',
      content: 'phase: discovery',
      source: 'model:openai/gpt-5.1-codex',
      audience: 'ai',
    }).line).toBe('[MODEL] phase: discovery')
  })
})

describe('normalizeStoredEntry', () => {
  it('restores legacy cached AI detail rows that are missing source and audience', () => {
    const restored = normalizeStoredEntry({
      id: 'legacy-ai-row',
      entryId: 'legacy-ai-row',
      line: '[MODEL] cached model output',
      kind: 'text',
      modelId: 'openai/gpt-5.4',
      sessionId: 'session-1',
      streaming: false,
      op: 'append',
    }, 'CODING')

    expect(restored).toMatchObject({
      source: 'model:openai/gpt-5.4',
      audience: 'ai',
      kind: 'text',
      modelId: 'openai/gpt-5.4',
      sessionId: 'session-1',
    })
  })

  it('keeps model-attributed system milestones system-shaped', () => {
    const restored = normalizeStoredEntry({
      id: 'system-model-milestone',
      entryId: 'system-model-milestone',
      line: '[SYS] Coverage verification passed.',
      kind: 'milestone',
      modelId: 'openai/gpt-5.4',
      streaming: false,
      op: 'append',
    }, 'VERIFYING_PRD_COVERAGE')

    expect(restored).toMatchObject({
      source: 'system',
      audience: 'all',
      kind: 'milestone',
      modelId: 'openai/gpt-5.4',
    })
  })

  it('preserves structured prompt timeout metadata from server records and cache', () => {
    const deadlineAt = '2026-05-25T10:20:00.000Z'
    const normalized = normalizeLogRecord({
      type: 'info',
      phase: 'SCANNING_RELEVANT_FILES',
      entryId: 'prompt-timeout-metadata',
      content: '[PROMPT] openai/gpt-5.2 prompt #1',
      source: 'model:openai/gpt-5.2',
      audience: 'ai',
      kind: 'prompt',
      modelId: 'openai/gpt-5.2',
      sessionId: 'ses_timeout_metadata',
      beadId: 'bead-1',
      beadIteration: 3,
      timeoutMs: 1_200_000,
      deadlineAt,
      timeoutKind: 'ai_response',
      streaming: false,
    }, 'SCANNING_RELEVANT_FILES')
    const restored = normalizeStoredEntry(normalized, 'SCANNING_RELEVANT_FILES')

    expect(restored).toMatchObject({
      timeoutMs: 1_200_000,
      deadlineAt,
      timeoutKind: 'ai_response',
      beadId: 'bead-1',
      beadIteration: 3,
    })
  })

  it('preserves runtime model variants from live and restored log records', () => {
    const normalized = normalizeLogRecord({
      type: 'info',
      phase: 'CODING',
      source: 'model:openai/gpt-5.4',
      modelId: 'openai/gpt-5.4',
      data: { variant: 'high' },
      content: '[ASSISTANT] Working',
    }, 'CODING')

    expect(normalized.variant).toBe('high')
    expect(normalizeStoredEntry(normalized, 'CODING').variant).toBe('high')
  })
})

describe('mergeEntriesBatch', () => {
  it('overlays live canonical updates on restored rows without duplicating them', () => {
    const restored = normalizeLogRecord({
      phase: 'CODING', entryId: 'session:message:text', fingerprint: 'canonical-text',
      content: 'restored partial', op: 'upsert', streaming: true,
      timestamp: '2026-03-13T10:00:00.000Z',
    }, 'CODING')
    const live = normalizeLogRecord({
      phase: 'CODING', entryId: 'session:message:text:live', fingerprint: 'canonical-text',
      content: 'live final', op: 'finalize', streaming: false,
      timestamp: '2026-03-13T10:00:02.000Z',
    }, 'CODING')

    expect(mergeEntriesBatch([restored], [live])).toEqual([
      expect.objectContaining({
        entryId: 'session:message:text:live',
        line: expect.stringContaining('live final'),
        timestamp: '2026-03-13T10:00:00.000Z',
        streaming: false,
      }),
    ])
  })

  it('preserves server order for non-AI history when the live overlay is empty', () => {
    const serverRows = [
      normalizeLogRecord({ phase: 'CODING', entryId: 'server-first', content: 'first', timestamp: '2026-03-10T00:00:03.000Z' }, 'CODING'),
      normalizeLogRecord({ phase: 'CODING', entryId: 'server-second', content: 'second', timestamp: '2026-03-10T00:00:01.000Z' }, 'CODING'),
    ]

    expect(mergeEntriesBatch(serverRows, [], false).map(entry => entry.entryId)).toEqual([
      'server-first', 'server-second',
    ])
  })

  it('preserves non-AI server order while measuring a nonempty live overlay merge', () => {
    const serverRows = [
      normalizeLogRecord({ phase: 'CODING', entryId: 'server-first', content: 'first', timestamp: '2026-03-10T00:00:03.000Z' }, 'CODING'),
      normalizeLogRecord({ phase: 'CODING', entryId: 'server-second', content: 'second', timestamp: '2026-03-10T00:00:01.000Z' }, 'CODING'),
    ]
    const live = normalizeLogRecord({ phase: 'CODING', entryId: 'live', content: 'live', timestamp: '2026-03-10T00:00:02.000Z' }, 'CODING')
    const stats = { baseEntries: 0, incomingEntries: 0, accumulatedCopies: 0, renderedEntries: 0, comparatorCalls: 0 }

    const merged = mergeEntriesBatch(serverRows, [live], true, stats)
    expect(merged.map(entry => entry.entryId)).toEqual(['server-first', 'server-second', 'live'])
    expect(stats).toMatchObject({ baseEntries: 2, incomingEntries: 1, renderedEntries: 3, comparatorCalls: 0 })
  })

  it('places an older unmatched live row before the loaded non-AI page', () => {
    const historical = [
      normalizeLogRecord({ phase: 'CODING', entryId: 'historical-oldest', content: 'historical', timestamp: '2026-03-10T00:00:10.000Z' }, 'CODING'),
      normalizeLogRecord({ phase: 'CODING', entryId: 'historical-newest', content: 'newest', timestamp: '2026-03-10T00:00:11.000Z' }, 'CODING'),
    ]
    const live = normalizeLogRecord({ phase: 'CODING', entryId: 'live-before-page', content: 'live old', timestamp: '2026-03-10T00:00:09.000Z' }, 'CODING')

    expect(mergeEntriesBatch(historical, [live], false).map(entry => entry.entryId)).toEqual([
      'live-before-page', 'historical-oldest', 'historical-newest',
    ])
  })

  it('interleaves an older live AI row without a mirror key', () => {
    const historical = [
      normalizeLogRecord({ phase: 'CODING', entryId: 'server-first', content: 'first', timestamp: '2026-03-10T00:00:02.000Z', _logMirrorKey: 'mirror:first' }, 'CODING'),
      normalizeLogRecord({ phase: 'CODING', entryId: 'server-second', content: 'second', timestamp: '2026-03-10T00:00:03.000Z', _logMirrorKey: 'mirror:second' }, 'CODING'),
    ]
    const live = normalizeLogRecord({ phase: 'CODING', entryId: 'live-before-page', content: 'live', timestamp: '2026-03-10T00:00:01.000Z' }, 'CODING')

    expect(mergeEntriesBatch(historical, [live], true).map(entry => entry.entryId)).toEqual([
      'live-before-page', 'server-first', 'server-second',
    ])
    expect(compareLogEntriesByTimestamp(live, historical[0]!)).toBeLessThan(0)
  })
})

describe('compareTimestamps', () => {
  it('orders parsed timestamps and sends undated or unparsable ones last, on every repeat', () => {
    const early = '2026-03-13T10:00:01.000Z'
    const late = '2026-03-13T10:00:02.000Z'
    // Twice over: the second pass answers from the parse cache and must agree with the first.
    for (let pass = 0; pass < 2; pass += 1) {
      expect(compareTimestamps(early, late)).toBe(-1000)
      expect(compareTimestamps(late, early)).toBe(1000)
      expect(compareTimestamps(early, early)).toBe(0)
      expect(compareTimestamps(undefined, early)).toBe(1)
      expect(compareTimestamps('', early)).toBe(1)
      expect(compareTimestamps(early, 'not a date')).toBe(-1)
      expect(compareTimestamps('not a date', undefined)).toBe(0)
    }
  })
})

describe('LogProvider', () => {
  afterEach(() => {
    latestLogApi = null
    localStorage.clear()
    serverLogCache.clear()
    vi.restoreAllMocks()
  })

  it('keeps the actions stable while rows stream, so a load effect does not re-run per line', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))

    const loadEffectRuns = vi.fn()
    const actionIdentities = new Set<unknown>()
    const stateIdentities = new Set<unknown>()
    let addLog: ((phase: string, line: string) => void) | null = null

    function SplitHarness() {
      const actions = useLogActions()
      const state = useLogState()
      if (actions) actionIdentities.add(actions)
      if (state) stateIdentities.add(state)
      addLog = actions?.addLog ?? null

      const loadLogsForPhase = actions?.loadLogsForPhase
      useEffect(() => {
        loadEffectRuns()
        loadLogsForPhase?.('CODING')
      }, [loadLogsForPhase])

      return null
    }

    render(createElement(
      LogProvider,
      { ticketId: '1:T-split', currentStatus: 'CODING', children: createElement(SplitHarness) },
    ))
    await flushMicrotasks()
    expect(loadEffectRuns).toHaveBeenCalledTimes(1)

    for (const line of ['[SYS] one', '[SYS] two', '[SYS] three']) {
      act(() => addLog?.('CODING', line))
      await flushMicrotasks()
    }

    // Every arriving line used to rebuild the single provider value, so an effect that
    // listed the context re-ran and asked for the page the line had just arrived on.
    expect(loadEffectRuns).toHaveBeenCalledTimes(1)
    expect(actionIdentities.size).toBe(1)
    expect(stateIdentities.size).toBeGreaterThan(1)
  })

  it('fetches only explicitly requested phase scopes', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))

    render(createElement(
      LogProvider,
      {
        ticketId: '1:T-scope',
        currentStatus: 'CODING',
        children: createElement(LogHarness),
      },
    ))

    await flushMicrotasks()
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/tickets/1%3AT-scope/logs?scope=phase&view=overview&limit=20&phase=CODING')

    act(() => latestLogApi?.loadLogsForPhase?.('DRAFTING_PRD'))

    await flushMicrotasks()
    expect(globalThis.fetch).toHaveBeenLastCalledWith('/api/tickets/1%3AT-scope/logs?scope=phase&view=overview&limit=20&phase=DRAFTING_PRD')
    expect(vi.mocked(globalThis.fetch).mock.calls.every(([url]) => !String(url).includes('tail='))).toBe(true)
  })

  it.each([
    ['snapshot containing rows', [{
      type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
      content: 'Cached history.', entryId: 'cached-history', timestamp: '2026-01-01T00:00:01.000Z',
    }]],
    ['empty snapshot', []],
  ])('uses a cached %s as the first successful load', async (_label, cachedRows) => {
    const ticketId = '1:T-cache-first-load'
    const scope = { status: 'CODING' }
    const cacheKey = getServerLogCacheKey(ticketId, scope)
    serverLogCache.set(cacheKey, cachedRows)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))

    render(createElement(
      LogProvider,
      { ticketId, currentStatus: 'CODING', children: createElement(PassiveLogHarness) },
    ))

    await waitFor(() => expect(latestLogApi).not.toBeNull())
    act(() => latestLogApi?.loadLogsForPhase?.('CODING'))
    await waitFor(() => expect(latestLogApi?.isLoadedLogScope?.(scope)).toBe(true))
    expect(fetchSpy).not.toHaveBeenCalled()
    if (cachedRows.length > 0) {
      expect(getCodingLogs().map((entry) => entry.entryId)).toContain('cached-history')
    }

    act(() => latestLogApi?.loadLogsForPhase?.('CODING'))
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('clears local state and refreshes previously requested scopes', async () => {
    const ticketId = '1:T-clear-log-readiness'
    let resolveRefreshedLogs!: (response: Response) => void
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => createJsonResponse([{
        type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
        content: 'Existing history.', entryId: 'before-clear', timestamp: '2026-01-01T00:00:01.000Z',
      }]))
      .mockImplementationOnce(() => createJsonResponse({ error: 'unavailable' }, 503))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefreshedLogs = resolve }))
      .mockImplementationOnce(() => createJsonResponse([]))

    render(createElement(
      LogProvider,
      { ticketId, currentStatus: 'CODING', children: createElement(PassiveLogHarness) },
    ))

    const normalScope = { status: 'CODING' }
    const debugScope = { status: 'CODING', channel: 'debug' as const }
    await waitFor(() => expect(latestLogApi).not.toBeNull())
    act(() => latestLogApi?.loadLogsForPhase?.('CODING'))
    await waitFor(() => expect(latestLogApi?.isLoadedLogScope?.(normalScope)).toBe(true))
    expect(getCodingLogs().map((entry) => entry.entryId)).toContain('before-clear')

    act(() => latestLogApi?.loadLogsForPhase?.('CODING', { channel: 'debug' }))
    await waitFor(() => expect(latestLogApi?.isErrorLogScope?.(debugScope)).toBe(true))
    expect(getCodingLogs().map((entry) => entry.entryId)).toContain('before-clear')

    act(() => latestLogApi?.clearLogs())
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(4))
    expect(resolveRefreshedLogs).toBeTypeOf('function')
    expect(latestLogApi?.isLoadedLogScope?.(normalScope)).toBe(false)
    expect(latestLogApi?.isErrorLogScope?.(debugScope)).toBe(false)
    expect(getCodingLogs()).toHaveLength(0)

    await act(async () => resolveRefreshedLogs(await createJsonResponse([{
        type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
        content: 'History after clear.', entryId: 'after-clear', timestamp: '2026-01-01T00:00:02.000Z',
      }])))
    await waitFor(() => expect(getCodingLogs().map((entry) => entry.entryId)).toContain('after-clear'))
    expect(latestLogApi?.isLoadedLogScope?.(normalScope)).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(4)
  })

  it('marks an empty successful scope loaded only after its delayed rows commit', async () => {
    let resolveFetch!: (response: Response) => void
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => { resolveFetch = resolve }))

    function ScopeStateHarness() {
      const api = useLogs()
      useEffect(() => { latestLogApi = api }, [api])
      const scope = { status: 'CODING' }
      const loaded = api?.isLoadedLogScope?.(scope) ?? false
      const rows = api?.getLogsForPhase('CODING').length ?? 0
      return createElement('div', {
        'data-testid': 'scope-state',
        'data-loading': String(api?.isLoadingLogScope?.(scope) ?? false),
        'data-loaded': String(loaded),
        'data-error': String(api?.isErrorLogScope?.(scope) ?? false),
        'data-rows': String(rows),
      })
    }

    render(createElement(
      LogProvider,
      { ticketId: '1:T-scope-readiness', currentStatus: 'CODING', children: createElement(ScopeStateHarness) },
    ))
    await waitFor(() => expect(latestLogApi).not.toBeNull())

    const readiness = () => screen.getByTestId('scope-state').dataset
    expect(readiness()).toMatchObject({ loading: 'false', loaded: 'false', error: 'false' })
    act(() => latestLogApi?.loadLogsForPhase?.('CODING'))
    await waitFor(() => expect(readiness().loading).toBe('true'))
    expect(readiness().loaded).toBe('false')

    await act(async () => {
      resolveFetch(await createJsonResponse([{
        phase: 'CODING',
        status: 'CODING',
        content: 'Historical row is committed with readiness.',
        timestamp: '2026-01-01T00:00:01.000Z',
      }]))
    })

    await waitFor(() => expect(readiness()).toMatchObject({ loading: 'false', loaded: 'true', error: 'false', rows: '1' }))
  })

  it('retries a failed scope on a recovery event without remounting', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => createJsonResponse({ error: 'unavailable' }, 503))
      .mockImplementationOnce(() => createJsonResponse([]))

    function ScopeStateHarness() {
      const api = useLogs()
      useEffect(() => { latestLogApi = api }, [api])
      const scope = { status: 'CODING' }
      return createElement('div', {
        'data-testid': 'scope-state',
        'data-loading': String(api?.isLoadingLogScope?.(scope) ?? false),
        'data-loaded': String(api?.isLoadedLogScope?.(scope) ?? false),
        'data-error': String(api?.isErrorLogScope?.(scope) ?? false),
      })
    }

    render(createElement(
      LogProvider,
      { ticketId: '1:T-scope-retry', currentStatus: 'CODING', children: createElement(ScopeStateHarness) },
    ))
    await waitFor(() => expect(latestLogApi).not.toBeNull())

    act(() => latestLogApi?.loadLogsForPhase?.('CODING'))
    await waitFor(() => expect(screen.getByTestId('scope-state').dataset).toMatchObject({ loading: 'false', loaded: 'false', error: 'true' }))

    act(() => window.dispatchEvent(new CustomEvent(SERVER_LOG_REFRESH_EVENT, {
      detail: { ticketId: '1:T-scope-retry' },
    })))
    await waitFor(() => expect(screen.getByTestId('scope-state').dataset).toMatchObject({ loading: 'false', loaded: 'true', error: 'false' }))
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['normal then DEBUG', false],
    ['DEBUG then normal', true],
  ] as const)('keeps normal and DEBUG loading identities distinct (%s)', async (_label, debugFirst) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))
    function ScopeHarness() {
      const api = useLogs()
      useEffect(() => { latestLogApi = api }, [api])
      return null
    }

    render(createElement(
      LogProvider,
      { ticketId: '1:T-cache-scope', currentStatus: 'CODING', children: createElement(ScopeHarness) },
    ))
    await flushMicrotasks()
    await act(async () => {
      if (debugFirst) {
        latestLogApi?.loadAllLogs?.({ channel: 'all' })
        await flushMicrotasks()
        latestLogApi?.loadAllLogs?.()
      } else {
        latestLogApi?.loadAllLogs?.()
        await flushMicrotasks()
        latestLogApi?.loadAllLogs?.({ channel: 'all' })
      }
      await flushMicrotasks()
    })

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual(expect.arrayContaining([
      '/api/tickets/1%3AT-cache-scope/logs?scope=lifecycle&view=overview&limit=20',
      '/api/tickets/1%3AT-cache-scope/logs?scope=lifecycle&view=debug&limit=20',
    ]))
    expect(getServerLogCacheKey('ticket', { lifecycle: true, channel: 'normal' }))
      .not.toBe(getServerLogCacheKey('ticket', { lifecycle: true, channel: 'all' }))
  })

  it('requests phase debug logs through the debug channel only when asked', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))

    render(createElement(
      LogProvider,
      {
        ticketId: '1:T-debug-phase',
        currentStatus: 'CODING',
        children: createElement(LogHarness),
      },
    ))

    await flushMicrotasks()
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/tickets/1%3AT-debug-phase/logs?scope=phase&view=overview&limit=20&phase=CODING')

    await act(async () => {
      latestLogApi?.loadLogsForPhase?.('CODING', { channel: 'debug' })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(globalThis.fetch).toHaveBeenLastCalledWith('/api/tickets/1%3AT-debug-phase/logs?scope=phase&view=debug&limit=20&phase=CODING')
  })

  it('restores AI details and attributed milestones through the AI channel without unrelated rows', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => createJsonResponse([]))
      .mockImplementationOnce(() => createJsonResponse([{
        type: 'model_output',
        phase: 'CODING',
        status: 'CODING',
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'reasoning',
        content: 'Restored thinking row.',
        entryId: 'session-1:thinking',
        op: 'upsert',
        streaming: true,
        timestamp: '2026-03-13T10:00:03.000Z',
      }, ...[
        { entryId: 'model-milestone', source: 'system', modelId: 'test/model' },
        { entryId: 'source-milestone', source: 'model:test/model' },
        { entryId: 'session-milestone', source: 'system', sessionId: 'session-1' },
        { entryId: 'opencode-milestone', source: 'opencode' },
        { entryId: 'unrelated-system', source: 'system' },
        { entryId: 'model-debug', source: 'debug', modelId: 'test/model' },
      ].map(fields => ({
        type: 'info', phase: 'CODING', status: 'CODING', audience: 'all', kind: 'milestone',
        content: fields.entryId, timestamp: '2026-03-13T10:00:04.000Z', ...fields,
      }))]))

    render(createElement(
      LogProvider,
      {
        ticketId: '1:T-ai-phase',
        currentStatus: 'CODING',
        children: createElement(LogHarness),
      },
    ))

    await flushMicrotasks()
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/tickets/1%3AT-ai-phase/logs?scope=phase&view=overview&limit=20&phase=CODING')

    await act(async () => {
      latestLogApi?.loadLogsForPhase?.('CODING', { channel: 'ai' })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(globalThis.fetch).toHaveBeenLastCalledWith('/api/tickets/1%3AT-ai-phase/logs?scope=phase&view=ai&limit=20&phase=CODING')
    expect(getCodingLogs()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: 'session-1:thinking',
        audience: 'ai',
        streaming: true,
        line: 'Restored thinking row.',
      }),
    ]))
    expect(getCodingLogs().map(entry => entry.entryId)).toEqual(expect.arrayContaining([
      'session-1:thinking', 'model-milestone', 'source-milestone', 'session-milestone', 'opencode-milestone',
    ]))
    expect(getCodingLogs().map(entry => entry.entryId)).not.toContain('unrelated-system')
    expect(getCodingLogs().map(entry => entry.entryId)).not.toContain('model-debug')
  })

  it('preserves live phaseAttempt values and filters phase logs by attempt', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))

    render(createElement(
      LogProvider,
      {
        ticketId: '1:T-live-attempt',
        currentStatus: 'PREPARING_EXECUTION_ENV',
        children: createElement(LogHarness),
      },
    ))

    await flushMicrotasks()

    await act(async () => {
      latestLogApi?.addLogRecord('PREPARING_EXECUTION_ENV', {
        type: 'info',
        phase: 'PREPARING_EXECUTION_ENV',
        status: 'PREPARING_EXECUTION_ENV',
        source: 'system',
        audience: 'all',
        kind: 'milestone',
        content: 'Attempt 1 row.',
        entryId: 'attempt-1-row',
        phaseAttempt: 1,
        timestamp: '2026-03-13T10:00:01.000Z',
      })
      latestLogApi?.addLogRecord('PREPARING_EXECUTION_ENV', {
        type: 'info',
        phase: 'PREPARING_EXECUTION_ENV',
        status: 'PREPARING_EXECUTION_ENV',
        source: 'system',
        audience: 'all',
        kind: 'milestone',
        content: 'Attempt 2 row.',
        entryId: 'attempt-2-row',
        phaseAttempt: 2,
        timestamp: '2026-03-13T10:00:02.000Z',
      })
    })

    expect(latestLogApi?.getLogsForPhase('PREPARING_EXECUTION_ENV', { phaseAttempt: 2 })).toEqual([
      expect.objectContaining({
        entryId: 'attempt-2-row',
        phaseAttempt: 2,
      }),
    ])
  })

  it('shares one sorted array per scope within a snapshot and builds a new one when rows change', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))

    render(createElement(
      LogProvider,
      { ticketId: '1:T-shared-read', currentStatus: 'PREPARING_EXECUTION_ENV', children: createElement(PassiveLogHarness) },
    ))
    await flushMicrotasks()

    const row = (entryId: string, phaseAttempt: number, timestamp: string) => ({
      type: 'info',
      phase: 'PREPARING_EXECUTION_ENV',
      status: 'PREPARING_EXECUTION_ENV',
      source: 'system',
      audience: 'all',
      kind: 'milestone',
      content: `${entryId} row.`,
      entryId,
      phaseAttempt,
      timestamp,
    })
    await act(async () => {
      // Arrives out of timestamp order, so the reader has to sort it.
      latestLogApi?.addLogRecord('PREPARING_EXECUTION_ENV', row('second', 1, '2026-03-13T10:00:02.000Z'))
      latestLogApi?.addLogRecord('PREPARING_EXECUTION_ENV', row('first', 1, '2026-03-13T10:00:01.000Z'))
      latestLogApi?.addLogRecord('PREPARING_EXECUTION_ENV', row('other-attempt', 2, '2026-03-13T10:00:00.000Z'))
    })

    const read = (phaseAttempt?: number) => latestLogApi?.getLogsForPhase(
      'PREPARING_EXECUTION_ENV',
      phaseAttempt === undefined ? undefined : { phaseAttempt },
    ) ?? []
    const attemptOne = read(1)
    expect(attemptOne.map((entry) => entry.entryId)).toEqual(['first', 'second'])
    expect(read(1)).toBe(attemptOne)
    expect(read().map((entry) => entry.entryId)).toEqual(['other-attempt', 'first', 'second'])
    expect(read(2).map((entry) => entry.entryId)).toEqual(['other-attempt'])

    await act(async () => {
      latestLogApi?.addLogRecord('PREPARING_EXECUTION_ENV', row('third', 1, '2026-03-13T10:00:03.000Z'))
    })
    const updated = read(1)
    expect(updated).not.toBe(attemptOne)
    expect(updated.map((entry) => entry.entryId)).toEqual(['first', 'second', 'third'])
    expect(attemptOne.map((entry) => entry.entryId)).toEqual(['first', 'second'])
  })

  it('loads persisted phase logs with phaseAttempt in the URL and scope key', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => createJsonResponse([]))
      .mockImplementationOnce(() => createJsonResponse([
        {
          type: 'info',
          phase: 'PREPARING_EXECUTION_ENV',
          status: 'PREPARING_EXECUTION_ENV',
          source: 'system',
          content: 'Attempt 1 persisted row.',
          entryId: 'persisted-attempt-1',
          phaseAttempt: 1,
          timestamp: '2026-03-13T10:00:01.000Z',
        },
        {
          type: 'info',
          phase: 'PREPARING_EXECUTION_ENV',
          status: 'PREPARING_EXECUTION_ENV',
          source: 'system',
          content: 'Attempt 2 persisted row.',
          entryId: 'persisted-attempt-2',
          phaseAttempt: 2,
          timestamp: '2026-03-13T10:00:02.000Z',
        },
      ]))

    render(createElement(
      LogProvider,
      {
        ticketId: '1:T-persisted-attempt',
        currentStatus: 'PREPARING_EXECUTION_ENV',
        children: createElement(LogHarness),
      },
    ))

    await flushMicrotasks()

    await act(async () => {
      latestLogApi?.loadLogsForPhase?.('PREPARING_EXECUTION_ENV', { phaseAttempt: 2 })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(globalThis.fetch).toHaveBeenLastCalledWith('/api/tickets/1%3AT-persisted-attempt/logs?scope=phase&view=overview&limit=20&phase=PREPARING_EXECUTION_ENV&phaseAttempt=2')
    expect(latestLogApi?.getLogsForPhase('PREPARING_EXECUTION_ENV', { phaseAttempt: 2 })).toEqual([
      expect.objectContaining({
        entryId: 'persisted-attempt-2',
        phaseAttempt: 2,
      }),
    ])
  })

  it('ignores debug rows from normal server fetches but keeps live debug rows', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([{
      type: 'info',
      phase: 'CODING',
      status: 'CODING',
      source: 'system',
      content: 'Normal server row.',
      entryId: 'normal-row',
      timestamp: '2026-03-13T10:00:01.000Z',
    }, {
      type: 'debug',
      phase: 'CODING',
      status: 'CODING',
      source: 'debug',
      content: 'Legacy mixed debug row.',
      entryId: 'legacy-debug-row',
      timestamp: '2026-03-13T10:00:02.000Z',
    }]))

    try {
      render(createElement(
        LogProvider,
        {
          ticketId: '1:T-debug-filter',
          currentStatus: 'CODING',
          children: createElement(LogHarness),
        },
      ))

      await flushMicrotasks()
      expect(screen.getByTestId('log-count')).toHaveTextContent('1')

      await act(async () => {
        latestLogApi?.addLog('CODING', '[DEBUG] live state_change payload', {
          source: 'debug',
          audience: 'debug',
          kind: 'session',
          entryId: 'live-debug-row',
          timestamp: '2026-03-13T10:00:03.000Z',
        })
        await vi.advanceTimersByTimeAsync(250)
      })

      expect(screen.getByTestId('log-count')).toHaveTextContent('2')
      expect(localStorage.length).toBe(0)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('renders live SSE log records immediately without creating durable browser snapshots', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    try {
      render(createElement(
        LogProvider,
        {
          ticketId: '1:T-live-immediate',
          currentStatus: 'CODING',
          children: createElement(LogHarness),
        },
      ))

      await flushMicrotasks()
      localStorage.clear()
      setItemSpy.mockClear()

      await act(async () => {
        latestLogApi?.addLogRecord('CODING', {
          type: 'info',
          phase: 'CODING',
          status: 'CODING',
          source: 'system',
          audience: 'all',
          kind: 'milestone',
          content: 'Live row arrived.',
          entryId: 'log:live-row',
          op: 'append',
          streaming: false,
          timestamp: '2026-03-13T10:00:03.000Z',
        })
      })

      expect(screen.getByTestId('log-count')).toHaveTextContent('2')
      expect(getCodingLogs().map((entry) => entry.entryId)).toContain('log:live-row')
      expect(setItemSpy).not.toHaveBeenCalled()
      expect(localStorage.length).toBe(0)

      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      expect(localStorage.length).toBe(0)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('keeps streaming AI upserts live-only and replaces them in memory when finalized', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    try {
      render(createElement(
        LogProvider,
        {
          ticketId: '1:T-streaming',
          currentStatus: 'CODING',
          children: createElement(LogHarness),
        },
      ))

      await flushMicrotasks()
      localStorage.clear()
      setItemSpy.mockClear()

      await act(async () => {
        latestLogApi?.addLogRecord('CODING', {
          type: 'model_output',
          phase: 'CODING',
          status: 'CODING',
          source: 'model:openai/gpt-5-mini',
          audience: 'ai',
          kind: 'text',
          content: 'partial response',
          entryId: 'session-1:message-1:text',
          op: 'upsert',
          streaming: true,
          timestamp: '2026-03-13T10:00:03.000Z',
        })
      })

      expect(screen.getByTestId('log-count')).toHaveTextContent('2')
      expect(getCodingLogs().find((entry) => entry.entryId === 'session-1:message-1:text')?.line).toContain('partial response')
      expect(setItemSpy).not.toHaveBeenCalled()
      expect(localStorage.length).toBe(0)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
      })

      expect(localStorage.length).toBe(0)
      setItemSpy.mockClear()

      await act(async () => {
        latestLogApi?.addLogRecord('CODING', {
          type: 'model_output',
          phase: 'CODING',
          status: 'CODING',
          source: 'model:openai/gpt-5-mini',
          audience: 'ai',
          kind: 'text',
          content: 'partial response extended',
          entryId: 'session-1:message-1:text',
          op: 'upsert',
          streaming: true,
          timestamp: '2026-03-13T10:00:03.250Z',
        })
      })

      const streamingRows = getCodingLogs().filter((entry) => entry.entryId === 'session-1:message-1:text')
      expect(screen.getByTestId('log-count')).toHaveTextContent('2')
      expect(streamingRows).toHaveLength(1)
      expect(streamingRows[0]?.line).toContain('partial response extended')
      expect(setItemSpy).not.toHaveBeenCalled()

      await act(async () => {
        latestLogApi?.addLogRecord('CODING', {
          type: 'model_output',
          phase: 'CODING',
          status: 'CODING',
          source: 'model:openai/gpt-5-mini',
          audience: 'ai',
          kind: 'text',
          content: 'final response',
          entryId: 'session-1:message-1:text',
          op: 'finalize',
          streaming: false,
          timestamp: '2026-03-13T10:00:04.000Z',
        })
        await vi.advanceTimersByTimeAsync(500)
      })

      const finalizedRows = getCodingLogs().filter((entry) => entry.entryId === 'session-1:message-1:text')
      expect(finalizedRows).toHaveLength(1)
      expect(finalizedRows[0]?.line).toContain('final response')
      expect(finalizedRows[0]?.streaming).toBe(false)
      expect(localStorage.length).toBe(0)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('bounds live rows per phase without splitting canonical streaming updates', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))
    render(createElement(LogProvider, {
      ticketId: '1:T-bounded', currentStatus: 'CODING', children: createElement(LogHarness),
    }))
    await flushMicrotasks()

    await act(async () => {
      for (let index = 0; index < 1_005; index++) {
        latestLogApi?.addLogRecord('CODING', {
          type: 'info', phase: 'CODING', content: `row ${index}`,
          entryId: `row-${index}`, timestamp: new Date(index).toISOString(),
        })
      }
    })

    expect(getCodingLogs()).toHaveLength(1_000)
    expect(getCodingLogs()[0]?.entryId).toBe('row-5')
    expect(localStorage.length).toBe(0)
  })

  it('keeps fetched history when a live row lands before the history transition renders', async () => {
    // The fetch queues its rows as a transition; an SSE row arriving before React renders that
    // transition used to be written as an absolute snapshot, which replaced the history on rebase.
    let releaseFetch: (() => void) | null = null
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => {
      releaseFetch = () => resolve(new Response(JSON.stringify([{
        type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
        content: 'history row', entryId: 'history-1', timestamp: '2026-03-13T10:00:00.000Z',
      }]), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    }))
    render(createElement(LogProvider, {
      ticketId: '1:T-live-race', currentStatus: 'CODING', children: createElement(LogHarness),
    }))
    await flushMicrotasks()
    expect(releaseFetch).not.toBeNull()

    await act(async () => {
      releaseFetch?.()
      // React work stays queued until this callback returns, so the live row is dispatched
      // after the history transition is queued but before it renders.
      await new Promise((resolve) => setTimeout(resolve, 0))
      await new Promise((resolve) => setTimeout(resolve, 0))
      latestLogApi?.addLogRecord('CODING', {
        type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
        content: 'live row', entryId: 'live-1', timestamp: '2026-03-13T10:00:01.000Z',
      })
    })

    expect(getCodingLogs().map((entry) => entry.entryId)).toEqual(['history-1', 'live-1'])

    // Later live rows build on the same snapshot instead of a stale copy that lacks the first one.
    await act(async () => {
      latestLogApi?.addLogRecord('CODING', {
        type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
        content: 'live row 2', entryId: 'live-2', timestamp: '2026-03-13T10:00:02.000Z',
      })
    })
    expect(getCodingLogs().map((entry) => entry.entryId)).toEqual(['history-1', 'live-1', 'live-2'])
  })

  it('dedupes SSE-delivered logs against the initial server fetch', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => createJsonResponse([{
        type: 'info',
        phase: 'CODING',
        status: 'CODING',
        source: 'system',
        content: 'Polling caught up.',
        entryId: 'log:polling-sync',
        timestamp: '2026-03-13T10:00:01.000Z',
      }]))

    try {
      render(createElement(
        LogProvider,
        {
          ticketId: '1:T-42',
          currentStatus: 'CODING',
          children: createElement(LogHarness),
        },
      ))

      await flushMicrotasks()
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)

      // Simulate SSE delivering the same log entry — should be deduped
      await act(async () => {
        latestLogApi?.addLogRecord('CODING', {
          type: 'info',
          phase: 'CODING',
          status: 'CODING',
          source: 'system',
          content: 'Polling caught up.',
          entryId: 'log:polling-sync',
          timestamp: '2026-03-13T10:00:00.000Z',
        })
        await vi.advanceTimersByTimeAsync(250)
      })

      expect(screen.getByTestId('log-count')).toHaveTextContent('1')

      // Verify no additional fetches happen (polling removed)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10000)
      })
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('clears stale cache while refreshing requested rows after a recovery event', async () => {
    let resolveRefreshFetch!: (response: Response) => void
    const ticketId = '1:T-99'
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => createJsonResponse([{
        type: 'info',
        phase: 'CODING',
        status: 'CODING',
        source: 'system',
        content: 'Initial log.',
        entryId: 'log:initial',
        timestamp: '2026-03-13T10:00:01.000Z',
      }]))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefreshFetch = resolve }))

    render(createElement(
      LogProvider,
      {
        ticketId,
        currentStatus: 'CODING',
        children: createElement(PassiveLogHarness),
      },
    ))

    await waitFor(() => expect(latestLogApi).not.toBeNull())
    act(() => latestLogApi?.loadLogsForPhase?.('CODING'))
    const scope = { status: 'CODING' }
    await waitFor(() => expect(latestLogApi?.isLoadedLogScope?.(scope)).toBe(true))
    expect(getCodingLogs().map((entry) => entry.entryId)).toEqual(['log:initial'])

    act(() => window.dispatchEvent(new CustomEvent(SERVER_LOG_REFRESH_EVENT, { detail: { ticketId } })))
    await waitFor(() => expect(latestLogApi?.isLoadingLogScope?.(scope)).toBe(true))
    expect(latestLogApi?.isLoadedLogScope?.(scope)).toBe(false)
    expect(getCodingLogs().map((entry) => entry.entryId)).toEqual(['log:initial'])

    act(() => latestLogApi?.loadLogsForPhase?.('CODING'))
    expect(latestLogApi?.isLoadingLogScope?.(scope)).toBe(true)
    expect(latestLogApi?.isLoadedLogScope?.(scope)).toBe(false)
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveRefreshFetch(await createJsonResponse([{
        type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
        content: 'Initial log.', entryId: 'log:initial', timestamp: '2026-03-13T10:00:01.000Z',
      }, {
        type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
        content: 'Recovered log.', entryId: 'log:recovered', timestamp: '2026-03-13T10:00:02.000Z',
      }]))
      await flushMicrotasks()
    })

    await waitFor(() => expect(latestLogApi?.isLoadedLogScope?.(scope)).toBe(true))
    expect(getCodingLogs().map((entry) => entry.entryId)).toEqual(['log:initial', 'log:recovered'])
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('does not let a cleared in-flight request overwrite a newer response', async () => {
    let resolveOldFetch!: (response: Response) => void
    const ticketId = '1:T-clear-in-flight'
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldFetch = resolve }))
      .mockImplementationOnce(() => createJsonResponse([{
        type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
        content: 'New history.', entryId: 'new-history', timestamp: '2026-03-13T10:00:02.000Z',
      }]))

    render(createElement(
      LogProvider,
      { ticketId, currentStatus: 'CODING', children: createElement(PassiveLogHarness) },
    ))

    await waitFor(() => expect(latestLogApi).not.toBeNull())
    act(() => latestLogApi?.loadLogsForPhase?.('CODING'))
    const scope = { status: 'CODING' }
    await waitFor(() => expect(latestLogApi?.isLoadingLogScope?.(scope)).toBe(true))

    act(() => latestLogApi?.clearLogs())
    expect(latestLogApi?.isLoadedLogScope?.(scope)).toBe(false)
    expect(getCodingLogs()).toHaveLength(0)

    act(() => latestLogApi?.loadLogsForPhase?.('CODING'))
    await waitFor(() => expect(getCodingLogs().map((entry) => entry.entryId)).toContain('new-history'))
    await waitFor(() => expect(latestLogApi?.isLoadedLogScope?.(scope)).toBe(true))

    await act(async () => {
      resolveOldFetch(await createJsonResponse([{
        type: 'info', phase: 'CODING', status: 'CODING', source: 'system',
        content: 'Old history.', entryId: 'old-history', timestamp: '2026-03-13T10:00:01.000Z',
      }]))
      await flushMicrotasks()
    })

    expect(getCodingLogs().map((entry) => entry.entryId)).toEqual(['new-history'])
    expect(serverLogCache.get(getServerLogCacheKey(ticketId, scope))).toEqual([
      expect.objectContaining({ entryId: 'new-history' }),
    ])
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('drops only the departing ticket from the server log cache when it unmounts', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse([]))

    // A neighbouring ticket's entry, owned by its own provider. Leaving this ticket must not touch
    // it, or every other open ticket would lose its cache too.
    const otherTicketId = `${TEST.projectId}:${TEST.shortnameB}-1`
    const otherKey = getServerLogCacheKey(otherTicketId, { phase: 'CODING', channel: 'normal' })
    serverLogCache.set(otherKey, [])

    const view = render(createElement(
      LogProvider,
      {
        ticketId: TEST.ticketId,
        currentStatus: 'CODING',
        children: createElement(LogHarness),
      },
    ))

    await flushMicrotasks()
    const fetchCallsWhileMounted = vi.mocked(globalThis.fetch).mock.calls.length
    expect(fetchCallsWhileMounted).toBeGreaterThan(0)
    // Asserted by key rather than by count: how many scopes a mount loads is an implementation
    // detail, but which ticket owns an entry is the thing under test.
    expect([...serverLogCache.keys()].some((key) => key.startsWith(`${TEST.ticketId}|`))).toBe(true)
    expect(serverLogCache.has(otherKey)).toBe(true)

    view.unmount()

    expect([...serverLogCache.keys()]).toEqual([otherKey])

    // And the point of dropping it: coming back goes to the server instead of replaying the
    // snapshot taken on the way out, which would be missing everything that streamed in between.
    render(createElement(
      LogProvider,
      {
        ticketId: TEST.ticketId,
        currentStatus: 'CODING',
        children: createElement(LogHarness),
      },
    ))

    await flushMicrotasks()
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBeGreaterThan(fetchCallsWhileMounted)
  })

  it('does not let a fetch that outlives the provider put the departing ticket back in the cache', async () => {
    // The request is still in flight when the ticket is left. Its `.then` runs afterwards, and
    // writing to the module-scope cache there would restore exactly the entries the unmount just
    // dropped — returning to the ticket would then replay that snapshot and never ask the server.
    let releaseFetch: (() => void) | null = null
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => {
      releaseFetch = () => resolve(new Response('[]', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
    }))

    const view = render(createElement(
      LogProvider,
      {
        ticketId: TEST.ticketId,
        currentStatus: 'CODING',
        children: createElement(LogHarness),
      },
    ))

    await flushMicrotasks()
    const fetchCallsWhileMounted = vi.mocked(globalThis.fetch).mock.calls.length
    expect(fetchCallsWhileMounted).toBeGreaterThan(0)
    expect(releaseFetch).not.toBeNull()

    view.unmount()

    await act(async () => {
      releaseFetch?.()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect([...serverLogCache.keys()].filter((key) => key.startsWith(`${TEST.ticketId}|`))).toEqual([])

    // Which is what makes the return trip hit the server rather than a snapshot from before.
    render(createElement(
      LogProvider,
      {
        ticketId: TEST.ticketId,
        currentStatus: 'CODING',
        children: createElement(LogHarness),
      },
    ))

    await flushMicrotasks()
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBeGreaterThan(fetchCallsWhileMounted)
  })
})

describe('mergeEntry', () => {
  it('stops streaming when a terminal fallback append arrives for an AI text row', () => {
    const streamingUpsert: LogEntry = {
      id: 'ses-1:msg-1:text',
      entryId: 'ses-1:msg-1:text',
      line: '[MODEL] artifact: interview',
      source: 'model:openai/gpt-5-mini',
      status: 'DRAFTING_PRD',
      timestamp: '2026-03-13T10:00:00.000Z',
      audience: 'ai',
      kind: 'text',
      modelId: 'openai/gpt-5-mini',
      sessionId: 'ses-1',
      streaming: true,
      op: 'upsert',
    }
    const fallbackAppend: LogEntry = {
      ...streamingUpsert,
      timestamp: '2026-03-13T10:00:01.000Z',
      streaming: false,
      op: 'append',
    }

    const merged = mergeEntry([streamingUpsert], fallbackAppend)

    expect(merged).toEqual([
      expect.objectContaining({
        entryId: 'ses-1:msg-1:text',
        op: 'append',
        streaming: false,
        timestamp: '2026-03-13T10:00:01.000Z',
      }),
    ])
  })

  it('dedupes repeated low-value git probe entries with near-identical timestamps', () => {
    const first: LogEntry = {
      id: 'draft:system:2026-03-13T10:00:00.000Z:[CMD] $ git rev-parse --abbrev-ref HEAD  →  master',
      entryId: 'draft:system:2026-03-13T10:00:00.000Z:[CMD] $ git rev-parse --abbrev-ref HEAD  →  master',
      line: '[CMD] $ git rev-parse --abbrev-ref HEAD  →  master',
      source: 'system',
      status: 'DRAFT',
      timestamp: '2026-03-13T10:00:00.000Z',
      audience: 'all',
      kind: 'milestone',
      streaming: false,
      op: 'append',
    }
    const duplicate: LogEntry = {
      ...first,
      id: 'draft:system:2026-03-13T10:00:00.900Z:[CMD] $ git rev-parse --abbrev-ref HEAD  →  master',
      entryId: 'draft:system:2026-03-13T10:00:00.900Z:[CMD] $ git rev-parse --abbrev-ref HEAD  →  master',
      timestamp: '2026-03-13T10:00:00.900Z',
    }

    const merged = mergeEntry([first], duplicate)

    expect(merged).toHaveLength(1)
    expect(merged[0]).toBe(first)
  })

  it('keeps two undated events with the same text as separate rows', () => {
    const first: LogEntry = {
      id: 'first',
      entryId: 'first',
      line: '[SYS] Retrying step',
      source: 'system',
      status: 'CODING',
      audience: 'all',
      kind: 'milestone',
      streaming: false,
      op: 'append',
    }
    const second: LogEntry = { ...first, id: 'second', entryId: 'second' }

    // Neither carries a timestamp, so nothing here says they happened at the same
    // moment — only that the orchestrator retried twice and said so twice.
    const merged = mergeEntry([first], second)

    expect(merged.map(entry => entry.entryId)).toEqual(['first', 'second'])
  })

  it('still collapses one undated row delivered twice', () => {
    const entry: LogEntry = {
      id: 'CODING:system:no-ts:[SYS] Retrying step',
      entryId: 'CODING:system:no-ts:[SYS] Retrying step',
      line: '[SYS] Retrying step',
      source: 'system',
      status: 'CODING',
      audience: 'all',
      kind: 'milestone',
      streaming: false,
      op: 'append',
    }

    // An undated row's fallback id is built from its own text, so a redelivery of the
    // same row still matches on identity.
    expect(mergeEntry([entry], { ...entry })).toHaveLength(1)
  })

  it('preserves original start timestamp when a streaming upsert updates an existing entry', () => {
    const firstUpsert: LogEntry = {
      id: 'ses-1:reasoning',
      entryId: 'ses-1:reasoning',
      line: 'Planning the approach...',
      source: 'model:openai/gpt-5.4',
      status: 'CODING',
      timestamp: '2026-03-13T10:00:00.000Z',
      audience: 'ai',
      kind: 'reasoning',
      streaming: true,
      op: 'upsert',
    }
    const laterUpsert: LogEntry = {
      ...firstUpsert,
      line: 'Planning the approach... Step 2: analyze requirements.',
      timestamp: '2026-03-13T10:00:02.500Z',
    }

    const merged = mergeEntry([firstUpsert], laterUpsert)

    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({
      entryId: 'ses-1:reasoning',
      line: 'Planning the approach... Step 2: analyze requirements.',
      streaming: true,
      op: 'upsert',
      // Original start timestamp must NOT be overwritten by the streaming update
      timestamp: '2026-03-13T10:00:00.000Z',
    })
  })

  it('preserves original start timestamp when a finalize arrives for a streaming entry', () => {
    const initialUpsert: LogEntry = {
      id: 'ses-1:text',
      entryId: 'ses-1:text',
      line: '[MODEL] Partial model response.',
      source: 'model:openai/gpt-5.4',
      status: 'CODING',
      timestamp: '2026-03-13T10:00:00.000Z',
      audience: 'ai',
      kind: 'text',
      streaming: true,
      op: 'upsert',
    }
    const finalizeEntry: LogEntry = {
      ...initialUpsert,
      line: '[MODEL] Full model response, now complete.',
      timestamp: '2026-03-13T10:00:05.000Z',
      streaming: false,
      op: 'finalize',
    }

    const merged = mergeEntry([initialUpsert], finalizeEntry)

    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({
      entryId: 'ses-1:text',
      line: '[MODEL] Full model response, now complete.',
      streaming: false,
      op: 'finalize',
      // Original start timestamp must NOT be replaced by the finalize timestamp
      timestamp: '2026-03-13T10:00:00.000Z',
    })
  })

  it('dedupes append entries with matching fingerprints', () => {
    const first: LogEntry = {
      id: 'entry-1',
      entryId: 'session-1:question:req-1:replied',
      fingerprint: 'opencode-question:session-1:req-1:replied',
      line: '[QUESTION] AI question answered.',
      source: 'model:openai/gpt-5-mini',
      status: 'CODING',
      timestamp: '2026-04-20T10:00:00.000Z',
      audience: 'ai',
      kind: 'session',
      streaming: false,
      op: 'append',
    }
    const duplicate: LogEntry = {
      ...first,
      id: 'entry-2',
      entryId: 'different-entry-id',
      timestamp: '2026-04-20T10:00:01.000Z',
    }

    const merged = mergeEntry([first], duplicate)

    expect(merged).toHaveLength(1)
    expect(merged[0]).toBe(first)
  })
})
