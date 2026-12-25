import type { ReactNode } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'

const rememberSpy = vi.fn()

vi.mock('@/lib/ticketUiStateRevision', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ticketUiStateRevision')>('@/lib/ticketUiStateRevision')
  return {
    ...actual,
    rememberTicketUiStateRevision: (...args: unknown[]) => {
      rememberSpy(...args)
      return (actual.rememberTicketUiStateRevision as (...a: unknown[]) => void)(...args)
    },
  }
})

const { useInterviewQuestions, useSaveTicketUIState, useTicketUIState } = await import('../useTickets')
const { flushTicketUiStateSnapshot, UI_STATE_FLUSH_ERROR_EVENT } = await import('@/components/workspace/approvalHooks')

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

afterEach(() => {
  rememberSpy.mockReset()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useTicketUIState', () => {
  it('records the revision once per fetch, not once per observer', async () => {
    // The revision used to be written inside `select`, which runs per observer
    // and again whenever its identity changes — so StrictMode's extra observer
    // alone double-wrote a module-level map that decides what
    // `expectedRevision` a later save sends.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ scope: 'approval_prd', exists: true, data: {}, updatedAt: null, revision: 4, clientRevision: null }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )))
    const { wrapper } = setup()

    const { result } = renderHook(
      () => [
        useTicketUIState('1:UI-1', 'approval_prd'),
        useTicketUIState('1:UI-1', 'approval_prd'),
      ] as const,
      { wrapper },
    )

    await waitFor(() => expect(result.current[0].isSuccess).toBe(true))
    await waitFor(() => expect(result.current[1].isSuccess).toBe(true))

    expect(rememberSpy).toHaveBeenCalledTimes(1)
    expect(rememberSpy).toHaveBeenCalledWith('1:UI-1', 'approval_prd', 4)
  })

  it('records nothing when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })))
    const { wrapper } = setup()

    const { result } = renderHook(() => useTicketUIState('1:UI-1', 'approval_prd'), { wrapper })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(rememberSpy).not.toHaveBeenCalled()
  })

  it('keeps a newer normal save in cache when an older keepalive body resolves later', async () => {
    const ticketId = '1:UI-order'
    const scope = 'approval_prd'
    let putCount = 0
    let releaseOldBody!: (value: unknown) => void
    const oldBody = new Promise(resolve => { releaseOldBody = resolve })
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putCount += 1
        if (putCount === 1) return { ok: true, json: () => oldBody } as Response
        return new Response(JSON.stringify({
          success: true,
          conflict: false,
          scope,
          exists: true,
          data: { value: 'new' },
          updatedAt: null,
          revision: 9,
          clientRevision: 9,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        scope,
        exists: true,
        data: { value: 'old' },
        updatedAt: null,
        revision: 8,
        clientRevision: 8,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchSpy)
    const { client, wrapper } = setup()

    const firstMount = renderHook(() => useTicketUIState(ticketId, scope), { wrapper })
    await waitFor(() => expect(firstMount.result.current.isSuccess).toBe(true))

    flushTicketUiStateSnapshot(ticketId, scope, { value: 'old' }, { queryClient: client })
    await act(async () => { await Promise.resolve() })
    firstMount.unmount()

    const remount = renderHook(() => useTicketUIState(ticketId, scope), { wrapper })
    await waitFor(() => expect(remount.result.current.isSuccess).toBe(true))
    expect(client.getQueryData<{ revision?: number }>(['ticket-ui-state', ticketId, scope])?.revision).toBe(8)

    const save = renderHook(() => useSaveTicketUIState(), { wrapper })
    await act(async () => {
      await save.result.current.mutateAsync({ ticketId, scope, data: { value: 'new' } })
    })
    expect(client.getQueryData<{ data?: unknown; revision?: number }>(['ticket-ui-state', ticketId, scope])).toMatchObject({
      data: { value: 'new' },
      revision: 9,
    })

    await act(async () => {
      releaseOldBody({ conflict: false, revision: 8 })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(client.getQueryData<{ data?: unknown; revision?: number }>(['ticket-ui-state', ticketId, scope])).toMatchObject({
      data: { value: 'new' },
      revision: 9,
    })

    save.unmount()
    remount.unmount()
  })

  it('keeps a save that landed while an older read was still in flight', async () => {
    const ticketId = '1:UI-race'
    const scope = 'approval_prd'
    const respond = (value: string, revision: number) => new Response(JSON.stringify({
      success: true, conflict: false, scope, exists: true, data: { value }, updatedAt: null, revision, clientRevision: revision,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    let gets = 0
    let releaseRead!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') return Promise.resolve(respond('newest', 6))
      gets += 1
      if (gets === 1) return Promise.resolve(respond('loaded', 5))
      if (gets === 2) return new Promise<Response>(resolve => { releaseRead = resolve })
      return Promise.resolve(respond('reset elsewhere', 1))
    }))
    const { client, wrapper } = setup()
    const { result } = renderHook(() => ({
      state: useTicketUIState<{ value: string }>(ticketId, scope),
      save: useSaveTicketUIState(),
    }), { wrapper })
    await waitFor(() => expect(result.current.state.data?.data?.value).toBe('loaded'))

    let refetch!: Promise<unknown>
    act(() => { refetch = result.current.state.refetch() })
    await act(async () => { await result.current.save.mutateAsync({ ticketId, scope, data: { value: 'newest' } }) })
    await act(async () => { releaseRead(respond('loaded', 5)); await refetch })
    expect(client.getQueryData(['ticket-ui-state', ticketId, scope])).toMatchObject({ data: { value: 'newest' }, revision: 6 })

    // Only a write during the read wins: a later read is the server's answer, whatever its revision.
    await act(async () => { await result.current.state.refetch() })
    expect(client.getQueryData(['ticket-ui-state', ticketId, scope])).toMatchObject({ data: { value: 'reset elsewhere' } })
  })

  it('carries failed flush provenance through an absent-state remount', async () => {
    const ticketId = '1:UI-remount'
    const scope = 'approval_prd'
    let reads = 0
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        throw new Error('keepalive body is too large')
      }
      reads += 1
      if (reads === 1) {
        return new Response(JSON.stringify({
          scope,
          exists: false,
          data: null,
          updatedAt: null,
          revision: 0,
          clientRevision: null,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        scope,
        exists: false,
        data: null,
        updatedAt: null,
        revision: 7,
        clientRevision: null,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchSpy)
    const { client, wrapper } = setup()

    const firstMount = renderHook(() => useTicketUIState(ticketId, scope), { wrapper })
    await waitFor(() => expect(firstMount.result.current.isSuccess).toBe(true))
    flushTicketUiStateSnapshot(ticketId, scope, { value: 'retained' }, { queryClient: client })
    firstMount.unmount()

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(client.getQueryData<Record<string, unknown>>(['ticket-ui-state', ticketId, scope])).toMatchObject({
      data: { value: 'retained' },
      flushPending: false,
      flushFailed: true,
    })

    const remount = renderHook(() => useTicketUIState(ticketId, scope), { wrapper })
    await waitFor(() => expect(remount.result.current.isFetching).toBe(false))
    expect(client.getQueryData<Record<string, unknown>>(['ticket-ui-state', ticketId, scope])).toMatchObject({
      data: { value: 'retained' },
      flushPending: false,
      flushFailed: true,
    })
    expect(rememberSpy).toHaveBeenLastCalledWith(ticketId, scope, 7)

    remount.unmount()
  })

  it('does not let a retained draft overwrite a newer one from another tab', async () => {
    const ticketId = '1:UI-retained-foreign'
    const scope = 'approval_prd'
    const row = { data: { value: 'base' }, revision: 1 }
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'PUT') return Response.json({ scope, exists: true, updatedAt: null, clientRevision: row.revision, ...row })
      if (init.keepalive) throw new Error('keepalive body is too large')
      const body = JSON.parse(String(init.body)) as { data: { value: string }; expectedRevision: number }
      const conflict = body.expectedRevision !== row.revision
      if (!conflict) Object.assign(row, { data: body.data, revision: row.revision + 1 })
      return Response.json({ conflict, scope, exists: true, updatedAt: null, ...row }, { status: conflict ? 409 : 200 })
    }))
    const { client, wrapper } = setup()
    const first = renderHook(() => useTicketUIState(ticketId, scope), { wrapper })
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true))
    flushTicketUiStateSnapshot(ticketId, scope, { value: 'retained' }, { queryClient: client })
    first.unmount()
    await waitFor(() => expect(client.getQueryData(['ticket-ui-state', ticketId, scope])).toMatchObject({ flushFailed: true }))
    Object.assign(row, { data: { value: 'other tab' }, revision: 2 })

    const back = renderHook(() => ({ state: useTicketUIState(ticketId, scope), save: useSaveTicketUIState() }), { wrapper })
    await waitFor(() => expect(back.result.current.state.isFetching).toBe(false))
    expect(back.result.current.state.data?.data).toEqual({ value: 'retained' })
    const saved = await act(() => back.result.current.save.mutateAsync({ ticketId, scope, data: { value: 'retained and edited' } }))

    expect(saved.conflict).toBe(true)
    expect(row.data).toEqual({ value: 'other tab' })
    back.unmount()
  })

  it('passes the predecessor revision to a queued normal save', async () => {
    const ticketId = '1:UI-queue'
    const scope = 'approval_prd'
    let releaseFirst!: (response: Response) => void
    const requestBodies: Array<{ expectedRevision: number }> = []
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestBodies.push(JSON.parse(String(init?.body)) as { expectedRevision: number })
      if (requestBodies.length === 1) {
        return new Promise<Response>((resolve) => { releaseFirst = resolve })
      }
      return new Response(JSON.stringify({ success: true, revision: 2, clientRevision: 2 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchSpy)
    const { wrapper } = setup()
    const hook = renderHook(() => useSaveTicketUIState(), { wrapper })

    let first!: Promise<unknown>
    let second!: Promise<unknown>
    act(() => {
      first = hook.result.current.mutateAsync({ ticketId, scope, data: { value: 'A' } })
    })
    await waitFor(() => expect(releaseFirst).toBeDefined())
    act(() => {
      second = hook.result.current.mutateAsync({ ticketId, scope, data: { value: 'B' } })
    })
    await act(async () => {
      releaseFirst(new Response(JSON.stringify({ success: true, revision: 1, clientRevision: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      await Promise.all([first, second])
    })

    expect(requestBodies.map(({ expectedRevision }) => expectedRevision)).toEqual([0, 1])
    hook.unmount()
  })
})

describe('a refusal caused by this tab itself', () => {
  const scope = 'approval_prd'

  /** The server's compare-and-set. `lose` drops the next answer, `hold` delays it; the write still happens. */
  function serve() {
    const row = { data: null as unknown, revision: 0 }
    const next: { lose?: boolean; hold?: Promise<void> } = {}
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { data: unknown; expectedRevision: number }
      const conflict = body.expectedRevision !== row.revision
      if (!conflict) Object.assign(row, { data: body.data, revision: row.revision + 1 })
      const response = Response.json(
        { conflict, scope, exists: true, updatedAt: null, clientRevision: row.revision, ...row },
        { status: conflict ? 409 : 200 },
      )
      const { lose, hold } = next
      delete next.lose
      delete next.hold
      await hold
      if (lose) throw new TypeError('Failed to fetch')
      return response
    }))
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useSaveTicketUIState(), { wrapper })
    return {
      row,
      next,
      save: (ticketId: string, value: string) => act(() => result.current.mutateAsync({ ticketId, scope, data: { value } })),
      flush: async (ticketId: string, value: string) => {
        flushTicketUiStateSnapshot(ticketId, scope, { value }, { queryClient: client })
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
      },
      cached: (ticketId: string) => client.getQueryData(['ticket-ui-state', ticketId, scope]),
    }
  }

  it('saves again after the answer to a stored save was lost', async () => {
    const server = serve()
    server.next.lose = true
    await expect(server.save('1:OWN-lost', 'one')).rejects.toThrow('Failed to fetch')
    expect((await server.save('1:OWN-lost', 'two')).conflict).toBe(false)
    expect((await server.save('1:OWN-lost', 'three')).conflict).toBe(false)
    expect(server.row).toEqual({ data: { value: 'three' }, revision: 3 })
  })

  it('still reports a conflict when another tab wrote after the lost answer', async () => {
    const server = serve()
    server.next.lose = true
    await expect(server.save('1:OWN-other', 'one')).rejects.toThrow('Failed to fetch')
    Object.assign(server.row, { data: { value: 'other tab' }, revision: 2 })
    expect((await server.save('1:OWN-other', 'two')).conflict).toBe(true)
    expect(server.row.data).toEqual({ value: 'other tab' })
  })

  it('keeps the text flushed while an older save was running', async () => {
    const server = serve()
    let release!: () => void
    server.next.hold = new Promise(resolve => { release = resolve })
    const running = server.save('1:OWN-leave', 'first')
    await waitFor(() => expect(server.row.revision).toBe(1))
    await server.flush('1:OWN-leave', 'first and latest')
    release()
    await running
    expect(server.cached('1:OWN-leave')).toMatchObject({ data: { value: 'first and latest' }, flushFailed: true })
    expect((await server.save('1:OWN-leave', 'first and latest')).conflict).toBe(false)
    expect(server.row.data).toEqual({ value: 'first and latest' })
  })

  it('counts a second flush of the same text as saved', async () => {
    const server = serve()
    server.next.lose = true
    await server.flush('1:OWN-twice', 'text')
    const onError = vi.fn()
    window.addEventListener(UI_STATE_FLUSH_ERROR_EVENT, onError)
    await server.flush('1:OWN-twice', 'text')
    window.removeEventListener(UI_STATE_FLUSH_ERROR_EVENT, onError)
    expect(onError).not.toHaveBeenCalled()
    expect(server.cached('1:OWN-twice')).toMatchObject({ data: { value: 'text' }, flushPending: false, flushFailed: false })
    expect(server.row.revision).toBe(1)
  })

  it('does not put an older save over a flush the server already holds', async () => {
    const server = serve()
    // The save is overtaken on the wire: the flush was sent after it and stored before it.
    const fetchServer = globalThis.fetch
    let arrive!: () => void
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.keepalive) await new Promise<void>(resolve => { arrive = resolve })
      return fetchServer(input, init)
    }))
    const { wrapper } = setup()
    const { result } = renderHook(() => useSaveTicketUIState(), { wrapper })
    const older = result.current.mutateAsync({ ticketId: '1:OWN-order', scope, data: { value: 'older' } })
    await waitFor(() => expect(arrive).toBeDefined())
    await server.flush('1:OWN-order', 'newer')
    await act(async () => { arrive(); expect((await older).conflict).toBe(false) })
    expect(server.row).toEqual({ data: { value: 'newer' }, revision: 1 })
  })
})

describe('useInterviewQuestions', () => {
  it('defaults to enabled when there is a ticket', async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchSpy)
    const { wrapper } = setup()

    renderHook(() => useInterviewQuestions('1:UI-1'), { wrapper })

    await waitFor(() => expect(fetchSpy).toHaveBeenCalled())
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('/api/tickets/1%3AUI-1/interview')
  })

  it('stays off when the caller says it does not want an interview', async () => {
    // The read-only approval view renders PRD and bead attempts too, and the
    // interview endpoint says nothing about either.
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const { wrapper } = setup()

    const { result } = renderHook(() => useInterviewQuestions('1:UI-1', { enabled: false }), { wrapper })

    expect(result.current.fetchStatus).toBe('idle')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('stays off without a ticket', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const { wrapper } = setup()

    renderHook(() => useInterviewQuestions(''), { wrapper })

    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
