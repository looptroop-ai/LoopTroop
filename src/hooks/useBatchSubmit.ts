import { useCallback, useState, useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  isCurrentTicketUiStateWrite,
  useSubmitBatch,
  useSkipInterview,
  useTicketUIState,
  useSaveTicketUIState,
} from '@/hooks/useTickets'
import { flushTicketUiStateSnapshot, UI_STATE_FLUSH_ERROR_EVENT } from '@/components/workspace/approvalHooks'
import {
  getTicketUiStateRevision,
  holdTicketUiStateRevision,
  rememberTicketUiStateRevision,
} from '@/lib/ticketUiStateRevision'
import { INTERVIEW_BATCH_EVENT, parseInterviewBatchEventDetail } from '@/lib/interviewBatchEvents'
import type { PersistedInterviewBatch } from '@shared/interviewSession'
import type { AutosaveStatusState } from '@/components/workspace/AutosaveStatus'

const INTERVIEW_DRAFTS_SCOPE = 'interview-drafts'
const DRAFT_SAVE_DEBOUNCE_MS = 350

export interface PersistedInterviewDrafts {
  draftAnswers: Record<string, Record<string, string>>
  skippedQuestions: Record<string, string[]>
  selectedOptions: Record<string, Record<string, string[]>>
  /**
   * Batch key → question id → reason. Autosaved with the rest of the draft, so a
   * reason typed before a reload is still there after it.
   */
  skipReasons?: Record<string, Record<string, string>>
}

interface UiStateFlushCacheMeta {
  flushPending?: boolean
  flushFailed?: boolean
}

function serializeSkipped(map: Record<string, Set<string>>): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const [key, set] of Object.entries(map)) {
    result[key] = [...set]
  }
  return result
}

function deserializeSkipped(map: Record<string, string[]>): Record<string, Set<string>> {
  const result: Record<string, Set<string>> = {}
  for (const [key, arr] of Object.entries(map)) {
    result[key] = new Set(arr)
  }
  return result
}

function removeSkippedSelectedOptions(
  selectedOptions: Record<string, Record<string, string[]>>,
  skippedMap: Record<string, Set<string>>,
): Record<string, Record<string, string[]>> {
  const result: Record<string, Record<string, string[]>> = {}

  for (const [batchKey, batchOptions] of Object.entries(selectedOptions)) {
    const skippedQuestionIds = skippedMap[batchKey]
    if (!skippedQuestionIds || skippedQuestionIds.size === 0) {
      result[batchKey] = batchOptions
      continue
    }

    const filteredBatchOptions = Object.fromEntries(
      Object.entries(batchOptions).filter(([questionId]) => !skippedQuestionIds.has(questionId)),
    )
    result[batchKey] = filteredBatchOptions
  }

  return result
}

/** The saved answers, except for the questions already edited on screen. */
function keepEdited<T>(
  saved: Record<string, Record<string, T>> | undefined,
  current: Record<string, Record<string, T>>,
  edited: Map<string, Set<string>>,
): Record<string, Record<string, T>> | undefined {
  if (!saved || edited.size === 0) return saved
  const result = { ...saved }
  for (const [batchKey, questionIds] of edited) {
    result[batchKey] = {
      ...Object.fromEntries(Object.entries(saved[batchKey] ?? {}).filter(([id]) => !questionIds.has(id))),
      ...current[batchKey],
    }
  }
  return result
}

export function getBatchKey(batch: PersistedInterviewBatch | null | undefined) {
  if (!batch) return null
  return [batch.source, batch.roundNumber ?? 0, batch.batchNumber].join(':')
}

/**
 * Empty a draft map without forcing a re-render when it is already empty. Deliberately not
 * `setX({})`: that allocates a new object every time, so the reset below would re-render on every
 * mount as well as on the ticket changes it is there for.
 */
function clearMap<T extends Record<string, unknown>>(current: T): T {
  return Object.keys(current).length === 0 ? current : ({} as T)
}

export function useBatchSubmit(ticketId: string) {
  const queryClient = useQueryClient()
  const { mutateAsync: submitBatchMutation, isPending: isSubmitting } = useSubmitBatch()
  const { mutateAsync: skipInterviewMutation, isPending: isSkipping } = useSkipInterview()
  const actionInFlightRef = useRef(false)
  const { data: persistedDrafts } = useTicketUIState<PersistedInterviewDrafts>(ticketId, INTERVIEW_DRAFTS_SCOPE)
  const { mutateAsync: saveUiState } = useSaveTicketUIState()

  const [draftAnswers, setDraftAnswers] = useState<Record<string, Record<string, string>>>({})
  const [skippedQuestions, setSkippedQuestions] = useState<Record<string, Set<string>>>({})
  const [batchSelectedOptions, setBatchSelectedOptions] = useState<Record<string, Record<string, string[]>>>({})
  const [batchSkipReasons, setBatchSkipReasons] = useState<Record<string, Record<string, string>>>({})
  const [submittedBatchKey, setSubmittedBatchKey] = useState<string | null>(null)
  const [sseBatch, setSseBatch] = useState<PersistedInterviewBatch | null>(null)
  const [processingError, setProcessingError] = useState<string | null>(null)
  const [draftsRestoreTick, setDraftsRestoreTick] = useState(0)
  const [autosaveState, setAutosaveState] = useState<AutosaveStatusState>('pending')
  const [lastAutosavedAt, setLastAutosavedAt] = useState<Date | null>(null)

  const restoredDraftRef = useRef(false)
  const lastSavedSnapshotRef = useRef('')
  const latestDraftSnapshotRef = useRef<{
    serialized: string
    snapshot: PersistedInterviewDrafts
  } | null>(null)
  /** Questions edited before the saved drafts arrived, as batch key → question ids. */
  const editedBeforeRestoreRef = useRef(new Map<string, Set<string>>())
  const ticketIdRef = useRef(ticketId)
  /** The batch last typed in or announced. */
  const activeBatchKeyRef = useRef<string | null>(null)
  /**
   * Set while another tab holds a newer draft, naming the batch it happened on (null when that is
   * not known yet). The refusal also taught this tab the newer revision, so any further save would
   * be accepted and overwrite that draft.
   */
  const conflictRef = useRef<{ batchKey: string | null } | null>(null)

  const enterConflict = useCallback(() => {
    conflictRef.current = { batchKey: activeBatchKeyRef.current }
    setAutosaveState('conflict')
  }, [])

  /** A conflict ends with its batch: the draft being protected was for questions already answered. */
  const noteEdit = useCallback((batchKey: string, questionId: string) => {
    if (!restoredDraftRef.current) {
      const edited = editedBeforeRestoreRef.current
      edited.set(batchKey, (edited.get(batchKey) ?? new Set()).add(questionId))
    }
    activeBatchKeyRef.current = batchKey
    const conflict = conflictRef.current
    if (!conflict) return
    if (conflict.batchKey === null) conflict.batchKey = batchKey
    else if (conflict.batchKey !== batchKey) conflictRef.current = null
  }, [])

  useEffect(() => {
    ticketIdRef.current = ticketId
    activeBatchKeyRef.current = null
    conflictRef.current = null
    restoredDraftRef.current = false
    lastSavedSnapshotRef.current = ''
    latestDraftSnapshotRef.current = null
    editedBeforeRestoreRef.current = new Map()
    // The in-memory maps are keyed by source/round/batch with no ticket in the key, so two tickets
    // sitting at the same interview position share a key. Emptying them here is what stops a submit
    // on the newly opened ticket from posting the previous ticket's answers — `handleSubmitBatch`
    // and `handleConfirmSkipAll` read these maps directly, without waiting for a restore. It is
    // also what makes the "keep what is on screen" fallback in the restore effect below safe.
    // App.tsx remounts the dashboard per ticket so each ticket already gets a fresh hook; this
    // keeps the guarantee from depending on that.
    setDraftAnswers(clearMap)
    setSkippedQuestions(clearMap)
    setBatchSelectedOptions(clearMap)
    setBatchSkipReasons(clearMap)
    setAutosaveState('pending')
    setLastAutosavedAt(null)
  }, [ticketId])

  useEffect(() => {
    const reportFlushError = (event: Event) => {
      const detail = (event as CustomEvent<{ ticketId?: string; scope?: string; writeGeneration?: number; conflict?: boolean }>).detail
      if (detail?.ticketId !== ticketId || detail.scope !== INTERVIEW_DRAFTS_SCOPE) return
      if (typeof detail.writeGeneration === 'number'
        && !isCurrentTicketUiStateWrite(ticketId, INTERVIEW_DRAFTS_SCOPE, detail.writeGeneration)) return
      // A keepalive flush can finish after the component that started it has
      // unmounted. Do not let a remount treat its optimistic cache entry as a
      // confirmed baseline; leave the draft available for the normal retry.
      lastSavedSnapshotRef.current = ''
      if (detail.conflict) enterConflict()
      else setAutosaveState('error')
    }
    window.addEventListener(UI_STATE_FLUSH_ERROR_EVENT, reportFlushError)
    return () => window.removeEventListener(UI_STATE_FLUSH_ERROR_EVENT, reportFlushError)
  }, [enterConflict, ticketId])

  useEffect(() => holdTicketUiStateRevision(ticketId, INTERVIEW_DRAFTS_SCOPE), [ticketId])

  // Restore persisted drafts once on mount / ticket change, and again when a later read finds a newer
  // draft from another tab.
  useEffect(() => {
    if (!persistedDrafts) return
    // Only ever restore this ticket's own payload. The dashboard is remounted per ticket, but a
    // payload held from the previous ticket while the new query is still in flight would otherwise
    // be applied here and then autosaved onto the ticket now on screen.
    //
    // This fails closed on purpose: an unstamped payload restores nothing, so `restoredDraftRef`
    // stays false and autosave stays off rather than saving over whatever is on disk. Every payload
    // that reaches here through `fetchTicketUIState` carries the id of the ticket it was requested
    // for, so the only way to trip that is to hand the hook a payload from somewhere else.
    if (persistedDrafts.ticketId !== ticketId) return
    const isNewerDraft = restoredDraftRef.current
    if (isNewerDraft && (conflictRef.current
      || !(persistedDrafts.revision > getTicketUiStateRevision(ticketId, INTERVIEW_DRAFTS_SCOPE)))) return

    const persisted = persistedDrafts.data
    const flushMeta = persistedDrafts as typeof persistedDrafts & UiStateFlushCacheMeta
    const flushPending = flushMeta.flushPending === true
    const flushFailed = flushMeta.flushFailed === true
    const frame = requestAnimationFrame(() => {
      rememberTicketUiStateRevision(ticketId, INTERVIEW_DRAFTS_SCOPE, persistedDrafts.revision)
      // Unsaved text stays on screen and must not be saved over the newer draft.
      if (isNewerDraft && latestDraftSnapshotRef.current?.serialized !== lastSavedSnapshotRef.current) {
        enterConflict()
        return
      }
      const edited = editedBeforeRestoreRef.current
      editedBeforeRestoreRef.current = new Map()
      const persistedSkippedQuestions = persisted?.skippedQuestions
        ? deserializeSkipped(persisted.skippedQuestions)
        : {}
      // An absent collection means "nothing saved for this ticket", so keep what is on screen: the
      // ticket change above emptied these maps, which leaves only answers the user has typed on
      // this ticket while the query was still in flight. The baseline snapshot below still records
      // what is actually on disk, so that typing reads as unsaved and the next autosave stores it.
      setDraftAnswers((current) => keepEdited(persisted?.draftAnswers, current, edited) ?? current)
      setSkippedQuestions((current) => {
        if (!persisted?.skippedQuestions) return current
        const next = { ...persistedSkippedQuestions }
        for (const [batchKey, questionIds] of edited) {
          next[batchKey] = new Set([...(next[batchKey] ?? [])].filter((id) => !questionIds.has(id)))
          for (const id of current[batchKey] ?? []) next[batchKey].add(id)
        }
        return next
      })
      setBatchSelectedOptions((current) =>
        persisted?.selectedOptions
          ? keepEdited(removeSkippedSelectedOptions(persisted.selectedOptions, persistedSkippedQuestions), current, edited) ?? current
          : current,
      )
      setBatchSkipReasons((current) => keepEdited(persisted?.skipReasons, current, edited) ?? current)

      const snapshot: PersistedInterviewDrafts = {
        draftAnswers: persisted?.draftAnswers ?? {},
        skippedQuestions: persisted?.skippedQuestions ?? {},
        selectedOptions: persisted?.selectedOptions
          ? removeSkippedSelectedOptions(persisted.selectedOptions, persistedSkippedQuestions)
          : {},
        skipReasons: persisted?.skipReasons ?? {},
      }
      lastSavedSnapshotRef.current = flushPending || flushFailed ? '' : JSON.stringify(snapshot)
      latestDraftSnapshotRef.current = {
        serialized: JSON.stringify(snapshot),
        snapshot,
      }
      restoredDraftRef.current = true
      setLastAutosavedAt(persistedDrafts.updatedAt ? new Date(persistedDrafts.updatedAt) : null)
      setAutosaveState(flushFailed ? 'error' : flushPending ? 'saving' : 'saved')
      setDraftsRestoreTick((current) => current + 1)
      // The question looked empty while it was edited, so the edit must not be saved over its stored answer.
      const isStored = (batchKey: string, id: string) => Boolean(
        snapshot.draftAnswers[batchKey]?.[id]?.trim()
        || snapshot.selectedOptions[batchKey]?.[id]?.length
        || snapshot.skippedQuestions[batchKey]?.includes(id),
      )
      if ([...edited].some(([batchKey, ids]) => [...ids].some((id) => isStored(batchKey, id)))) enterConflict()
    })
    return () => cancelAnimationFrame(frame)
  }, [enterConflict, persistedDrafts, ticketId])

  // Interview batch events forwarded from the ticket stream.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = parseInterviewBatchEventDetail((event as CustomEvent<unknown>).detail)
      if (!detail || detail.ticketId !== ticketId) return

      if (detail.type === 'interview_batch') {
        const batchKey = getBatchKey(detail.batch)
        activeBatchKeyRef.current = batchKey
        if (conflictRef.current && conflictRef.current.batchKey !== batchKey) {
          conflictRef.current = null
          setDraftsRestoreTick((current) => current + 1)
        }
        setSseBatch(detail.batch)
        setSubmittedBatchKey(null)
        setProcessingError(null)
        return
      }

      if (detail.type === 'interview_error') {
        setProcessingError(detail.error || 'Failed to process interview batch')
      }
    }

    window.addEventListener(INTERVIEW_BATCH_EVENT, handler)
    return () => window.removeEventListener(INTERVIEW_BATCH_EVENT, handler)
  }, [ticketId])

  // Auto-save drafts with debounce
  useEffect(() => {
    if (!restoredDraftRef.current) return

    const snapshot: PersistedInterviewDrafts = {
      draftAnswers,
      skippedQuestions: serializeSkipped(skippedQuestions),
      selectedOptions: batchSelectedOptions,
      skipReasons: batchSkipReasons,
    }
    const serialized = JSON.stringify(snapshot)
    latestDraftSnapshotRef.current = { serialized, snapshot }
    if (conflictRef.current) {
      setAutosaveState('conflict')
      return
    }
    if (serialized === lastSavedSnapshotRef.current) {
      setAutosaveState('saved')
      return
    }
    setAutosaveState('pending')

    let canceled = false
    const timer = window.setTimeout(() => {
      if (conflictRef.current) return
      if (!canceled) setAutosaveState('saving')
      void saveUiState({
        ticketId,
        scope: INTERVIEW_DRAFTS_SCOPE,
        data: snapshot,
      }).then((saved) => {
        if (saved.conflict) {
          // Even when typing has moved on since: the next save is the one that would overwrite.
          if (ticketIdRef.current === ticketId) enterConflict()
          return
        }
        if (canceled || latestDraftSnapshotRef.current?.serialized !== serialized) return
        lastSavedSnapshotRef.current = serialized
        if (saved.updatedAt) setLastAutosavedAt(new Date(saved.updatedAt))
        setAutosaveState('saved')
      }).catch(() => {
        if (!canceled && latestDraftSnapshotRef.current?.serialized === serialized) setAutosaveState('error')
      })
    }, DRAFT_SAVE_DEBOUNCE_MS)

    return () => {
      canceled = true
      window.clearTimeout(timer)
    }
  }, [draftAnswers, skippedQuestions, batchSelectedOptions, batchSkipReasons, draftsRestoreTick, enterConflict, saveUiState, ticketId])

  useEffect(() => {
    const flushLatest = () => {
      const latest = latestDraftSnapshotRef.current
      if (!restoredDraftRef.current || conflictRef.current || !latest || latest.serialized === lastSavedSnapshotRef.current) return
      flushTicketUiStateSnapshot(ticketId, INTERVIEW_DRAFTS_SCOPE, latest.snapshot, { queryClient })
    }

    window.addEventListener('pagehide', flushLatest)
    window.addEventListener('beforeunload', flushLatest)
    return () => {
      window.removeEventListener('pagehide', flushLatest)
      window.removeEventListener('beforeunload', flushLatest)
      // Leaving the ticket cancels the 350ms autosave debounce mid-flight, so an answer typed just
      // before the switch would otherwise be dropped with no save and no warning. Flushing here
      // stores it against the ticket it was typed on — `ticketId` is the one this effect captured,
      // not the one now on screen.
      flushLatest()
    }
  }, [queryClient, ticketId])

  const clearSkipReason = useCallback((currentBatchKey: string, questionId: string) => {
    setBatchSkipReasons((current) => {
      const batchReasons = current[currentBatchKey]
      if (!batchReasons || !(questionId in batchReasons)) return current
      const nextBatchReasons = { ...batchReasons }
      delete nextBatchReasons[questionId]
      return { ...current, [currentBatchKey]: nextBatchReasons }
    })
  }, [])

  const handleBatchAnswer = useCallback((currentBatchKey: string | null, questionId: string, value: string) => {
    if (!currentBatchKey) return
    noteEdit(currentBatchKey, questionId)
    setDraftAnswers((current) => ({
      ...current,
      [currentBatchKey]: {
        ...(current[currentBatchKey] ?? {}),
        [questionId]: value,
      },
    }))
    if (value.trim()) {
      setSkippedQuestions((current) => {
        const prev = current[currentBatchKey]
        if (!prev?.has(questionId)) return current
        const next = new Set(prev)
        next.delete(questionId)
        return { ...current, [currentBatchKey]: next }
      })
      clearSkipReason(currentBatchKey, questionId)
    }
  }, [clearSkipReason, noteEdit])

  const handleSkipQuestion = useCallback((currentBatchKey: string | null, questionId: string) => {
    if (!currentBatchKey) return
    noteEdit(currentBatchKey, questionId)
    setDraftAnswers((current) => ({
      ...current,
      [currentBatchKey]: {
        ...(current[currentBatchKey] ?? {}),
        [questionId]: '',
      },
    }))
    setSkippedQuestions((current) => {
      const prev = current[currentBatchKey] ?? new Set<string>()
      const next = new Set(prev)
      next.add(questionId)
      return { ...current, [currentBatchKey]: next }
    })
    setBatchSelectedOptions((current) => {
      const batchOpts = current[currentBatchKey]
      if (!batchOpts || !(questionId in batchOpts)) return current

      const nextBatchOpts = { ...batchOpts }
      delete nextBatchOpts[questionId]

      return {
        ...current,
        [currentBatchKey]: nextBatchOpts,
      }
    })
  }, [noteEdit])

  const handleSkipReasonChange = useCallback((currentBatchKey: string | null, questionId: string, reason: string) => {
    if (!currentBatchKey) return
    noteEdit(currentBatchKey, questionId)
    setBatchSkipReasons((current) => ({
      ...current,
      [currentBatchKey]: {
        ...(current[currentBatchKey] ?? {}),
        [questionId]: reason,
      },
    }))
  }, [noteEdit])

  const handleUnskipQuestion = useCallback((currentBatchKey: string | null, questionId: string) => {
    if (!currentBatchKey) return
    noteEdit(currentBatchKey, questionId)
    setSkippedQuestions((current) => {
      const prev = current[currentBatchKey]
      if (!prev?.has(questionId)) return current
      const next = new Set(prev)
      next.delete(questionId)
      return { ...current, [currentBatchKey]: next }
    })
    // The reason explained a skip that is no longer happening. Keeping it would
    // let it re-attach if the question were skipped again for a different reason.
    clearSkipReason(currentBatchKey, questionId)
  }, [clearSkipReason, noteEdit])

  const handleOptionToggle = useCallback((currentBatchKey: string | null, questionId: string, optionId: string, isSingleChoice: boolean) => {
    if (!currentBatchKey) return
    noteEdit(currentBatchKey, questionId)
    setBatchSelectedOptions((current) => {
      const batchOpts = current[currentBatchKey] ?? {}
      const currentSelected = batchOpts[questionId] ?? []
      let nextSelected: string[]
      if (isSingleChoice) {
        nextSelected = currentSelected.includes(optionId) ? [] : [optionId]
      } else {
        nextSelected = currentSelected.includes(optionId)
          ? currentSelected.filter((id) => id !== optionId)
          : [...currentSelected, optionId]
      }
      return {
        ...current,
        [currentBatchKey]: {
          ...batchOpts,
          [questionId]: nextSelected,
        },
      }
    })
    setSkippedQuestions((current) => {
      const prev = current[currentBatchKey]
      if (!prev?.has(questionId)) return current
      const next = new Set(prev)
      next.delete(questionId)
      return { ...current, [currentBatchKey]: next }
    })
    clearSkipReason(currentBatchKey, questionId)
  }, [clearSkipReason, noteEdit])

  const handleSubmitBatch = useCallback(async (
    currentBatch: PersistedInterviewBatch | null,
    currentBatchKey: string | null,
    batchAnswers: Record<string, string>,
  ) => {
    if (!currentBatch || !currentBatchKey) return
    if (actionInFlightRef.current) return
    actionInFlightRef.current = true

    try {
      const skippedQuestionIds = skippedQuestions[currentBatchKey] ?? new Set<string>()
      const selectedOptions = Object.fromEntries(
        Object.entries(batchSelectedOptions[currentBatchKey] ?? {})
          .filter(([questionId]) => !skippedQuestionIds.has(questionId)),
      )
      // Only reasons for questions this batch is actually skipping. The server
      // rejects the rest with a 400, and it is right to.
      const skipReasons = Object.fromEntries(
        Object.entries(batchSkipReasons[currentBatchKey] ?? {})
          .filter(([questionId, reason]) => skippedQuestionIds.has(questionId) && reason.trim().length > 0)
          .map(([questionId, reason]) => [questionId, reason.trim()]),
      )
      await submitBatchMutation({
        ticketId,
        batchNumber: currentBatch.batchNumber,
        answers: batchAnswers,
        selectedOptions,
        skipReasons,
      })
      setDraftAnswers((current) => {
        if (!(currentBatchKey in current)) return current
        const next = { ...current }
        delete next[currentBatchKey]
        return next
      })
      setSkippedQuestions((current) => {
        if (!(currentBatchKey in current)) return current
        const next = { ...current }
        delete next[currentBatchKey]
        return next
      })
      setBatchSelectedOptions((current) => {
        if (!(currentBatchKey in current)) return current
        const next = { ...current }
        delete next[currentBatchKey]
        return next
      })
      setBatchSkipReasons((current) => {
        if (!(currentBatchKey in current)) return current
        const next = { ...current }
        delete next[currentBatchKey]
        return next
      })
      setSubmittedBatchKey(currentBatchKey)
      setSseBatch(null)
    } catch (err) {
      console.error('Failed to submit interview batch:', err)
      throw err
    } finally {
      actionInFlightRef.current = false
    }
  }, [submitBatchMutation, batchSelectedOptions, batchSkipReasons, skippedQuestions, ticketId])

  const handleConfirmSkipAll = useCallback(async (
    currentBatch: PersistedInterviewBatch | null,
    currentBatchKey: string | null,
    batchAnswers: Record<string, string>,
    bulkSkipReason?: string,
  ) => {
    if (!currentBatch) return
    if (actionInFlightRef.current) return
    actionInFlightRef.current = true

    try {
      const batchQuestionIds = new Set(currentBatch.questions.map((question) => question.id))
      const skippedQuestionIds = currentBatchKey ? skippedQuestions[currentBatchKey] ?? new Set<string>() : new Set<string>()
      const selectedOptions = Object.fromEntries(
        Object.entries(currentBatchKey ? batchSelectedOptions[currentBatchKey] ?? {} : {})
          .filter(([questionId]) => !skippedQuestionIds.has(questionId)),
      )
      // A reason only rides along for a question in this batch that is going to
      // be skipped. Anything answered here stays answered — Skip All never
      // touches it, so a reason for it would explain nothing.
      const skipReasons = Object.fromEntries(
        Object.entries(currentBatchKey ? batchSkipReasons[currentBatchKey] ?? {} : {})
          .filter(([questionId, reason]) => (
            batchQuestionIds.has(questionId)
            && !((selectedOptions[questionId] ?? []).length > 0)
            && !(batchAnswers[questionId] ?? '').trim()
            && reason.trim().length > 0
          ))
          .map(([questionId, reason]) => [questionId, reason.trim()]),
      )
      await skipInterviewMutation({
        ticketId,
        batchNumber: currentBatch.batchNumber,
        answers: batchAnswers,
        selectedOptions,
        skipReasons,
        ...(bulkSkipReason?.trim() ? { bulkSkipReason: bulkSkipReason.trim() } : {}),
      })
      setDraftAnswers({})
      setSkippedQuestions({})
      setBatchSelectedOptions({})
      setBatchSkipReasons({})
      const emptySnapshot: PersistedInterviewDrafts = { draftAnswers: {}, skippedQuestions: {}, selectedOptions: {}, skipReasons: {} }
      const serializedEmptySnapshot = JSON.stringify(emptySnapshot)
      latestDraftSnapshotRef.current = { serialized: serializedEmptySnapshot, snapshot: emptySnapshot }
      void saveUiState({ ticketId, scope: INTERVIEW_DRAFTS_SCOPE, data: emptySnapshot })
        .then((saved) => {
          if (latestDraftSnapshotRef.current?.serialized !== serializedEmptySnapshot) return
          if (saved.conflict) {
            enterConflict()
            return
          }
          conflictRef.current = null
          lastSavedSnapshotRef.current = serializedEmptySnapshot
          if (saved.updatedAt) setLastAutosavedAt(new Date(saved.updatedAt))
          setAutosaveState('saved')
        })
        .catch(() => setAutosaveState('error'))
      setSseBatch(null)
    } catch (err) {
      // Rethrown so the dialog can stay open with the reason still in it. A
      // swallowed failure closed the dialog, cleared the reason, and left the
      // ticket exactly where it was.
      console.error('Failed to skip remaining interview questions:', err)
      throw err
    } finally {
      actionInFlightRef.current = false
    }
  }, [skipInterviewMutation, batchSelectedOptions, batchSkipReasons, skippedQuestions, enterConflict, saveUiState, ticketId])

  return {
    draftAnswers,
    skippedQuestions,
    batchSelectedOptions,
    batchSkipReasons,
    sseBatch,
    processingError,
    submittedBatchKey,
    isSubmitting,
    isSkipping,
    autosaveState,
    lastAutosavedAt,
    setProcessingError,
    handleBatchAnswer,
    handleOptionToggle,
    handleSkipQuestion,
    handleUnskipQuestion,
    handleSkipReasonChange,
    handleSubmitBatch,
    handleConfirmSkipAll,
  }
}
