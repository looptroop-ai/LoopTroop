import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRef } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import {
  flushTicketUiStateSnapshot,
  useApprovalDraftRestore,
  useApprovalEditMode,
  useDebouncedApprovalUiState,
  UI_STATE_FLUSH_ERROR_EVENT,
} from '../approvalHooks'
import { createTestQueryClient } from '@/test/renderHelpers'

interface HarnessProps {
  snapshot: { value: string }
  saveUiState: (input: { ticketId: string; scope: string; data: { value: string } }) => Promise<unknown>
  queryClient?: QueryClient
}

function useHarness({ snapshot, saveUiState, queryClient }: HarnessProps) {
  const lastSavedSnapshotRef = useRef('')

  const autosave = useDebouncedApprovalUiState({
    enabled: true,
    snapshot,
    ticketId: '1:T-42',
    scope: 'approval_prd',
    saveUiState,
    lastSavedSnapshotRef,
    queryClient,
    delayMs: 10,
  })

  return { lastSavedSnapshotRef, autosave }
}

describe('useDebouncedApprovalUiState', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('marks a draft snapshot as saved only after the save succeeds', async () => {
    vi.useFakeTimers()
    const saveUiState = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ success: true })

    try {
      const { result, rerender } = renderHook(
        (props: HarnessProps) => useHarness(props),
        { initialProps: { snapshot: { value: 'first' }, saveUiState } },
      )

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
        await Promise.resolve()
      })

      expect(saveUiState).toHaveBeenCalledTimes(1)
      expect(result.current.lastSavedSnapshotRef.current).toBe('')
      expect(result.current.autosave.state).toBe('error')

      rerender({ snapshot: { value: 'second' }, saveUiState })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
        await Promise.resolve()
      })

      expect(result.current.lastSavedSnapshotRef.current).toBe(JSON.stringify({ value: 'second' }))
      expect(result.current.autosave.state).toBe('saved')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('reports acknowledged timestamps and conflicts without marking the local snapshot saved', async () => {
    vi.useFakeTimers()
    const updatedAt = '2026-07-20T12:00:00.000Z'
    const saveUiState = vi.fn()
      .mockResolvedValueOnce({ conflict: false, updatedAt })
      .mockResolvedValueOnce({ conflict: true, updatedAt: '2026-07-20T12:01:00.000Z' })

    try {
      const { result, rerender } = renderHook(
        (props: HarnessProps) => useHarness(props),
        { initialProps: { snapshot: { value: 'first' }, saveUiState } },
      )

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })

      expect(result.current.autosave.state).toBe('saved')
      expect(result.current.autosave.lastSavedAt?.toISOString()).toBe(updatedAt)

      rerender({ snapshot: { value: 'second' }, saveUiState })
      expect(result.current.autosave.state).toBe('pending')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })

      expect(result.current.autosave.state).toBe('conflict')
      expect(result.current.lastSavedSnapshotRef.current).toBe(JSON.stringify({ value: 'first' }))
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  describe('after another tab stored a newer draft', () => {
    const fetchSpy = vi.fn()
    beforeEach(() => {
      vi.useFakeTimers()
      fetchSpy.mockReset().mockResolvedValue(new Response('{}'))
      vi.stubGlobal('fetch', fetchSpy)
    })
    afterEach(() => {
      vi.clearAllTimers()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })
    const advance = () => act(async () => { await vi.advanceTimersByTimeAsync(20) })

    async function conflictedHarness() {
      const saveUiState = vi.fn().mockResolvedValueOnce({ conflict: true, revision: 2 }).mockResolvedValue({ conflict: false })
      const hook = renderHook((props: HarnessProps) => useHarness(props), { initialProps: { snapshot: { value: 'mine' }, saveUiState } })
      await advance()
      expect(hook.result.current.autosave.state).toBe('conflict')
      return { hook, saveUiState }
    }

    it('does not overwrite it with the next keystroke', async () => {
      const { hook, saveUiState } = await conflictedHarness()
      hook.rerender({ snapshot: { value: 'mine, continued' }, saveUiState })
      await advance()
      expect(saveUiState).toHaveBeenCalledTimes(1)
      expect(hook.result.current.autosave.state).toBe('conflict')
    })

    it('does not overwrite it when the pane closes or the page is left', async () => {
      const { hook } = await conflictedHarness()
      act(() => { window.dispatchEvent(new Event('pagehide')) })
      hook.unmount()
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('does not overwrite it when the page stays open after its leave-time save was refused', async () => {
      const saveUiState = vi.fn().mockResolvedValue({ conflict: false })
      const { result, rerender } = renderHook((props: HarnessProps) => useHarness(props), { initialProps: { snapshot: { value: 'mine' }, saveUiState } })
      act(() => {
        window.dispatchEvent(new CustomEvent(UI_STATE_FLUSH_ERROR_EVENT, { detail: { ticketId: '1:T-42', scope: 'approval_prd', conflict: true } }))
      })
      expect(result.current.autosave.state).toBe('conflict')
      rerender({ snapshot: { value: 'mine, continued' }, saveUiState })
      await advance()
      expect(saveUiState).not.toHaveBeenCalled()
    })

    it('saves again once the conflict is cleared', async () => {
      const { hook, saveUiState } = await conflictedHarness()
      act(() => hook.result.current.autosave.clearConflict())
      hook.rerender({ snapshot: { value: 'saved to the file' }, saveUiState })
      await advance()
      expect(saveUiState).toHaveBeenCalledTimes(2)
      expect(hook.result.current.autosave.state).toBe('saved')
    })

    it('holds back text typed before the refusal arrived', async () => {
      let answer!: (value: unknown) => void
      const saveUiState = vi.fn().mockReturnValueOnce(new Promise((resolve) => { answer = resolve })).mockResolvedValue({ conflict: false })
      const hook = renderHook((props: HarnessProps) => useHarness(props), { initialProps: { snapshot: { value: 'mine' }, saveUiState } })
      await advance()
      hook.rerender({ snapshot: { value: 'typed during the save' }, saveUiState })
      await advance()
      await act(async () => { answer({ conflict: true, revision: 2 }) })
      await advance()
      expect(saveUiState).toHaveBeenCalledTimes(1)
      expect(hook.result.current.autosave.state).toBe('conflict')
    })
  })

  it('sends text typed during a save after that save is confirmed', async () => {
    vi.useFakeTimers()
    try {
      let answer!: (value: unknown) => void
      const saveUiState = vi.fn().mockReturnValueOnce(new Promise((resolve) => { answer = resolve })).mockResolvedValue({ conflict: false })
      const hook = renderHook((props: HarnessProps) => useHarness(props), { initialProps: { snapshot: { value: 'first' }, saveUiState } })
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      hook.rerender({ snapshot: { value: 'second' }, saveUiState })
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      await act(async () => { answer({ conflict: false }) })
      expect(saveUiState).toHaveBeenLastCalledWith(expect.objectContaining({ data: { value: 'second' } }))
      expect(hook.result.current.autosave.state).toBe('saved')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('remains saving until the in-flight request is acknowledged', async () => {
    vi.useFakeTimers()
    let resolveSave: ((value: unknown) => void) | undefined
    const saveUiState = vi.fn(() => new Promise((resolve) => {
      resolveSave = resolve
    }))

    try {
      const { result } = renderHook(
        (props: HarnessProps) => useHarness(props),
        { initialProps: { snapshot: { value: 'delayed' }, saveUiState } },
      )

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(result.current.autosave.state).toBe('saving')
      expect(result.current.lastSavedSnapshotRef.current).toBe('')

      await act(async () => {
        resolveSave?.({ conflict: false, updatedAt: '2026-07-20T12:00:00.000Z' })
        await Promise.resolve()
      })
      expect(result.current.autosave.state).toBe('saved')
      expect(result.current.lastSavedSnapshotRef.current).toBe(JSON.stringify({ value: 'delayed' }))
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('flushes the latest unsaved snapshot on pagehide with a keepalive request', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    const saveUiState = vi.fn().mockResolvedValue({ success: true })

    renderHook(
      (props: HarnessProps) => useHarness(props),
      { initialProps: { snapshot: { value: 'leaving' }, saveUiState } },
    )

    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] ?? []
    expect(url).toBe(`/api/tickets/${encodeURIComponent('1:T-42')}/ui-state`)
    expect(init).toMatchObject({
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
    })
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({
      scope: 'approval_prd',
      data: { value: 'leaving' },
      expectedRevision: expect.any(Number),
      actionId: expect.any(String),
    })
  })

  it('flushes the latest unsaved snapshot once when the hook unmounts', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    const saveUiState = vi.fn().mockResolvedValue({ success: true })
    const hook = renderHook(
      (props: HarnessProps) => useHarness(props),
      { initialProps: { snapshot: { value: 'leaving' }, saveUiState } },
    )

    hook.unmount()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps the latest flushed draft in the restoring cache when responses finish out of order', async () => {
    const queryClient = createTestQueryClient()
    const first = { value: 'first' }
    const second = { value: 'second' }
    let resolveFirst: ((response: Response) => void) | undefined
    let resolveSecond: ((response: Response) => void) | undefined
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))

    expect(flushTicketUiStateSnapshot('1:T-42', 'approval_prd', first, { queryClient })).toBe(true)
    expect(flushTicketUiStateSnapshot('1:T-42', 'approval_prd', second, { queryClient })).toBe(true)

    await act(async () => {
      resolveSecond?.(new Response(JSON.stringify({ conflict: false, revision: 5, updatedAt: '2026-09-17T10:00:00.000Z' })))
      await Promise.resolve()
    })
    await act(async () => {
      resolveFirst?.(new Response(JSON.stringify({ conflict: false, revision: 4, updatedAt: '2026-09-17T09:59:00.000Z' })))
      await Promise.resolve()
    })

    expect(queryClient.getQueryData<{ data?: unknown }>(['ticket-ui-state', '1:T-42', 'approval_prd'])?.data).toEqual(second)
  })

  it('does not let an older response body overwrite a newer flush after json resolves', async () => {
    const queryClient = createTestQueryClient()
    let releaseOldBody: ((value: unknown) => void) | undefined
    const oldBody = new Promise((resolve) => { releaseOldBody = resolve })
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, json: () => oldBody } as Response)
      .mockResolvedValueOnce(new Response(JSON.stringify({ revision: 9, conflict: false })))

    flushTicketUiStateSnapshot('1:T-body-order', 'approval_prd', { value: 'old' }, { queryClient })
    await act(async () => { await Promise.resolve() })
    flushTicketUiStateSnapshot('1:T-body-order', 'approval_prd', { value: 'new' }, { queryClient })
    await act(async () => { await Promise.resolve() })
    await act(async () => {
      releaseOldBody?.({ revision: 8, conflict: false })
      await Promise.resolve()
    })

    expect(queryClient.getQueryData<{ data?: unknown; revision?: number }>(['ticket-ui-state', '1:T-body-order', 'approval_prd'])).toMatchObject({
      data: { value: 'new' },
      revision: 9,
    })
  })

  it('does not acknowledge a flushed snapshot after a later local edit', async () => {
    vi.useFakeTimers()
    try {
      const queryClient = createTestQueryClient()
      let releaseBody!: (value: unknown) => void
      const oldBody = new Promise(resolve => { releaseBody = resolve })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: () => oldBody,
      } as Response)
      const saveUiState = vi.fn().mockResolvedValue({ success: true })
      const hook = renderHook(
        (props: HarnessProps) => useHarness(props),
        { initialProps: { snapshot: { value: 'first' }, saveUiState, queryClient } },
      )

      act(() => window.dispatchEvent(new Event('pagehide')))
      hook.rerender({ snapshot: { value: 'later' }, saveUiState, queryClient })

      await act(async () => {
        releaseBody({ conflict: false, revision: 8 })
        await Promise.resolve()
      })

      expect(saveUiState).not.toHaveBeenCalled()
      expect(hook.result.current.lastSavedSnapshotRef.current).toBe('')
      expect(hook.result.current.autosave.state).toBe('pending')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })

      expect(saveUiState).toHaveBeenCalledExactlyOnceWith({
        ticketId: '1:T-42',
        scope: 'approval_prd',
        data: { value: 'later' },
      })
      expect(hook.result.current.lastSavedSnapshotRef.current).toBe(JSON.stringify({ value: 'later' }))
      expect(hook.result.current.autosave.state).toBe('saved')
      hook.unmount()
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('reports a keepalive failure through the autosave error channel', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('keepalive body is too large'))
    const errors: unknown[] = []
    const listener = (event: Event) => errors.push((event as CustomEvent).detail)
    window.addEventListener('looptroop:ui-state-flush-error', listener)
    try {
      expect(flushTicketUiStateSnapshot('1:T-42', 'approval_prd', { value: 'large' })).toBe(true)
      await act(async () => { await Promise.resolve() })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(errors).toEqual([{
        ticketId: '1:T-42',
        scope: 'approval_prd',
        message: 'The latest draft could not be saved while leaving the ticket.',
        writeGeneration: expect.any(Number),
      }])
    } finally {
      window.removeEventListener('looptroop:ui-state-flush-error', listener)
    }
  })
})

interface RestoreHarnessProps {
  document: { id: string } | null
  // Required, like the hook's own option: a harness default would restore the
  // "ready unless told otherwise" reading the hook deliberately dropped.
  ready: boolean
  persisted: { tab: string } | undefined
  restore: (persisted: { tab: string } | undefined, document: { id: string }) => unknown
}

function useRestoreHarness({ document, ready, persisted, restore }: RestoreHarnessProps) {
  const restoredDraftRef = useRef(false)
  const lastSavedSnapshotRef = useRef('')

  useApprovalDraftRestore({
    document,
    ready,
    persisted,
    restoredDraftRef,
    lastSavedSnapshotRef,
    restore,
  })

  return { restoredDraftRef, lastSavedSnapshotRef }
}

describe('useApprovalDraftRestore', () => {
  const DOCUMENT = { id: 'doc-1' }

  it('restores once, from the persisted state, and records the baseline snapshot', () => {
    const restore = vi.fn(() => ({ tab: 'yaml' }))
    const { result, rerender } = renderHook(
      (props: RestoreHarnessProps) => useRestoreHarness(props),
      { initialProps: { document: DOCUMENT, ready: true, persisted: { tab: 'yaml' }, restore } },
    )

    expect(restore).toHaveBeenCalledTimes(1)
    expect(restore).toHaveBeenCalledWith({ tab: 'yaml' }, DOCUMENT)
    expect(result.current.restoredDraftRef.current).toBe(true)
    expect(result.current.lastSavedSnapshotRef.current).toBe(JSON.stringify({ tab: 'yaml' }))

    rerender({ document: DOCUMENT, ready: true, persisted: { tab: 'structured' }, restore })
    expect(restore).toHaveBeenCalledTimes(1)
  })

  /**
   * Restoring before the document arrives would write a snapshot of empty state
   * and then mark the pane restored, so the real document would never reach the
   * editors — and the autosave would treat the first render as a user edit.
   */
  it('waits for the document', () => {
    const restore = vi.fn(() => ({ tab: 'structured' }))
    const { result, rerender } = renderHook(
      (props: RestoreHarnessProps) => useRestoreHarness(props),
      { initialProps: { document: null as { id: string } | null, ready: true, persisted: undefined, restore } },
    )

    expect(restore).not.toHaveBeenCalled()
    expect(result.current.restoredDraftRef.current).toBe(false)
    expect(result.current.lastSavedSnapshotRef.current).toBe('')

    rerender({ document: DOCUMENT, ready: true, persisted: undefined, restore })

    expect(restore).toHaveBeenCalledWith(undefined, DOCUMENT)
    expect(result.current.lastSavedSnapshotRef.current).toBe(JSON.stringify({ tab: 'structured' }))
  })

  it('waits for anything else the pane says it is waiting for', () => {
    const restore = vi.fn(() => ({ tab: 'answers' }))
    const { result, rerender } = renderHook(
      (props: RestoreHarnessProps) => useRestoreHarness(props),
      { initialProps: { document: DOCUMENT, ready: false, persisted: undefined, restore } },
    )

    expect(restore).not.toHaveBeenCalled()

    rerender({ document: DOCUMENT, ready: true, persisted: undefined, restore })

    expect(restore).toHaveBeenCalledTimes(1)
    expect(result.current.restoredDraftRef.current).toBe(true)
  })

  /**
   * The snapshot has to be in place before the pane counts as restored: the
   * autosave is enabled by that flag, and a baseline of `''` reads as a dirty
   * draft the user never typed. Recorded through refs that log their own writes,
   * because a ref assignment causes no re-render for a render body to observe.
   */
  it('writes the baseline before marking the pane restored', () => {
    const writes: string[] = []
    const restoredDraftRef = {
      _value: false,
      get current() { return this._value },
      set current(next: boolean) { writes.push('restored-flag'); this._value = next },
    }
    const lastSavedSnapshotRef = {
      _value: '',
      get current() { return this._value },
      set current(next: string) { writes.push('baseline-snapshot'); this._value = next },
    }

    renderHook(() => useApprovalDraftRestore({
      document: DOCUMENT,
      ready: true,
      persisted: undefined,
      restoredDraftRef,
      lastSavedSnapshotRef,
      restore: () => ({ tab: 'answers' }),
    }))

    expect(writes).toEqual(['baseline-snapshot', 'restored-flag'])
    expect(lastSavedSnapshotRef.current).toBe(JSON.stringify({ tab: 'answers' }))
  })

  /**
   * The drag that cost this fix. The persisted draft arrived after the document
   * already had, so the pane restored its defaults, latched `restoredDraftRef`,
   * and then discarded the real draft that landed a moment later. The latch
   * that keeps the restore one-shot is exactly what makes the timing race —
   * which is why `ready` is there: the pane only restores once it has both the
   * document and the UI state, so "persisted" is a genuine value rather than a
   * still-loading gap.
   */
  it('does not restore, then discard a draft that arrives after the document', () => {
    // Echoes what it was handed, the way a real pane's restore does: the
    // baseline snapshot is then the draft that was actually applied, so a
    // restore from the wrong input shows up in the snapshot rather than
    // hiding behind a fixed return value.
    const restore = vi.fn((draft: { tab: string } | undefined) => draft ?? { tab: 'default' })
    const { result, rerender } = renderHook(
      (props: RestoreHarnessProps) => useRestoreHarness(props),
      { initialProps: {
        document: null as { id: string } | null,
        ready: false,
        persisted: undefined as { tab: string } | undefined,
        restore,
      } },
    )

    // Document arrives before the over-debounced UI-state query settles.
    rerender({ document: DOCUMENT, ready: false, persisted: undefined, restore })
    expect(restore).not.toHaveBeenCalled()

    // The UI state resolves: the draft the user actually saved.
    rerender({ document: DOCUMENT, ready: true, persisted: { tab: 'answers' }, restore })

    expect(restore).toHaveBeenCalledTimes(1)
    expect(restore).toHaveBeenCalledWith({ tab: 'answers' }, DOCUMENT)
    expect(result.current.lastSavedSnapshotRef.current).toBe(JSON.stringify({ tab: 'answers' }))
    expect(result.current.restoredDraftRef.current).toBe(true)
  })

  /**
   * Restore is held through a ref so the one-shot effect does not re-run on
   * every render, and the ref is refreshed in an earlier effect. These two have
   * to be in that order: a render where the document arrives first, restores,
   * and only then the real restore closure (the one that reads the draft the
   * user needs) becomes available must still use the current one. If the ref
   * were updated after the restore effect, the baseline would be the default.
   */
  it('uses the current restore closure even when its identity changes before a retry', () => {
    const first = vi.fn(() => ({ tab: 'default' }))
    const current = vi.fn(() => ({ tab: 'answers' }))
    const { result, rerender } = renderHook(
      (props: RestoreHarnessProps) => useRestoreHarness(props),
      { initialProps: {
        document: null as { id: string } | null,
        ready: true,
        persisted: undefined as { tab: string } | undefined,
        restore: first,
      } },
    )

    // Document and readiness both arrive in the same render as the saved draft.
    rerender({ document: DOCUMENT, ready: true, persisted: { tab: 'answers' }, restore: current })

    expect(current).toHaveBeenCalledWith({ tab: 'answers' }, DOCUMENT)
    expect(first).not.toHaveBeenCalled()
    expect(result.current.lastSavedSnapshotRef.current).toBe(JSON.stringify({ tab: 'answers' }))
  })

  it('does not overwrite local edits when skipRestoreRef is set', () => {
    const restore = vi.fn(() => ({ tab: 'yaml' }))
    const skipRestoreRef = { current: true }
    const restoredDraftRef = { current: false }
    const lastSavedSnapshotRef = { current: '' }

    renderHook(() => useApprovalDraftRestore({
      document: DOCUMENT,
      ready: true,
      persisted: { tab: 'yaml' },
      restoredDraftRef,
      lastSavedSnapshotRef,
      skipRestoreRef,
      restore,
    }))

    expect(restore).not.toHaveBeenCalled()
    expect(restoredDraftRef.current).toBe(true)
    expect(lastSavedSnapshotRef.current).toBe('')
  })
})

describe('useApprovalEditMode', () => {
  type Tab = 'structured' | 'yaml'

  function setup(overrides: Partial<Parameters<typeof useApprovalEditMode<Tab>>[0]> = {}) {
    const calls = {
      resetDraftsFromSaved: vi.fn(),
      setIsEditMode: vi.fn(),
      setDiscardTarget: vi.fn(),
      clearDiscardTarget: vi.fn(),
      openEditor: vi.fn(),
    }
    const { result, rerender } = renderHook((props: { hasUnsavedChanges: boolean; isEditMode: boolean }) =>
      useApprovalEditMode<Tab>({
        editTab: 'structured',
        isEditMode: props.isEditMode,
        hasUnsavedChanges: props.hasUnsavedChanges,
        discardTarget: null,
        exitTab: 'structured',
        ...calls,
        ...overrides,
      }),
    { initialProps: { hasUnsavedChanges: false, isEditMode: false } })
    return { result, rerender, calls }
  }

  it('ignores a tab change to the tab already showing', () => {
    const { result, calls } = setup()
    act(() => result.current.requestTabChange('structured'))
    expect(calls.resetDraftsFromSaved).not.toHaveBeenCalled()
    expect(calls.setDiscardTarget).not.toHaveBeenCalled()
  })

  it('switches tabs directly when there is nothing to lose', () => {
    const { result, calls } = setup()
    act(() => result.current.requestTabChange('yaml'))
    expect(calls.resetDraftsFromSaved).toHaveBeenCalledWith('yaml')
    expect(calls.setDiscardTarget).not.toHaveBeenCalled()
  })

  it('asks before switching tabs away from unsaved edits', () => {
    const { result, calls } = setup({ hasUnsavedChanges: true })
    act(() => result.current.requestTabChange('yaml'))
    expect(calls.setDiscardTarget).toHaveBeenCalledWith({ type: 'switch-tab', tab: 'yaml' })
    expect(calls.resetDraftsFromSaved).not.toHaveBeenCalled()
  })

  it('opens the editor through the pane\'s own gate rather than directly', () => {
    const { result, calls } = setup({ isEditMode: false })
    act(() => result.current.handleToggleEdit())
    expect(calls.openEditor).toHaveBeenCalledTimes(1)
    expect(calls.setIsEditMode).not.toHaveBeenCalled()
  })

  it('leaves edit mode on the pane\'s exit tab', () => {
    const { result, calls } = setup({ isEditMode: true, exitTab: 'yaml' })
    act(() => result.current.handleToggleEdit())
    expect(calls.resetDraftsFromSaved).toHaveBeenCalledWith('yaml')
    expect(calls.setIsEditMode).toHaveBeenCalledWith(false)
  })

  it('asks before leaving edit mode with unsaved edits', () => {
    const { result, calls } = setup({ isEditMode: true, hasUnsavedChanges: true })
    act(() => result.current.handleToggleEdit())
    expect(calls.setDiscardTarget).toHaveBeenCalledWith({ type: 'close' })
    expect(calls.setIsEditMode).not.toHaveBeenCalled()
  })

  // `discardExitTab` exists because PrdApprovalPane's two close paths genuinely
  // disagree: toggling out resets to `structured`, confirming a discard resets
  // to `structured` or `yaml` depending on the draft. Defaulting it to
  // `exitTab` would erase that difference silently.
  it('confirms a close discard on discardExitTab, not exitTab', () => {
    const { result, calls } = setup({
      isEditMode: true,
      discardTarget: { type: 'close' },
      exitTab: 'structured',
      discardExitTab: 'yaml',
    })
    act(() => result.current.handleConfirmDiscard())
    expect(calls.clearDiscardTarget).toHaveBeenCalledTimes(1)
    expect(calls.resetDraftsFromSaved).toHaveBeenCalledWith('yaml')
    expect(calls.setIsEditMode).toHaveBeenCalledWith(false)
  })

  it('falls back to exitTab when no discardExitTab is given', () => {
    const { result, calls } = setup({ isEditMode: true, discardTarget: { type: 'close' }, exitTab: 'yaml' })
    act(() => result.current.handleConfirmDiscard())
    expect(calls.resetDraftsFromSaved).toHaveBeenCalledWith('yaml')
  })

  it('confirms a tab-switch discard on the requested tab and stays in edit mode', () => {
    const { result, calls } = setup({ isEditMode: true, discardTarget: { type: 'switch-tab', tab: 'yaml' } })
    act(() => result.current.handleConfirmDiscard())
    expect(calls.resetDraftsFromSaved).toHaveBeenCalledWith('yaml')
    expect(calls.setIsEditMode).not.toHaveBeenCalled()
  })

  it('clears the prompt and does nothing else when there is no target', () => {
    const { result, calls } = setup({ isEditMode: true, discardTarget: null })
    act(() => result.current.handleConfirmDiscard())
    expect(calls.clearDiscardTarget).toHaveBeenCalledTimes(1)
    expect(calls.resetDraftsFromSaved).not.toHaveBeenCalled()
    expect(calls.setIsEditMode).not.toHaveBeenCalled()
  })
})
