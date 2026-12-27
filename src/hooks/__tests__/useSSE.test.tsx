import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '@/lib/queryClient'
import { serverLogCache, SERVER_LOG_REFRESH_EVENT } from '@/context/logUtils'
import { BACKEND_HEALTH_TIMEOUT_MS, SSE_RECONNECT_DELAY_MS } from '@/lib/constants'
import { __sessionStateForTests, isSignedOut } from '@/lib/sessionState'
import { getTicketArtifactsQueryKey, useTicketArtifacts, type TicketArtifact } from '../useTicketArtifacts'
import { getTicketPhaseAttemptsQueryKey } from '../useTicketPhaseAttempts'
import { buildSkipReceiptArtifactType } from '@shared/skipReceipt'
import {
  clearTicketPersistentState,
  getTicketSseLastEventIdStorageKey,
} from '@/components/ticket/renderedTickets'

vi.mock('@/lib/devApi', () => ({
  getApiUrl: (path: string, options?: { directInDevelopment?: boolean }) =>
    `${options?.directInDevelopment ? 'http://localhost:3000' : 'http://frontend.test'}${path}`,
  waitForDevBackend: vi.fn(async () => undefined),
}))

import { useSSE } from '../useSSE'

type SSEHandler = (event: { type: string; data: Record<string, unknown> }) => void
type MockListener = (event: MessageEvent) => void

class MockEventSource {
  static instances: MockEventSource[] = []

  readonly url: string
  closed = false
  onerror: ((this: EventSource, ev: Event) => unknown) | null = null

  private listeners = new Map<string, Set<MockListener>>()

  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: MockListener) {
    const bucket = this.listeners.get(type) ?? new Set<MockListener>()
    bucket.add(listener)
    this.listeners.set(type, bucket)
  }

  close() {
    this.closed = true
  }

  emit(type: string, data: Record<string, unknown>, lastEventId: string) {
    if (this.closed) return
    const event = {
      data: JSON.stringify(data),
      lastEventId,
    } as MessageEvent

    for (const listener of this.listeners.get(type) ?? []) {
      listener(event)
    }
  }

  emitOpen() {
    if (this.closed) return
    const event = new Event('open')
    for (const listener of this.listeners.get('open') ?? []) {
      listener(event as MessageEvent)
    }
  }

  emitTransportError() {
    if (this.closed) return
    this.onerror?.call(this as unknown as EventSource, new Event('error'))
  }

  /**
   * Dispatches the way a browser does for events already queued when `close()` landed:
   * the stream is gone but its callbacks still run.
   */
  emitAfterClose(type: string, data: Record<string, unknown>, lastEventId: string) {
    const event = { data: JSON.stringify(data), lastEventId } as MessageEvent
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event)
    }
  }

  emitTransportErrorAfterClose() {
    this.onerror?.call(this as unknown as EventSource, new Event('error'))
  }
}

describe('useSSE', () => {
  beforeEach(() => {
    // Reconnect delays and the tests' waits for them run on a clock that advances itself.
    vi.useFakeTimers()
    vi.setTimerTickMode('nextTimerAsync')
    queryClient.clear()
    MockEventSource.instances = []
    __sessionStateForTests.reset()

    Object.defineProperty(globalThis, 'EventSource', {
      configurable: true,
      writable: true,
      value: MockEventSource,
    })
  })

  afterEach(() => {
    queryClient.clear()
    MockEventSource.instances = []
    __sessionStateForTests.reset()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('keeps a single EventSource for the same ticket and dispatches state changes to the latest callback after rerender', async () => {
    const ticketId = '1:T-42'
    const initialTicket = { id: ticketId, status: 'DRAFTING_PRD' }
    const initialList = [initialTicket, { id: '1:T-43', status: 'CODING' }]

    queryClient.setQueryData(['ticket', ticketId], initialTicket)
    queryClient.setQueryData(['tickets'], initialList)

    const firstOnEvent = vi.fn<SSEHandler>()
    const secondOnEvent = vi.fn<SSEHandler>()

    const { rerender, unmount } = renderHook(
      ({ onEvent }: { onEvent: SSEHandler }) => useSSE({ ticketId, onEvent }),
      { initialProps: { onEvent: firstOnEvent } },
    )

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
    })

    const source = MockEventSource.instances[0]!

    rerender({ onEvent: secondOnEvent })

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
      expect(source.closed).toBe(false)
    })

    await act(async () => {
      source.emit('state_change', {
        ticketId,
        from: 'DRAFTING_PRD',
        to: 'REFINING_PRD',
      }, '1')
    })

    await waitFor(() => {
      expect(secondOnEvent).toHaveBeenCalledWith({
        type: 'state_change',
        data: expect.objectContaining({
          ticketId,
          from: 'DRAFTING_PRD',
          to: 'REFINING_PRD',
        }),
      })
    })

    expect(firstOnEvent).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(['ticket', ticketId])).toEqual({
      id: ticketId,
      previousStatus: 'DRAFTING_PRD',
      status: 'REFINING_PRD',
    })
    expect(queryClient.getQueryData(['tickets'])).toEqual([
      { id: ticketId, previousStatus: 'DRAFTING_PRD', status: 'REFINING_PRD' },
      { id: '1:T-43', status: 'CODING' },
    ])

    await act(async () => {
      source.emit('state_change', {
        ticketId,
        from: 'REFINING_PRD',
        to: 'CODING',
      }, '2')
    })

    await waitFor(() => {
      expect(secondOnEvent).toHaveBeenCalledTimes(2)
      expect(queryClient.getQueryData(['ticket', ticketId])).toEqual({
        id: ticketId,
        previousStatus: 'REFINING_PRD',
        status: 'CODING',
      })
      expect(queryClient.getQueryData(['tickets'])).toEqual([
        { id: ticketId, previousStatus: 'REFINING_PRD', status: 'CODING' },
        { id: '1:T-43', status: 'CODING' },
      ])
    })

    unmount()

    expect(source.closed).toBe(true)
  })

  it('opens the ticket stream through the same-origin API route', async () => {
    const ticketId = '1:T-42'

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
      expect(MockEventSource.instances[0]!.url).toContain('http://frontend.test/api/stream')
      expect(MockEventSource.instances[0]!.url).not.toContain('http://localhost:3000')
    })
  })

  it('keeps loaded historical bodies and invalidates only artifact scopes affected by metadata events', async () => {
    const ticketId = '1:T-42'
    const historicalArtifact: TicketArtifact = {
      id: 11,
      ticketId,
      phase: 'COUNCIL_VOTING_PRD',
      phaseAttempt: 1,
      artifactType: 'prd_votes',
      filePath: null,
      content: 'historical voting content',
      createdAt: '2026-08-21T10:00:00.000Z',
      updatedAt: '2026-08-21T10:00:00.000Z',
    }
    const broadKey = getTicketArtifactsQueryKey(ticketId)
    const historicalKey = getTicketArtifactsQueryKey(ticketId, {
      phase: historicalArtifact.phase,
      phaseAttempt: historicalArtifact.phaseAttempt,
    })
    queryClient.setQueryData(broadKey, [historicalArtifact])
    queryClient.setQueryData(historicalKey, [historicalArtifact])
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    await act(async () => {
      MockEventSource.instances[0]!.emit('artifact_change', {
        ticketId,
        phase: 'CODING',
        artifactType: 'bead_diff:bead-1',
        artifact: {
          id: 22,
          ticketId,
          phase: 'CODING',
          phaseAttempt: 2,
          artifactType: 'bead_diff:bead-1',
          createdAt: '2026-08-21T11:00:00.000Z',
          updatedAt: '2026-08-21T11:00:00.000Z',
          available: true,
        },
      }, '1')
    })

    expect(queryClient.getQueryData(broadKey)).toEqual([historicalArtifact])
    expect(queryClient.getQueryData(historicalKey)).toEqual([historicalArtifact])
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: broadKey, exact: true })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: getTicketArtifactsQueryKey(ticketId, { phase: 'CODING' }),
      exact: true,
    })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: getTicketArtifactsQueryKey(ticketId, { phase: 'CODING', phaseAttempt: 2 }),
      exact: true,
    })
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: historicalKey, exact: true })
  })

  it('refreshes typed artifact scopes that include the changed type, or all of them for an untyped event', async () => {
    const ticketId = '1:T-42'
    const reportsKey = getTicketArtifactsQueryKey(ticketId, { types: ['integration_report', 'final_test_report'] })
    const votesKey = getTicketArtifactsQueryKey(ticketId, { types: ['prd_votes'] })
    const otherTicketKey = getTicketArtifactsQueryKey('1:T-43', { types: ['final_test_report'] })
    for (const key of [reportsKey, votesKey, otherTicketKey]) queryClient.setQueryData(key, [])

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    await act(async () => {
      MockEventSource.instances[0]!.emit('artifact_change', { ticketId, phase: 'RUNNING_FINAL_TEST', artifactType: 'final_test_report' }, '1')
    })
    expect(queryClient.getQueryState(reportsKey)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(votesKey)?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(otherTicketKey)?.isInvalidated).toBe(false)

    await act(async () => {
      MockEventSource.instances[0]!.emit('artifact_change', { ticketId, phase: 'COUNCIL_VOTING_PRD' }, '2')
    })
    expect(queryClient.getQueryState(votesKey)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(otherTicketKey)?.isInvalidated).toBe(false)
  })

  it('refreshes every artifact scope of the ticket when an edit invalidated downstream artifacts', async () => {
    const ticketId = '1:T-42'
    const phaseKey = getTicketArtifactsQueryKey(ticketId, { phase: 'EXECUTION_SETUP' })
    const typedKey = getTicketArtifactsQueryKey(ticketId, { types: ['prd_votes'] })
    const otherTicketKey = getTicketArtifactsQueryKey('1:T-43', { phase: 'EXECUTION_SETUP' })
    for (const key of [phaseKey, typedKey, otherTicketKey]) queryClient.setQueryData(key, [])

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    await act(async () => {
      MockEventSource.instances[0]!.emit('artifact_change', {
        ticketId, invalidated: true, reason: 'interview_edit', removedArtifacts: 3, removedFiles: [],
      }, '1')
    })
    expect(queryClient.getQueryState(phaseKey)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(typedKey)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(otherTicketKey)?.isInvalidated).toBe(false)
  })

  it('refreshes approval documents on a status change or a downstream invalidation, but not while output streams', async () => {
    const ticketId = '1:T-42'
    const planKey = ['artifact', ticketId, 'execution-setup-plan']
    const beadsKey = ['artifact', ticketId, 'beads', 'approval']
    const otherTicketKey = ['artifact', '1:T-43', 'prd']
    const seed = () => { for (const key of [planKey, beadsKey, otherTicketKey]) queryClient.setQueryData(key, {}) }
    const invalidated = () => [planKey, beadsKey, otherTicketKey].map(key => queryClient.getQueryState(key)?.isInvalidated)
    seed()

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))
    const source = MockEventSource.instances[0]!

    act(() => {
      source.emit('log', { ticketId, phase: 'WAITING_EXECUTION_SETUP_APPROVAL', streaming: true, content: 'x' }, '1')
      source.emit('progress', { ticketId }, '2')
      source.emit('artifact_change', { ticketId, phase: 'DRAFTING_PRD', artifactType: 'prd_drafts' }, '3')
    })
    expect(invalidated()).toEqual([false, false, false])

    act(() => source.emit('state_change', { ticketId, from: 'DRAFTING_BEADS', to: 'WAITING_BEADS_APPROVAL' }, '4'))
    expect(invalidated()).toEqual([true, true, false])

    seed()
    act(() => source.emit('artifact_change', { ticketId, invalidated: true, reason: 'prd_edit' }, '5'))
    expect(invalidated()).toEqual([true, true, false])
  })

  it('refreshes recorded skips when a skip receipt arrives', async () => {
    const ticketId = '1:T-42'
    queryClient.setQueryData(['ticket-skips', ticketId], {})
    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))
    const source = MockEventSource.instances[0]!

    act(() => source.emit('artifact_change', { ticketId, phase: 'DRAFTING_PRD', artifactType: 'prd_drafts' }, '1'))
    expect(queryClient.getQueryState(['ticket-skips', ticketId])?.isInvalidated).toBe(false)
    act(() => source.emit('artifact_change', {
      ticketId, phase: 'WAITING_PRD_APPROVAL', artifactType: buildSkipReceiptArtifactType('approval_with_gaps'),
    }, '2'))
    expect(queryClient.getQueryState(['ticket-skips', ticketId])?.isInvalidated).toBe(true)
  })

  it('refetches a mounted successful-empty phase cache when its artifact arrives', async () => {
    const ticketId = '1:T-42'
    const createdArtifact = {
      id: 23,
      ticketId,
      phase: 'COUNCIL_VOTING_PRD',
      phaseAttempt: 1,
      artifactType: 'prd_votes',
      filePath: null,
      content: 'now available',
      createdAt: '2026-08-21T12:00:00.000Z',
      updatedAt: '2026-08-21T12:00:00.000Z',
    }
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify([createdArtifact]), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => {
      const artifacts = useTicketArtifacts(ticketId, { phase: 'COUNCIL_VOTING_PRD', phaseAttempt: 1 })
      useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() })
      return artifacts
    }, { wrapper })

    await waitFor(() => expect(result.current.artifacts).toEqual([]))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    await act(async () => {
      MockEventSource.instances[0]!.emit('artifact_change', {
        ticketId,
        phase: createdArtifact.phase,
        artifactType: createdArtifact.artifactType,
        artifact: {
          id: createdArtifact.id,
          ticketId,
          phase: createdArtifact.phase,
          phaseAttempt: createdArtifact.phaseAttempt,
          artifactType: createdArtifact.artifactType,
          createdAt: createdArtifact.createdAt,
          updatedAt: createdArtifact.updatedAt,
          available: true,
        },
      }, '1')
    })

    await waitFor(() => expect(result.current.artifacts?.[0]?.content).toBe('now available'))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('refreshes interview data when a ticket enters interview approval', async () => {
    const ticketId = '1:T-42'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
    })

    const source = MockEventSource.instances[0]!

    await act(async () => {
      source.emit('state_change', {
        ticketId,
        from: 'VERIFYING_INTERVIEW_COVERAGE',
        to: 'WAITING_INTERVIEW_APPROVAL',
      }, '1')
    })

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['interview', ticketId] })
    })
  })

  it('refreshes Manual QA data when preparation hands the checklist to the user', async () => {
    const ticketId = '1:T-42'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    await act(async () => {
      MockEventSource.instances[0]!.emit('state_change', {
        ticketId,
        from: 'GENERATING_QA_CHECKLIST',
        to: 'WAITING_MANUAL_QA',
      }, '1')
    })

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['manual-qa', ticketId] })
    })
  })

  it('refreshes the bead list when a bead completes', async () => {
    const ticketId = '1:T-42'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
    })

    const source = MockEventSource.instances[0]!

    await act(async () => {
      source.emit('bead_complete', {
        ticketId,
        beadId: 'bead-2',
        completed: 2,
        total: 5,
      }, '1')
    })

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ticket', ticketId] })
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ticket-beads', ticketId] })
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['bead-diff', ticketId, 'bead-2'], exact: true })
    })
  })

  it('refreshes the bead diff when a bead diff artifact arrives', async () => {
    const ticketId = '1:T-42'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
    })

    const source = MockEventSource.instances[0]!

    await act(async () => {
      source.emit('artifact_change', {
        ticketId,
        artifactType: 'bead_diff:bead-2',
        artifact: {
          id: 17,
          ticketId,
          phase: 'CODING',
          artifactType: 'bead_diff:bead-2',
          filePath: null,
          content: 'diff --git a/file.ts b/file.ts',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      }, '1')
    })

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['bead-diff', ticketId, 'bead-2'], exact: true })
    })
  })

  it('refreshes Manual QA data when a checklist artifact arrives', async () => {
    const ticketId = '1:T-42'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    await act(async () => {
      MockEventSource.instances[0]!.emit('artifact_change', {
        ticketId,
        artifactType: 'manual_qa_checklist',
        artifact: {
          id: 18,
          ticketId,
          phase: 'GENERATING_QA_CHECKLIST',
          artifactType: 'manual_qa_checklist',
          filePath: null,
          content: '{"version":1}',
          createdAt: '2026-07-13T00:00:00.000Z',
        },
      }, '1')
    })

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['manual-qa', ticketId] })
    })
  })

  it('refreshes ticket runtime when coding bead retry metadata arrives via SSE logs', async () => {
    const ticketId = '1:T-42'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
    })

    const source = MockEventSource.instances[0]!

    await act(async () => {
      source.emit('log', {
        ticketId,
        phase: 'CODING',
        type: 'info',
        source: 'system',
        beadId: 'bead-1',
        content: 'Reset bead bead-1 to its start snapshot and appended retry notes for attempt 2.',
        streaming: false,
      }, '1')
    })

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ticket', ticketId] })
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ticket-beads', ticketId] })
    })
  })

  it('dispatches app-level errors from the app_error SSE event', async () => {
    const ticketId = '1:T-42'
    const onEvent = vi.fn<SSEHandler>()

    renderHook(() => useSSE({ ticketId, onEvent }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
    })

    const source = MockEventSource.instances[0]!

    await act(async () => {
      source.emit('app_error', {
        ticketId,
        phase: 'CODING',
        message: 'Final test failed',
      }, '6')
    })

    await waitFor(() => {
      expect(onEvent).toHaveBeenCalledWith({
        type: 'app_error',
        data: expect.objectContaining({
          ticketId,
          phase: 'CODING',
          message: 'Final test failed',
        }),
      })
    })

    expect(localStorage.getItem(`looptroop-sse-last-event-id:${ticketId}`)).toBe('6')
  })

  it('persists the last SSE event id per ticket and resumes from it', async () => {
    const ticketId = '1:T-42'
    const storageKey = `looptroop-sse-last-event-id:${ticketId}`

    const firstRender = renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
    })

    await act(async () => {
      MockEventSource.instances[0]!.emit('progress', { ticketId, content: 'Working' }, '7')
    })

    expect(localStorage.getItem(storageKey)).toBe('7')

    firstRender.unmount()
    MockEventSource.instances = []

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
      expect(MockEventSource.instances[0]!.url).toContain('lastEventId=7')
    })
  })

  it('clears a replay gap cursor, refetches the snapshot, and reconnects without the stale cursor', async () => {
    const ticketId = '1:T-gap'
    const storageKey = `looptroop-sse-last-event-id:${ticketId}`
    localStorage.setItem(storageKey, '99')
    serverLogCache.set(`${ticketId}|phase`, [])
    const snapshot = vi.fn(async () => ({ status: 'CODING' }))
    const { result, unmount } = renderHook(() => {
      const ticket = useQuery({ queryKey: ['ticket', ticketId], queryFn: snapshot, staleTime: Infinity })
      const stream = useSSE({ ticketId })
      return { ticket, stream }
    }, { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> })
    await waitFor(() => expect(result.current.ticket.data?.status).toBe('CODING'))
    const source = MockEventSource.instances[0]!
    snapshot.mockResolvedValue({ status: 'COMPLETE' })
    await act(async () => source.emit('replay_gap', { ticketId, reason: 'cursor_unavailable' }, ''))
    await waitFor(() => expect(result.current.ticket.data?.status).toBe('COMPLETE'))
    expect(localStorage.getItem(storageKey)).toBeNull()
    expect(result.current.stream.lastEventIdRef.current).toBe('0')
    expect(serverLogCache.has(`${ticketId}|phase`)).toBe(false)
    expect(source.closed).toBe(false)

    vi.useFakeTimers()
    try {
      await act(async () => {
        source.emitTransportError()
        await vi.advanceTimersByTimeAsync(SSE_RECONNECT_DELAY_MS)
      })
      expect(MockEventSource.instances).toHaveLength(2)
      const reconnected = MockEventSource.instances[1]!
      expect(new URL(reconnected.url).searchParams.has('lastEventId')).toBe(false)
      await act(async () => reconnected.emit('progress', { content: 'resumed' }, '100'))
      expect(localStorage.getItem(storageKey)).toBe('100')
      await act(async () => source.emitAfterClose('replay_gap', { ticketId }, ''))
      expect(localStorage.getItem(storageKey)).toBe('100')
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it.each(['-1', '1.5', '9007199254740992', 'invalid', '1\n'])('drops malformed persisted cursor %j before connecting', async (cursor) => {
    const ticketId = '1:T-invalid'
    const storageKey = `looptroop-sse-last-event-id:${ticketId}`
    localStorage.setItem(storageKey, cursor)
    const { unmount } = renderHook(() => useSSE({ ticketId }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))
    expect(new URL(MockEventSource.instances[0]!.url).searchParams.has('lastEventId')).toBe(false)
    expect(localStorage.getItem(storageKey)).toBeNull()
    unmount()
  })

  it('refreshes after a replay gap and again after a later cursorless reconnect', async () => {
    const ticketId = '1:T-gap-reconnect'
    localStorage.setItem(`looptroop-sse-last-event-id:${ticketId}`, '99')
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const { unmount } = renderHook(() => useSSE({ ticketId }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))
    const source = MockEventSource.instances[0]!
    const recoveries = () => invalidateSpy.mock.calls.filter(([filters]) => typeof filters?.predicate === 'function')
    await act(async () => {
      source.emitOpen()
      source.emit('replay_gap', { ticketId, reason: 'cursor_unavailable' }, '')
    })
    expect(recoveries()).toHaveLength(1)
    expect(localStorage.getItem(`looptroop-sse-last-event-id:${ticketId}`)).toBeNull()
    vi.useFakeTimers()
    try {
      await act(async () => {
        source.emitTransportError()
        await vi.advanceTimersByTimeAsync(SSE_RECONNECT_DELAY_MS)
      })
      await act(async () => MockEventSource.instances[1]!.emitOpen())
      expect(recoveries()).toHaveLength(2)
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it('refreshes after an explicit replay gap on a later connection', async () => {
    const ticketId = '1:T-gap-reported'
    localStorage.setItem(`looptroop-sse-last-event-id:${ticketId}`, '99')
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const { unmount } = renderHook(() => useSSE({ ticketId }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))
    const source = MockEventSource.instances[0]!
    const recoveries = () => invalidateSpy.mock.calls.filter(([filters]) => typeof filters?.predicate === 'function')

    await act(async () => source.emitOpen())
    expect(recoveries()).toHaveLength(1)

    vi.useFakeTimers()
    try {
      await act(async () => {
        source.emitTransportError()
        await vi.advanceTimersByTimeAsync(SSE_RECONNECT_DELAY_MS)
      })
      const reconnected = MockEventSource.instances[1]!
      await act(async () => {
        reconnected.emitOpen()
        reconnected.emit('replay_gap', { ticketId, reason: 'cursor_unavailable' }, '')
      })
      expect(recoveries()).toHaveLength(2)
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it('recovers ticket snapshots after a cursorless transport failure', async () => {
    const ticketId = '1:T-zero-cursor'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const { unmount } = renderHook(() => useSSE({ ticketId }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    const recoveries = () => invalidateSpy.mock.calls.filter(([filters]) => typeof filters?.predicate === 'function')
    vi.useFakeTimers()
    try {
      await act(async () => {
        MockEventSource.instances[0]!.emitTransportError()
        await vi.advanceTimersByTimeAsync(SSE_RECONNECT_DELAY_MS)
      })
      const reconnected = MockEventSource.instances[1]!
      expect(new URL(reconnected.url).searchParams.has('lastEventId')).toBe(false)
      await act(async () => reconnected.emitOpen())
      expect(recoveries()).toHaveLength(1)
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it('exposes snapshot refetch errors after a gap without restoring the rejected cursor', async () => {
    const ticketId = '1:T-gap-error'
    const snapshot = vi.fn(async () => ({ status: 'CODING' }))
    const { result, unmount } = renderHook(() => {
      const ticket = useQuery({ queryKey: ['ticket', ticketId], queryFn: snapshot, staleTime: Infinity, retry: false })
      const stream = useSSE({ ticketId })
      return { ticket, stream }
    }, { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> })
    await waitFor(() => expect(result.current.ticket.data?.status).toBe('CODING'))
    snapshot.mockRejectedValue(new Error('Snapshot unavailable'))
    expect(result.current.ticket.isRefetchError).toBe(false)
    await act(async () => {
      MockEventSource.instances[0]!.emit('progress', {}, '42')
      MockEventSource.instances[0]!.emit('replay_gap', { ticketId, reason: 'cursor_unavailable' }, '')
    })
    await waitFor(() => expect(result.current.ticket.isRefetchError).toBe(true))
    expect(result.current.ticket.error?.message).toBe('Snapshot unavailable')
    expect(result.current.stream.lastEventIdRef.current).toBe('0')
    expect(localStorage.getItem(`looptroop-sse-last-event-id:${ticketId}`)).toBeNull()
    unmount()
  })

  it('recovers every cached family for only the ticket opening after a persisted stream gap', async () => {
    const ticketId = '1:T-42'
    const otherTicketId = '1:T-43'
    localStorage.setItem(`looptroop-sse-last-event-id:${ticketId}`, '99')

    const ticketKeys = [
      ['ticket', ticketId],
      ['ticket-artifacts', ticketId],
      ['interview', ticketId],
      ['ticket-beads', ticketId],
      ['ticket-skips', ticketId],
      ['artifact', ticketId],
      ['bead-diff', ticketId],
      ['manual-qa', ticketId, 'index'],
      ['ticket-ai-details', ticketId, 'phase', 'CODING', 1, 'model-a'],
      getTicketPhaseAttemptsQueryKey(ticketId, 'CODING'),
      ['ticket-ui-state', ticketId, 'interview-drafts'],
      ['ticket-log-history', ticketId, 'phase', 'CODING', '', 'overview', '', ''],
    ] as const
    for (const key of ticketKeys) queryClient.setQueryData(key, { ticketId })
    queryClient.setQueryData(['ticket', otherTicketId], { ticketId: otherTicketId })

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const logRefreshSpy = vi.fn()
    window.addEventListener(SERVER_LOG_REFRESH_EVENT, logRefreshSpy)

    try {
      renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

      await waitFor(() => {
        expect(MockEventSource.instances).toHaveLength(1)
      })

      await act(async () => {
        MockEventSource.instances[0]!.emitOpen()
      })

      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tickets'] })
        expect(logRefreshSpy).toHaveBeenCalledWith(expect.objectContaining({ detail: { ticketId } }))
      })
      for (const key of ticketKeys) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true)
      expect(queryClient.getQueryState(['ticket', otherTicketId])?.isInvalidated).not.toBe(true)
    } finally {
      window.removeEventListener(SERVER_LOG_REFRESH_EVENT, logRefreshSpy)
    }
  })

  it('debounces AI details invalidation when model metrics arrive', async () => {
    const ticketId = '1:T-42'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const onEvent = vi.fn<SSEHandler>()
    renderHook(() => useSSE({ ticketId, onEvent }))

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    await act(async () => {
      MockEventSource.instances[0]!.emit('ai_metrics', {
        ticketId,
        phase: 'CODING',
        modelId: 'openai/gpt-5.4',
      }, '')
      MockEventSource.instances[0]!.emit('ai_metrics', {
        ticketId,
        phase: 'CODING',
        modelId: 'openai/gpt-5.4',
      }, '')
    })

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ticket-ai-details', ticketId] })
    })
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'ai_metrics' }))
  })

  it('settles a pending AI details invalidation when the ticket is left, and only once', async () => {
    const ticketId = '1:T-left'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const { unmount } = renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    await act(async () => {
      MockEventSource.instances[0]!.emit('ai_metrics', {
        ticketId,
        phase: 'CODING',
        modelId: 'openai/gpt-5.4',
      }, '')
    })

    const aiDetailsKey = { queryKey: ['ticket-ai-details', ticketId] }
    // Still inside the debounce window: the refresh is owed but has not been paid yet.
    expect(invalidateSpy).not.toHaveBeenCalledWith(aiDetailsKey)

    await act(async () => {
      unmount()
    })

    // Leaving pays it immediately rather than dropping it. Cancelling would be a real loss: the
    // details query holds its data for 30s, so returning inside that window would show the metrics
    // from before the event.
    const callsAfterUnmount = invalidateSpy.mock.calls.filter(
      ([arg]) => JSON.stringify(arg) === JSON.stringify(aiDetailsKey),
    ).length
    expect(callsAfterUnmount).toBe(1)

    // The debounce timer lives in module scope, so it outlives the hook that scheduled it. Waiting
    // past the delay is the only way to tell from outside that the handle was cleared and no second
    // invalidation is queued against a ticket nobody is looking at any more.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })

    const callsAfterDelay = invalidateSpy.mock.calls.filter(
      ([arg]) => JSON.stringify(arg) === JSON.stringify(aiDetailsKey),
    ).length
    expect(callsAfterDelay).toBe(1)
  })

  it('drops a pending AI details invalidation when the ticket is deleted', async () => {
    const ticketId = '1:T-deleted-ai-details'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    await act(async () => {
      MockEventSource.instances[0]!.emit('ai_metrics', {
        ticketId,
        phase: 'CODING',
        modelId: 'openai/gpt-5.4',
      }, '')
    })

    const aiDetailsKey = { queryKey: ['ticket-ai-details', ticketId] }
    expect(invalidateSpy).not.toHaveBeenCalledWith(aiDetailsKey)

    clearTicketPersistentState(ticketId)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })

    expect(invalidateSpy).not.toHaveBeenCalledWith(aiDetailsKey)
  })

  it('tracks reconnecting state when the live stream drops', async () => {
    const ticketId = '1:T-42'
    const { result } = renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
      expect(result.current.connectionState).toBe('connecting')
    })

    const source = MockEventSource.instances[0]!

    await act(async () => {
      source.emitOpen()
    })

    await waitFor(() => {
      expect(result.current.connectionState).toBe('connected')
    })

    await act(async () => {
      source.emitTransportError()
    })

    await waitFor(() => {
      expect(result.current.connectionState).toBe('reconnecting')
    })
  })

  it('reconciles ticket caches immediately when the SSE transport errors', async () => {
    const ticketId = '1:T-42'
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
    })

    const source = MockEventSource.instances[0]!

    await act(async () => {
      source.emitTransportError()
    })

    await waitFor(() => {
      expect(source.closed).toBe(true)
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ticket', ticketId] })
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tickets'] })
    })
  })

  it('probes the session once per failed connection and re-arms after a real open', async () => {
    const ticketId = '1:T-probe-wiring'
    const probeFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }))
    const { unmount } = renderHook(() => useSSE({ ticketId }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    vi.useFakeTimers()
    try {
      const first = MockEventSource.instances[0]!
      await act(async () => {
        first.emitTransportError()
        first.emitTransportError()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(probeFetch).toHaveBeenCalledTimes(1)
      expect(isSignedOut()).toBe(false)

      await act(async () => { await vi.advanceTimersByTimeAsync(SSE_RECONNECT_DELAY_MS) })
      const second = MockEventSource.instances[1]!
      await act(async () => {
        second.emitOpen()
        second.emitTransportError()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(probeFetch).toHaveBeenCalledTimes(2)
      expect(isSignedOut()).toBe(false)
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it('releases a hung probe before the next connection asks again', async () => {
    const ticketId = '1:T-probe-timeout'
    let firstSignal: AbortSignal | undefined
    const probeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      if (!firstSignal) {
        firstSignal = init?.signal ?? undefined
        return new Promise<Response>((_, reject) => {
          firstSignal?.addEventListener('abort', () => reject(firstSignal?.reason), { once: true })
        })
      }
      return Promise.resolve(new Response(null, { status: 200 }))
    })
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((timeoutMs) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('The operation timed out', 'TimeoutError')), timeoutMs)
      return controller.signal
    })
    const { unmount } = renderHook(() => useSSE({ ticketId }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))

    vi.useFakeTimers()
    try {
      await act(async () => {
        MockEventSource.instances[0]!.emitTransportError()
        await vi.advanceTimersByTimeAsync(BACKEND_HEALTH_TIMEOUT_MS)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(firstSignal?.aborted).toBe(true)
      expect(MockEventSource.instances).toHaveLength(2)

      await act(async () => {
        MockEventSource.instances[1]!.emitOpen()
        MockEventSource.instances[1]!.emitTransportError()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(probeFetch).toHaveBeenCalledTimes(2)
      expect(isSignedOut()).toBe(false)
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it('ignores a transport error from the stream a ticket switch left behind', async () => {
    const { rerender, result } = renderHook(
      ({ ticketId }: { ticketId: string }) => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }),
      { initialProps: { ticketId: '1:T-42' } },
    )
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))
    const abandoned = MockEventSource.instances[0]!

    rerender({ ticketId: '1:T-43' })
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(2))
    const current = MockEventSource.instances[1]!
    expect(abandoned.closed).toBe(true)

    await act(async () => { current.emitOpen() })
    await waitFor(() => expect(result.current.connectionState).toBe('connected'))

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    await act(async () => {
      abandoned.emitTransportErrorAfterClose()
    })

    // Unguarded, the abandoned stream's handler nulls the ref holding the live one,
    // invalidates whichever ticket is on screen now, drops the UI into reconnecting and
    // schedules a reconnect for a connection nobody asked for.
    expect(result.current.connectionState).toBe('connected')
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['ticket', '1:T-43'] })
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tickets'] })
    expect(current.closed).toBe(false)
  })

  it('ignores a message from the stream a ticket switch left behind', async () => {
    const onEvent = vi.fn<SSEHandler>()
    const { rerender, result } = renderHook(
      ({ ticketId }: { ticketId: string }) => useSSE({ ticketId, onEvent }),
      { initialProps: { ticketId: '1:T-42' } },
    )
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))
    const abandoned = MockEventSource.instances[0]!

    rerender({ ticketId: '1:T-43' })
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(2))
    onEvent.mockClear()

    await act(async () => {
      abandoned.emitAfterClose('progress', { ticketId: '1:T-42', content: 'from the old stream' }, '99')
    })

    // The resume cursor is per hook, not per connection: taking an id from the stream
    // that was left behind makes the ticket now on screen resume from an event number
    // belonging to a different ticket, skipping everything before it.
    expect(result.current.lastEventIdRef.current).toBe('0')
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('fences a cleared cursor from the active and reissued ticket streams', async () => {
    const ticketId = '1:T-reissued'
    renderHook(() => useSSE({ ticketId, onEvent: vi.fn<SSEHandler>() }))
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))
    const oldSource = MockEventSource.instances[0]!

    await act(async () => {
      oldSource.emit('progress', { ticketId, content: 'old' }, '12')
    })
    expect(localStorage.getItem(getTicketSseLastEventIdStorageKey(ticketId))).toBe('12')

    clearTicketPersistentState(ticketId)
    expect(oldSource.closed).toBe(true)
    expect(localStorage.getItem(getTicketSseLastEventIdStorageKey(ticketId))).toBeNull()

    oldSource.emitAfterClose('progress', { ticketId, content: 'late old event' }, '99')
    expect(localStorage.getItem(getTicketSseLastEventIdStorageKey(ticketId))).toBeNull()

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(2))
    expect(MockEventSource.instances[1]!.url).not.toContain('lastEventId=')
  })

  it('opens no stream when the hook unmounts before its queued connect runs', async () => {
    const queued: Array<() => void> = []
    const queueSpy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) => {
      queued.push(callback)
    })

    const { unmount } = renderHook(() => useSSE({ ticketId: '1:T-42', onEvent: vi.fn<SSEHandler>() }))
    expect(queued.length).toBeGreaterThan(0)

    unmount()
    queueSpy.mockRestore()

    // The connect is queued as a microtask, so it can run after the cleanup meant to
    // stop it — and it mints its own token first thing, so the token check alone always
    // lets it through and opens a stream nobody will close.
    await act(async () => {
      for (const callback of queued) callback()
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })

    expect(MockEventSource.instances).toHaveLength(0)
  })
})
