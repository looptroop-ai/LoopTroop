import type { ReactNode } from 'react'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createJsonResponse, createTestQueryClient } from '@/test/renderHelpers'
import { rememberTicketUiStateRevision } from '@/lib/ticketUiStateRevision'
import { useBatchSubmit } from '../useBatchSubmit'
import type { PersistedInterviewBatch } from '@shared/interviewSession'

/**
 * The cross-ticket surfaces are covered end-to-end in `src/__tests__/ticketSwitchIsolation.test.tsx`
 * by remounting the dashboard per ticket. These tests are the half a remount cannot prove: the
 * restore gate, and what the hook does when its `ticketId` changes underneath it. Both have to hold
 * on their own, because they are the last line of defence if the remount is ever removed.
 */

const SCOPE = 'interview-drafts'
const BATCH_KEY = 'prom4:0:1'

function makeUiStatePayload(overrides: Record<string, unknown> = {}) {
  return {
    scope: SCOPE,
    exists: true,
    data: null,
    updatedAt: '2026-08-30T10:00:00.000Z',
    revision: 3,
    clientRevision: null,
    ...overrides,
  }
}

function renderBatchSubmit(ticketId: string, queryClient: QueryClient) {
  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
  return renderHook(({ id }: { id: string }) => useBatchSubmit(id), {
    wrapper,
    initialProps: { id: ticketId },
  })
}

function uiStatePuts(fetchSpy: { mock: { calls: unknown[][] } }) {
  return fetchSpy.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === 'PUT')
}

let queryClient: QueryClient

beforeEach(() => {
  // Debounces and the tests' waits for them run on a clock that advances itself.
  vi.useFakeTimers()
  vi.setTimerTickMode('nextTimerAsync')
  queryClient = createTestQueryClient()
})

afterEach(() => {
  queryClient.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('useBatchSubmit draft restore', () => {
  it('restores nothing when the payload belongs to another ticket, and leaves autosave off', async () => {
    // A payload for ticket A sitting under ticket B's query key, with B's own request still in
    // flight — which is precisely the window the gate exists for. It cannot come from
    // `fetchTicketUIState`, which stamps the id it requested; it is what a future change that
    // reuses data across keys (`placeholderData`, a shared cache entry) would hand the hook.
    queryClient.setQueryData(['ticket-ui-state', '1:T-B', SCOPE], makeUiStatePayload({
      ticketId: '1:T-A',
      data: { draftAnswers: { [BATCH_KEY]: { q1: "ticket A's answer" } }, skippedQuestions: {}, selectedOptions: {} },
    }))
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if ((init as RequestInit | undefined)?.method === 'PUT') {
        return createJsonResponse({ success: true, conflict: false, scope: SCOPE, updatedAt: null, revision: 4, clientRevision: 3 })
      }
      if (String(input).includes('/ui-state')) return new Promise<Response>(() => {})
      throw new Error(`Unhandled fetch: ${String(input)}`)
    })

    const { result } = renderBatchSubmit('1:T-B', queryClient)

    // Waiting out the restore frame: the restore runs in a `requestAnimationFrame`, so an immediate
    // assertion would pass even if the gate were missing.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })

    expect(result.current.draftAnswers).toEqual({})
    // Failing closed is the deliberate half: an unidentifiable payload leaves autosave off rather
    // than letting it overwrite whatever is on disk for this ticket.
    expect(result.current.autosaveState).toBe('pending')

    act(() => {
      result.current.handleBatchAnswer(BATCH_KEY, 'q1', 'typed on B')
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450))
    })
    expect(uiStatePuts(fetchSpy)).toHaveLength(0)
  })

  it('keeps an answer typed before the saved drafts arrive, and then saves it', async () => {
    // The window between opening a ticket and its ui-state resolving is real typing time. An
    // unconditional assignment of the persisted collections would wipe it.
    let releaseUiState: (() => void) | null = null
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if ((init as RequestInit | undefined)?.method === 'PUT') {
        return createJsonResponse({ success: true, conflict: false, scope: SCOPE, updatedAt: null, revision: 4, clientRevision: 3 })
      }
      if (url.includes('/ui-state')) {
        return new Promise((resolve) => {
          releaseUiState = () => resolve(new Response(
            JSON.stringify(makeUiStatePayload({ exists: false, data: null })),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ))
        })
      }
      throw new Error(`Unhandled fetch: ${url}`)
    })

    const { result } = renderBatchSubmit('1:T-early', queryClient)

    await waitFor(() => expect(releaseUiState).not.toBeNull())
    act(() => {
      result.current.handleBatchAnswer(BATCH_KEY, 'q1', 'typed while loading')
    })
    expect(result.current.draftAnswers).toEqual({ [BATCH_KEY]: { q1: 'typed while loading' } })

    await act(async () => {
      releaseUiState?.()
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })

    expect(result.current.draftAnswers).toEqual({ [BATCH_KEY]: { q1: 'typed while loading' } })

    // And it is treated as unsaved, not as the restored baseline, so the debounce stores it.
    await waitFor(() => {
      const puts = uiStatePuts(fetchSpy)
      expect(puts).toHaveLength(1)
      expect(String(puts[0]?.[1] && (puts[0][1] as RequestInit).body)).toContain('typed while loading')
    }, { timeout: 2000 })
  })

  it('empties the in-memory draft maps when the ticket changes', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse(makeUiStatePayload({ exists: false, data: null })))

    const { result, rerender } = renderBatchSubmit('1:T-A', queryClient)

    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })
    act(() => {
      result.current.handleBatchAnswer(BATCH_KEY, 'q1', "ticket A's answer")
      result.current.handleSkipQuestion(BATCH_KEY, 'q2')
      result.current.handleSkipReasonChange(BATCH_KEY, 'q2', 'not applicable to A')
      result.current.handleOptionToggle(BATCH_KEY, 'q3', 'opt-1', true)
    })
    expect(result.current.draftAnswers[BATCH_KEY]?.q1).toBe("ticket A's answer")

    rerender({ id: '1:T-B' })

    // The batch key carries no ticket id, so two tickets at the same interview position share it.
    // `handleSubmitBatch` posts these maps directly, without waiting for a restore — anything left
    // here would be submitted as the new ticket's answers.
    expect(result.current.draftAnswers).toEqual({})
    expect(result.current.skippedQuestions).toEqual({})
    expect(result.current.batchSelectedOptions).toEqual({})
    expect(result.current.batchSkipReasons).toEqual({})
  })

  it('flushes a draft that is still inside the debounce when the ticket is left', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse(makeUiStatePayload({ exists: false, data: null })))

    const { result, unmount } = renderBatchSubmit('1:T-flush', queryClient)

    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })
    await waitFor(() => expect(result.current.autosaveState).toBe('saved'))

    act(() => {
      result.current.handleBatchAnswer(BATCH_KEY, 'q1', 'typed just before switching')
    })

    // Well inside the 350ms debounce: nothing has been written yet.
    expect(uiStatePuts(fetchSpy)).toHaveLength(0)

    unmount()

    const puts = uiStatePuts(fetchSpy)
    expect(puts).toHaveLength(1)
    expect(String(puts[0]?.[0])).toBe(`/api/tickets/${encodeURIComponent('1:T-flush')}/ui-state`)
    expect(String(puts[0]?.[1] && (puts[0][1] as RequestInit).body)).toContain('typed just before switching')
    expect(queryClient.getQueryData<{ data?: unknown }>(['ticket-ui-state', '1:T-flush', SCOPE])?.data)
      .toMatchObject({ draftAnswers: { [BATCH_KEY]: { q1: 'typed just before switching' } } })
  })

  it('keeps a rejected unmount flush draft dirty after an immediate remount', async () => {
    let rejectFlush: ((reason?: unknown) => void) | undefined
    let reads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      if ((init as RequestInit | undefined)?.method === 'PUT') {
        return new Promise<Response>((_resolve, reject) => { rejectFlush = reject })
      }
      if (++reads === 1) return createJsonResponse(makeUiStatePayload({ exists: false, data: null }))
      return new Promise<Response>(() => {})
    })

    const first = renderBatchSubmit('1:T-rejected-flush', queryClient)
    await waitFor(() => expect(first.result.current.autosaveState).toBe('saved'))
    act(() => first.result.current.handleBatchAnswer(BATCH_KEY, 'q1', 'unsaved latest'))
    first.unmount()

    const second = renderBatchSubmit('1:T-rejected-flush', queryClient)
    await waitFor(() => expect(second.result.current.draftAnswers[BATCH_KEY]?.q1).toBe('unsaved latest'))

    await act(async () => {
      rejectFlush?.(new Error('keepalive too large'))
      await Promise.resolve()
    })

    expect(second.result.current.draftAnswers[BATCH_KEY]?.q1).toBe('unsaved latest')
    expect(second.result.current.autosaveState).not.toBe('saved')
    second.unmount()
  })

  describe('after another tab saved a newer draft', () => {
    const otherTab = { draftAnswers: { [BATCH_KEY]: { q1: 'other tab' } }, skippedQuestions: {}, selectedOptions: {}, skipReasons: {} }

    /** The server's compare-and-set, with the other tab's save already in it when this tab first writes. */
    async function renderIntoConflict(ticketId: string, isOtherTabFirst = true) {
      const row = { data: null as unknown, revision: 0 }
      const respond = (conflict: boolean) => new Response(JSON.stringify({
        conflict, scope: SCOPE, exists: row.data !== null, data: row.data, updatedAt: null, revision: row.revision, clientRevision: row.revision,
      }), { status: conflict ? 409 : 200, headers: { 'Content-Type': 'application/json' } })
      const posted: unknown[] = []
      let holdPut: Promise<void> | null = null
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        if (init?.method === 'POST') {
          posted.push(JSON.parse(String(init.body)))
          return new Response(JSON.stringify({ accepted: true }), { status: 200 })
        }
        if (init?.method !== 'PUT') return respond(false)
        const body = JSON.parse(String(init.body)) as { data: unknown; expectedRevision: number }
        const conflict = body.expectedRevision !== row.revision
        if (!conflict) Object.assign(row, { data: body.data, revision: row.revision + 1 })
        const response = respond(conflict)
        await holdPut
        return response
      })
      const view = renderBatchSubmit(ticketId, queryClient)
      await waitFor(() => expect(view.result.current.autosaveState).toBe('saved'))
      if (isOtherTabFirst) Object.assign(row, { data: otherTab, revision: 1 })
      return { ...view, row, posted, holdPuts: (until: Promise<void> | null) => { holdPut = until } }
    }

    const type = (view: { result: { current: ReturnType<typeof useBatchSubmit> } }, value: string, key = BATCH_KEY) =>
      act(() => { view.result.current.handleBatchAnswer(key, 'q1', value) })
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)) })
    const announceBatch = (ticketId: string, batchNumber: number) => act(() => {
      window.dispatchEvent(new CustomEvent('looptroop:interview-batch', { detail: {
        type: 'interview_batch',
        ticketId,
        batch: {
          questions: [], progress: { current: 1, total: 2 }, isComplete: false, isFinalFreeForm: false,
          aiCommentary: '', batchNumber, source: 'prom4', roundNumber: 0,
        },
      } }))
    })

    it('does not overwrite it when the page stays open after its leave-time save was refused', async () => {
      const view = await renderIntoConflict('1:T-conflict-stay')
      type(view, 'mine')
      act(() => { window.dispatchEvent(new Event('beforeunload')) })
      await waitFor(() => expect(view.result.current.autosaveState).toBe('conflict'))
      type(view, 'mine, continued')
      await settle()
      expect(view.row.data).toEqual(otherTab)
    })

    it('is not mistaken for one when both leave events fire and the page stays open', async () => {
      const view = await renderIntoConflict('1:T-own-leave', false)
      type(view, 'mine')
      act(() => {
        window.dispatchEvent(new Event('beforeunload'))
        window.dispatchEvent(new Event('pagehide'))
      })
      await settle()
      type(view, 'mine, continued')
      await settle()
      expect(view.row.data).toMatchObject({ draftAnswers: { [BATCH_KEY]: { q1: 'mine, continued' } } })
      expect(view.result.current.autosaveState).toBe('saved')
    })

    it('does not overwrite it on the next keystroke, and keeps the typed answer on screen', async () => {
      const view = await renderIntoConflict('1:T-conflict-type')
      type(view, 'mine')
      await waitFor(() => expect(view.result.current.autosaveState).toBe('conflict'))

      type(view, 'mine, longer')
      await settle()

      expect(view.row.data).toEqual(otherTab)
      expect(view.result.current.autosaveState).toBe('conflict')
      expect(view.result.current.draftAnswers[BATCH_KEY]?.q1).toBe('mine, longer')
    })

    it('does not overwrite it with a save queued behind the refused one', async () => {
      const view = await renderIntoConflict('1:T-conflict-queued')
      let release!: () => void
      view.holdPuts(new Promise<void>((resolve) => { release = resolve }))
      type(view, 'mine')
      await settle()
      type(view, 'mine, longer')
      await settle()

      await act(async () => { release() })
      await waitFor(() => expect(view.result.current.autosaveState).toBe('conflict'))
      await settle()

      expect(view.row.data).toEqual(otherTab)
    })

    it('does not overwrite it when the view is left', async () => {
      const view = await renderIntoConflict('1:T-conflict-leave')
      type(view, 'mine')
      await waitFor(() => expect(view.result.current.autosaveState).toBe('conflict'))

      view.unmount()
      await settle()

      expect(view.row.data).toEqual(otherTab)
    })

    it('still submits, and saves again once a new batch arrives', async () => {
      const ticketId = '1:T-conflict-batch'
      const view = await renderIntoConflict(ticketId)
      type(view, 'mine')
      await waitFor(() => expect(view.result.current.autosaveState).toBe('conflict'))

      // The same batch sent again is not a new one.
      announceBatch(ticketId, 1)
      await settle()
      expect(view.result.current.autosaveState).toBe('conflict')

      await act(async () => {
        await view.result.current.handleSubmitBatch(
          { batchNumber: 1 } as PersistedInterviewBatch, BATCH_KEY, { q1: 'mine' },
        )
      })
      expect(view.posted).toEqual([expect.objectContaining({ batchNumber: 1, answers: { q1: 'mine' } })])

      announceBatch(ticketId, 2)
      type(view, 'second batch', 'prom4:0:2')
      await waitFor(() => expect(view.row.data).toMatchObject({ draftAnswers: { 'prom4:0:2': { q1: 'second batch' } } }))
      await waitFor(() => expect(view.result.current.autosaveState).toBe('saved'))
    })

    it('saves again when the new batch was fetched rather than announced', async () => {
      const view = await renderIntoConflict('1:T-conflict-fetched')
      type(view, 'mine')
      await waitFor(() => expect(view.result.current.autosaveState).toBe('conflict'))

      type(view, 'second batch', 'prom4:0:2')

      await waitFor(() => expect(view.row.data).toMatchObject({ draftAnswers: { 'prom4:0:2': { q1: 'second batch' } } }))
    })

    it('does not carry over to another ticket', async () => {
      const view = await renderIntoConflict('1:T-conflict-from')
      type(view, 'mine')
      await waitFor(() => expect(view.result.current.autosaveState).toBe('conflict'))

      Object.assign(view.row, { data: null, revision: 0 })
      view.rerender({ id: '1:T-conflict-to' })
      await waitFor(() => expect(view.result.current.autosaveState).toBe('saved'))
      type(view, 'on the other ticket')

      await waitFor(() => expect(view.row.data).toMatchObject({ draftAnswers: { [BATCH_KEY]: { q1: 'on the other ticket' } } }))
    })
  })

  describe('returning with a cached draft', () => {
    const draft = (answer: string) => ({ draftAnswers: { [BATCH_KEY]: { q1: answer } }, skippedQuestions: {}, selectedOptions: {}, skipReasons: {} })
    const settle = (ms = 450) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })
    const typeAnswer = (view: ReturnType<typeof renderBatchSubmit>, value: string) =>
      act(() => { view.result.current.handleBatchAnswer(BATCH_KEY, 'q1', value) })
    const answer = (view: ReturnType<typeof renderBatchSubmit>) => view.result.current.draftAnswers[BATCH_KEY]?.q1

    /** The cache holds revision 1, the server revision 2 from another tab, and reads wait for `finishRead`. */
    function returnToView(ticketId: string, cacheMeta: object = {}) {
      const row = { data: draft('other tab') as unknown, revision: 2 }
      let answerRead!: (response: Response | PromiseLike<Response>) => void
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        if (init?.method !== 'PUT') return new Promise<Response>((resolve) => { answerRead = resolve })
        const body = JSON.parse(String(init.body)) as { data: unknown; expectedRevision: number }
        const conflict = body.expectedRevision !== row.revision
        if (!conflict) Object.assign(row, { data: body.data, revision: row.revision + 1 })
        return Response.json({ ...makeUiStatePayload(row), conflict }, { status: conflict ? 409 : 200 })
      })
      queryClient.setQueryData(['ticket-ui-state', ticketId, SCOPE], {
        ...makeUiStatePayload({ data: draft('cached'), revision: 1 }), ticketId, ...cacheMeta,
      }, { updatedAt: 1 })
      rememberTicketUiStateRevision(ticketId, SCOPE, 1)
      const view = renderBatchSubmit(ticketId, queryClient)
      return {
        view,
        row,
        finishRead: () => act(async () => { answerRead(Response.json(makeUiStatePayload(row))) }),
        failRead: () => act(async () => { answerRead(Promise.reject(new TypeError('offline'))) }),
      }
    }

    it('shows the newer draft the read brings, and saves on top of that one', async () => {
      const { view, row, finishRead } = returnToView('1:T-return')
      await finishRead()
      await waitFor(() => expect(answer(view)).toBe('other tab'))
      typeAnswer(view, 'other tab, continued')
      await settle()
      expect(row).toEqual({ data: draft('other tab, continued'), revision: 3 })
    })

    it('replaces a cached draft that was already on screen', async () => {
      const { view, row, finishRead } = returnToView('1:T-return-late')
      await waitFor(() => expect(answer(view)).toBe('cached'))
      await finishRead()
      await waitFor(() => expect(answer(view)).toBe('other tab'))
      await settle()
      expect(row).toEqual({ data: draft('other tab'), revision: 2 })
    })

    it('reports a conflict instead of saving over the newer draft what was typed on the cached one', async () => {
      const { view, row, finishRead } = returnToView('1:T-return-typed')
      await waitFor(() => expect(answer(view)).toBe('cached'))
      typeAnswer(view, 'cached, continued')
      await finishRead()
      await waitFor(() => expect(view.result.current.autosaveState).toBe('conflict'))
      await settle()
      view.unmount()
      await settle(20)
      expect(row).toEqual({ data: draft('other tab'), revision: 2 })
      expect(answer(view)).toBe('cached, continued')
    })

    it('shows the cached draft while the read hangs and after it fails, and keeps saving', async () => {
      const { view, row, failRead } = returnToView('1:T-return-fail')
      row.revision = 1
      await waitFor(() => expect(answer(view)).toBe('cached'))
      typeAnswer(view, 'typed while waiting')
      await settle()
      expect(row.data).toEqual(draft('typed while waiting'))
      await failRead()
      await settle(20)
      expect(answer(view)).toBe('typed while waiting')
      expect(view.result.current.autosaveState).toBe('saved')
    })

    it('does not take its own save, seen by the read first, for a newer draft', async () => {
      const { view, row, finishRead } = returnToView('1:T-return-own')
      row.revision = 1
      await waitFor(() => expect(answer(view)).toBe('cached'))
      let releasePut!: () => void
      const server = vi.mocked(globalThis.fetch).getMockImplementation()!
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
        const response = await server(input, init)
        if (init?.method === 'PUT') await new Promise<void>((resolve) => { releasePut = resolve })
        return response
      })
      typeAnswer(view, 'mine')
      await settle()
      typeAnswer(view, 'mine, continued')
      await finishRead()
      await settle(20)
      expect(answer(view)).toBe('mine, continued')
      expect(view.result.current.autosaveState).not.toBe('conflict')
      await act(async () => { releasePut() })
      await settle()
      expect(row.data).toEqual(draft('mine, continued'))
      await act(async () => { releasePut() })
    })

    it.each(['flushPending', 'flushFailed'])('keeps a draft with %s over the one the read brings', async (flag) => {
      const { view, finishRead } = returnToView(`1:T-return-${flag}`, { [flag]: true })
      await waitFor(() => expect(answer(view)).toBe('cached'))
      await finishRead()
      await settle(20)
      expect(answer(view)).toBe('cached')
    })

    it('leaves typed answers alone on a later background read', async () => {
      const { view, row, finishRead } = returnToView('1:T-return-refetch')
      await finishRead()
      await waitFor(() => expect(answer(view)).toBe('other tab'))
      typeAnswer(view, 'typed')
      await settle()
      expect(row.data).toEqual(draft('typed'))
      typeAnswer(view, 'typed more')
      act(() => { void queryClient.refetchQueries({ queryKey: ['ticket-ui-state', '1:T-return-refetch', SCOPE] }) })
      await finishRead()
      await settle()
      expect(answer(view)).toBe('typed more')
      expect(row.data).toEqual(draft('typed more'))
    })

    it.each([
      ['what was typed stays and is not saved over it', true],
      ['an untouched view takes it over', false],
    ])('when a later read finds a newer draft: %s', async (_label, isTyping) => {
      const ticketId = `1:T-later-${isTyping}`
      const { view, row, finishRead } = returnToView(ticketId)
      await finishRead()
      await waitFor(() => expect(answer(view)).toBe('other tab'))

      Object.assign(row, { data: draft('other tab, newer'), revision: 3 })
      act(() => { void queryClient.refetchQueries({ queryKey: ['ticket-ui-state', ticketId, SCOPE] }) })
      if (isTyping) typeAnswer(view, 'mine')
      await finishRead()
      await settle(20)
      await settle()

      expect(row).toEqual({ data: draft('other tab, newer'), revision: 3 })
      expect(answer(view)).toBe(isTyping ? 'mine' : 'other tab, newer')
      expect(view.result.current.autosaveState).toBe(isTyping ? 'conflict' : 'saved')
      if (isTyping) return
      typeAnswer(view, 'mine, on top')
      await settle()
      expect(row.data).toEqual(draft('mine, on top'))
    })

    describe('typing before the saved answers arrive', () => {
      const saved = {
        draftAnswers: { [BATCH_KEY]: { q1: 'saved one' } },
        skippedQuestions: { [BATCH_KEY]: ['q3'] },
        selectedOptions: { [BATCH_KEY]: { q4: ['a'] } },
        skipReasons: { [BATCH_KEY]: { q3: 'later' } },
      }

      function openWithoutCache(ticketId: string) {
        const setup = returnToView(ticketId)
        setup.view.unmount()
        queryClient.clear()
        Object.assign(setup.row, { data: saved, revision: 1 })
        return { ...setup, view: renderBatchSubmit(ticketId, queryClient) }
      }

      it('keeps both, and saves them together', async () => {
        const { view, row, finishRead } = openWithoutCache('1:T-early-merge')
        act(() => {
          view.result.current.handleBatchAnswer(BATCH_KEY, 'q2', 'typed two')
          view.result.current.handleSkipQuestion(BATCH_KEY, 'q5')
          view.result.current.handleOptionToggle(BATCH_KEY, 'q6', 'b', true)
        })
        await finishRead()
        await waitFor(() => expect(view.result.current.draftAnswers[BATCH_KEY]).toHaveProperty('q1'))
        await settle()
        expect(row.data).toEqual({
          draftAnswers: { [BATCH_KEY]: { q1: 'saved one', q2: 'typed two', q5: '' } },
          skippedQuestions: { [BATCH_KEY]: ['q3', 'q5'] },
          selectedOptions: { [BATCH_KEY]: { q4: ['a'], q6: ['b'] } },
          skipReasons: { [BATCH_KEY]: { q3: 'later' } },
        })
      })

      it('does not save over a stored answer the question did not show yet', async () => {
        const { view, row, finishRead } = openWithoutCache('1:T-early-same')
        typeAnswer(view, 'typed one')
        await finishRead()
        await waitFor(() => expect(view.result.current.autosaveState).toBe('conflict'))
        await settle()
        expect(answer(view)).toBe('typed one')
        expect(view.result.current.skippedQuestions[BATCH_KEY]).toEqual(new Set(['q3']))
        expect(view.result.current.autosaveState).toBe('conflict')
        expect(row).toEqual({ data: saved, revision: 1 })
      })
    })
  })

  it('blocks a same-tick skip while a batch submit is still in flight', async () => {
    const batch: PersistedInterviewBatch = {
      questions: [{ id: 'Q01', question: 'Why?', phase: 'Foundation', source: 'compiled' }],
      progress: { current: 1, total: 1 },
      isComplete: false,
      isFinalFreeForm: false,
      aiCommentary: '',
      batchNumber: 1,
      source: 'prom4',
    }
    let releaseSubmit: (() => void) | undefined
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.includes('/ui-state')) return Promise.resolve(createJsonResponse(makeUiStatePayload({ exists: false, data: null })))
      if (url.endsWith('/answer-batch')) {
        return new Promise((resolve) => {
          releaseSubmit = () => resolve(createJsonResponse({ accepted: true }))
        })
      }
      if (url.endsWith('/skip')) return Promise.resolve(createJsonResponse({ ticketId: '1:T-guard', status: 'WAITING_INTERVIEW_APPROVAL' }))
      throw new Error(`Unhandled fetch: ${url} ${(init as RequestInit | undefined)?.method ?? ''}`)
    })

    const { result } = renderBatchSubmit('1:T-guard', queryClient)
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })

    let submitPromise: Promise<void> | undefined
    act(() => {
      submitPromise = result.current.handleSubmitBatch(batch, BATCH_KEY, { Q01: 'An answer.' })
      void result.current.handleConfirmSkipAll(batch, BATCH_KEY, { Q01: 'An answer.' })
    })

    await waitFor(() => {
      expect(fetchSpy.mock.calls.filter(([input]) => String(input).endsWith('/answer-batch'))).toHaveLength(1)
    })
    expect(fetchSpy.mock.calls.filter(([input]) => String(input).endsWith('/skip'))).toHaveLength(0)

    await act(async () => {
      releaseSubmit?.()
      await submitPromise
    })
  })
})
