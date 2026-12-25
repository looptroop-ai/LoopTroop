import { startTransition, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Info } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { LoadingText } from '@/components/ui/LoadingText'
import { CascadeWarning } from '@/components/editor/CascadeWarning'
import { YamlEditor } from '@/components/editor/YamlEditor'
import { InterviewDocumentView } from './InterviewDocumentView'
import { InterviewApprovalAnswerEditor } from './InterviewApprovalAnswerEditor'
import { CollapsiblePhaseLogSection } from './CollapsiblePhaseLogSection'
import { clearTicketArtifactsCache } from '@/hooks/useTicketArtifacts'
import { useInterviewQuestions, useSaveTicketUIState, useTicketUIState, type Ticket } from '@/hooks/useTickets'
import type { InterviewAnswerUpdate, InterviewDocument } from '@shared/interviewArtifact'
import {
  buildInterviewAnswerDrafts,
  hasSkippedInterviewAnswers,
  INTERVIEW_APPROVAL_FOCUS_EVENT,
  normalizeInterviewDocumentLike,
  parseInterviewDocument,
  parseInterviewDocumentContent,
} from '@/lib/interviewDocument'
import { getCascadeEditWarningMessage } from '@/lib/workflowMeta'
import {
  useApprovalDraftReset,
  useApprovalDraftRestore,
  useApprovalFocusAnchor,
  useDebouncedApprovalUiState,
  useApprovalPaneState,
  useApprovalEditMode,
  useLoadedContentHash,
  useUiStateRead,
} from './approvalHooks'
import { apiTicketPath } from '@/lib/apiPaths'
import { throwIfNotOk } from '@/lib/fetchError'
import { QueryErrorNotice } from '@/components/shared/QueryErrorNotice'
import { ApprovalEditToolbar } from './ApprovalEditToolbar'
import { RawArtifactBlock } from './artifactViewers/RawArtifactBlock'

const SKIPPED_QUESTIONS_NOTICE = 'Some interview questions were skipped. That is OK: if you approve this interview with skipped answers, PRD drafting will first create per-model Full Answers artifacts where each council model fills only those skipped answers using the ticket details, relevant files, and the rest of the interview. If you want human-approved answers instead, edit the interview before approving.'

type EditTab = 'answers' | 'yaml'

interface InterviewApprovalUiState {
  isEditMode?: boolean
  editTab?: EditTab
  yamlDraft?: string
  answerDrafts?: Record<string, InterviewAnswerUpdate['answer']>
  /** The file hash the dirty draft was loaded from, not the latest refetch. */
  contentSha256?: string | null
}

function normalizePersistedAnswerDrafts(
  value: unknown,
  document: InterviewDocument,
): Record<string, InterviewAnswerUpdate['answer']> {
  const baseDrafts = buildInterviewAnswerDrafts(document)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return baseDrafts

  const record = value as Record<string, unknown>
  for (const question of document.questions) {
    const draft = record[question.id]
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) continue
    const answerDraft = draft as Record<string, unknown>
    const isSkipped = answerDraft.skipped === true
    baseDrafts[question.id] = {
      skipped: isSkipped,
      selected_option_ids: !isSkipped && Array.isArray(answerDraft.selected_option_ids)
        ? answerDraft.selected_option_ids.filter((item): item is string => typeof item === 'string')
        : [],
      free_text: !isSkipped && typeof answerDraft.free_text === 'string' ? answerDraft.free_text : '',
      // Persisted drafts are rebuilt into a fixed shape, so a reason not named
      // here would be dropped on every reload.
      skip_reason: isSkipped && typeof answerDraft.skip_reason === 'string' && answerDraft.skip_reason.trim()
        ? answerDraft.skip_reason
        : null,
    }
  }

  return baseDrafts
}

export function InterviewApprovalPane({
  ticket,
  phase = 'WAITING_INTERVIEW_APPROVAL',
  logPhaseAttempt,
  logMode = 'live',
}: {
  ticket: Ticket
  phase?: string
  logPhaseAttempt?: number
  logMode?: 'live' | 'snapshot'
}) {
  const queryClient = useQueryClient()
  const { mutateAsync: saveUiState } = useSaveTicketUIState()
  const uiStateScope = 'approval_interview'
  const cascadeWarningMessage = useMemo(
    () => getCascadeEditWarningMessage(ticket.status, 'interview', ticket.previousStatus),
    [ticket.status, ticket.previousStatus],
  )
  const uiStateQuery = useTicketUIState<InterviewApprovalUiState>(ticket.id, uiStateScope, true)
  const { data: persistedUiState, isSuccess: isUiStateSuccess, isError: isUiStateError } = uiStateQuery
  const uiStateRead = useUiStateRead(ticket.id, uiStateScope, uiStateQuery)
  const persistedUiStateFlushMeta = persistedUiState as typeof persistedUiState & {
    flushPending?: boolean
    flushFailed?: boolean
  }
  const uiStateFlushState = persistedUiStateFlushMeta?.flushFailed
    ? 'failed' as const
    : persistedUiStateFlushMeta?.flushPending
      ? 'pending' as const
      : null
  const {
    data: interviewData,
    isPending: isLoading,
    isFetching,
    isError: isInterviewError,
    refetch: refetchInterview,
    error: interviewError,
  } = useInterviewQuestions(ticket.id)

  const interviewDocument = useMemo(
    () => normalizeInterviewDocumentLike(interviewData?.document) ?? parseInterviewDocument(interviewData?.raw),
    [interviewData?.document, interviewData?.raw],
  )
  const rawContent = interviewData?.raw ?? ''
  const currentContentSha256 = interviewData?.contentSha256 ?? null
  const hasSkippedQuestions = hasSkippedInterviewAnswers(interviewDocument)
  const isPreparingStructuredInterview = !interviewDocument && Boolean(rawContent) && isFetching

  const {
    isEditMode, setIsEditMode,
    isSaving, setIsSaving,
    isApproving, setIsApproving,
    discardTarget, setDiscardTarget,
    clearDiscardTarget,
  } = useApprovalPaneState<EditTab>()
  const [editTab, setEditTab] = useState<EditTab>('answers')
  const [answerDrafts, setAnswerDrafts] = useState<Record<string, InterviewAnswerUpdate['answer']>>({})
  const [yamlDraft, setYamlDraft] = useState('')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [approveError, setApproveError] = useState<string | null>(null)
  const [isCascadeWarningOpen, setIsCascadeWarningOpen] = useState(false)
  const restoredDraftRef = useRef(false)
  const restoredSnapshotRef = useRef<string | null>(null)
  const lastSavedSnapshotRef = useRef('')
  const skipRestoreRef = useRef(false)
  const draftRevisionRef = useRef(0)
  const containerRef = useRef<HTMLDivElement>(null)

  const baseAnswerDrafts = useMemo(
    () => (interviewDocument ? buildInterviewAnswerDrafts(interviewDocument) : {}),
    [interviewDocument],
  )

  const hasAnswerChanges = useMemo(
    () => JSON.stringify(answerDrafts) !== JSON.stringify(baseAnswerDrafts),
    [answerDrafts, baseAnswerDrafts],
  )
  const hasYamlChanges = yamlDraft !== rawContent
  const hasUnsavedChanges = editTab === 'answers' ? hasAnswerChanges : hasYamlChanges
  const loadedContentHashRef = useLoadedContentHash(ticket.id, currentContentSha256, hasUnsavedChanges)
  const yamlValidation = editTab === 'yaml' ? parseInterviewDocumentContent(yamlDraft) : null

  useApprovalDraftReset(ticket.id, restoredDraftRef, lastSavedSnapshotRef, restoredSnapshotRef)

  const draftRestored = useApprovalDraftRestore({
    document: interviewDocument,
    // Both queries, not just the document one: `persisted` is undefined while
    // the UI-state query is in flight and restoring from it latches the pane on
    // defaults, discarding the saved answer drafts that arrive a moment later.
    //
    // `isSuccess`, not `isFetched`: a request that *failed* counts as fetched,
    // and `data` is undefined then too. Latching on that would discard the
    // answers and arm the autosave to write the empty ones over the server's
    // copy — from a request that never read it. Waiting means the retry
    // restores.
    //
    // Not while it is refetching either: the cached copy may be older than a draft another tab
    // saved, and that read makes the next autosave current, so it would overwrite the newer draft.
    ready: !isLoading && !uiStateRead.isReading && (isUiStateSuccess || persistedUiState !== undefined),
    persisted: persistedUiState?.data,
    persistedSource: { ticketId: ticket.id, scope: uiStateScope, revision: persistedUiState?.revision },
    restoredDraftRef,
    restoredSnapshotRef,
    lastSavedSnapshotRef,
    skipRestoreRef,
    flushState: uiStateFlushState,
    restore: (persisted, document) => {
      const nextEditMode = Boolean(persisted?.isEditMode)
      const nextEditTab: EditTab = persisted?.editTab === 'yaml' ? 'yaml' : 'answers'
      const nextAnswerDrafts = normalizePersistedAnswerDrafts(persisted?.answerDrafts, document)
      const nextYamlDraft = typeof persisted?.yamlDraft === 'string' ? persisted.yamlDraft : rawContent
      // Keep a restored draft tied to the bytes it was edited from. A remote
      // refresh must not silently rebase that draft onto a newer artifact; a
      // missing stamp fails closed at the durable save boundary.
      const nextContentSha256 = nextEditMode
        ? (typeof persisted?.contentSha256 === 'string' ? persisted.contentSha256 : null)
        : currentContentSha256
      loadedContentHashRef.current = nextContentSha256

      setIsEditMode(nextEditMode)
      setEditTab(nextEditTab)
      setAnswerDrafts(nextAnswerDrafts)
      setYamlDraft(nextYamlDraft)

      return {
        isEditMode: nextEditMode,
        editTab: nextEditTab,
        yamlDraft: nextYamlDraft,
        answerDrafts: nextAnswerDrafts,
        contentSha256: nextContentSha256,
      }
    },
  })
  const canStartEditing = draftRestored || isUiStateError || uiStateRead.timedOut

  useApprovalFocusAnchor(ticket.id, INTERVIEW_APPROVAL_FOCUS_EVENT)

  const approvalAutosave = useDebouncedApprovalUiState({
    enabled: !isLoading && restoredDraftRef.current,
    snapshot: {
      isEditMode,
      editTab,
      yamlDraft,
      answerDrafts,
      contentSha256: loadedContentHashRef.current,
    },
    ticketId: ticket.id,
    scope: uiStateScope,
    saveUiState,
    lastSavedSnapshotRef,
    queryClient,
    initialUpdatedAt: persistedUiState?.updatedAt,
    initialFlushState: uiStateFlushState,
    restoredDraftRef,
    restoredSnapshotRef,
  })

  function resetDraftsFromSaved(nextTab: EditTab = 'answers') {
    startTransition(() => {
      setAnswerDrafts(baseAnswerDrafts)
      setYamlDraft(rawContent)
      setEditTab(nextTab)
      loadedContentHashRef.current = currentContentSha256
      setSaveError(null)
      setApproveError(null)
    })
  }

  function openFriendlyEditor() {
    if (!draftRestored) skipRestoreRef.current = true
    resetDraftsFromSaved('answers')
    setIsEditMode(true)
  }

  async function handleSave() {
    if (!interviewDocument) return

    if (editTab === 'yaml' && yamlValidation?.error) {
      setSaveError(yamlValidation.error)
      return
    }

    setIsSaving(true)
    setSaveError(null)
    const saveDraftRevision = draftRevisionRef.current

    try {
      const response = await fetch(
        editTab === 'answers'
          ? apiTicketPath(ticket.id, 'interview-answers')
          : apiTicketPath(ticket.id, 'interview'),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            editTab === 'answers'
              ? {
                expectedContentSha256: loadedContentHashRef.current ?? undefined,
                questions: interviewDocument.questions.map((question) => ({
                  id: question.id,
                  answer: (() => {
                    const answer = answerDrafts[question.id] ?? baseAnswerDrafts[question.id] ?? {
                      skipped: question.answer.skipped,
                      selected_option_ids: question.answer.selected_option_ids,
                      free_text: question.answer.free_text,
                      skip_reason: question.answer.skip_reason,
                    }
                    return answer.skipped
                      ? { ...answer, selected_option_ids: [], free_text: '', skip_reason: answer.skip_reason ?? null }
                      : { ...answer, skip_reason: null }
                  })(),
                })),
              }
              : { content: yamlDraft, expectedContentSha256: loadedContentHashRef.current ?? undefined },
          ),
        },
      )

      await throwIfNotOk(response, 'Failed to save interview')
      const payload = await response.json()
      loadedContentHashRef.current = payload.contentSha256 ?? null

      queryClient.setQueryData(['interview', ticket.id], payload)
      queryClient.setQueryData(['artifact', ticket.id, 'interview'], payload.raw ?? '')
      queryClient.invalidateQueries({ queryKey: ['ticket', ticket.id] })
      clearTicketArtifactsCache(queryClient, ticket.id)

      approvalAutosave.clearConflict()
      if (draftRevisionRef.current !== saveDraftRevision) return

      const savedDocument = normalizeInterviewDocumentLike(payload.document) ?? parseInterviewDocument(payload.raw)
      setAnswerDrafts(savedDocument ? buildInterviewAnswerDrafts(savedDocument) : {})
      setYamlDraft(payload.raw ?? '')
      setIsEditMode(false)
      setEditTab('answers')
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Save failed')
    } finally {
      setIsSaving(false)
    }
  }

  async function handleApprove() {
    setIsApproving(true)
    setApproveError(null)

    try {
      const response = await fetch(apiTicketPath(ticket.id, 'approve-interview'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The version on screen: the draft's own version stays behind when the file is refreshed.
        body: JSON.stringify({ expectedContentSha256: currentContentSha256 }),
      })
      await throwIfNotOk(response, 'Failed to approve interview')

      queryClient.invalidateQueries({ queryKey: ['tickets'] })
      queryClient.invalidateQueries({ queryKey: ['ticket', ticket.id] })
      queryClient.invalidateQueries({ queryKey: ['interview', ticket.id] })
      clearTicketArtifactsCache(queryClient, ticket.id)
      setIsEditMode(false)
      setEditTab('answers')
    } catch (error) {
      setApproveError(error instanceof Error ? error.message : 'Failed to approve interview')
    } finally {
      setIsApproving(false)
    }
  }

  const { requestTabChange, handleToggleEdit, handleConfirmDiscard } = useApprovalEditMode<EditTab>({
    editTab,
    isEditMode,
    setIsEditMode,
    hasUnsavedChanges,
    discardTarget,
    setDiscardTarget,
    clearDiscardTarget,
    resetDraftsFromSaved,
    openEditor: () => {
      if (cascadeWarningMessage) {
        setIsCascadeWarningOpen(true)
        return
      }
      openFriendlyEditor()
    },
    exitTab: 'answers',
  })


  function handleConfirmCascade() {
    setIsCascadeWarningOpen(false)
    openFriendlyEditor()
  }


  return (
    <div ref={containerRef} className="h-full flex flex-col overflow-hidden">
      <CascadeWarning
        message={cascadeWarningMessage ?? ''}
        open={isCascadeWarningOpen}
        onConfirm={handleConfirmCascade}
        onCancel={() => setIsCascadeWarningOpen(false)}
      />

      <Dialog open={discardTarget !== null} onOpenChange={(open) => !open && clearDiscardTarget()}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm">Discard unsaved interview edits?</DialogTitle>
            <DialogDescription className="text-sm text-muted-foreground">
              Switching editors or leaving edit mode resets the current draft back to the last saved interview artifact.
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={clearDiscardTarget}>
              Keep Editing
            </Button>
            <Button type="button" size="sm" onClick={handleConfirmDiscard}>
              Discard Changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <div className="p-4 space-y-3 shrink-0">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-semibold">Interview Results</span>
          <span className="flex-1 text-xs text-muted-foreground">Review the final interview artifact, edit recorded answers if needed, then approve it.</span>
          <Button
            variant="outline"
            size="sm"
            onClick={handleToggleEdit}
            disabled={isPreparingStructuredInterview || (!isEditMode && !canStartEditing)}
            className="text-xs shrink-0"
          >
            {isEditMode ? 'View' : 'Edit'}
          </Button>
          <Button
            size="sm"
            onClick={handleApprove}
            disabled={isApproving || isSaving || (isEditMode && hasUnsavedChanges) || !interviewDocument || !currentContentSha256 || ticket.status !== phase}
            className="text-xs shrink-0"
          >
            {isApproving ? 'Approving…' : 'Approve'}
          </Button>
        </div>

        {hasSkippedQuestions && (
          <div
            role="note"
            className="flex items-start gap-2 rounded-md border border-blue-200 bg-blue-50/70 px-3 py-2 text-xs text-blue-900 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-100"
          >
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600 dark:text-blue-300" />
            <p>{SKIPPED_QUESTIONS_NOTICE}</p>
          </div>
        )}

        {isEditMode ? (
          <ApprovalEditToolbar
            tabs={[{ id: 'answers', label: 'Answers' }, { id: 'yaml', label: 'YAML' }]}
            activeTab={editTab}
            onTabChange={requestTabChange}
            autosave={approvalAutosave}
            onSave={handleSave}
            isSaving={isSaving}
            saveDisabled={isSaving || !hasUnsavedChanges}
          />
        ) : null}

        {saveError ? <p className="text-xs text-red-500">{saveError}</p> : null}
        {approveError ? <p className="text-xs text-red-500">{approveError}</p> : null}
      </div>

      <div className="flex-1 min-h-0 px-4 pb-2 overflow-auto">
        {isInterviewError && rawContent ? (
          <QueryErrorNotice
            title="Showing the last interview that loaded. The refresh failed."
            error={interviewError}
            onRetry={() => void refetchInterview()}
          />
        ) : null}
        {isInterviewError && !rawContent ? (
          <QueryErrorNotice
            className="py-8"
            title="The interview artifact could not be loaded."
            error={interviewError}
            onRetry={() => void refetchInterview()}
          />
        ) : isLoading || isPreparingStructuredInterview ? (
          <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
            <div className="text-center space-y-2">
              <LoadingText text={isPreparingStructuredInterview ? 'Preparing interview results' : 'Loading interview results'} className="text-sm font-medium animate-pulse" />
              <p className="text-[10px]">
                {isPreparingStructuredInterview
                  ? 'Building the structured approval view.'
                  : 'Fetching the latest interview artifact.'}
              </p>
            </div>
          </div>
        ) : isEditMode ? (
          <div className="space-y-3 rounded-2xl border border-border bg-muted/20 p-3">
            {editTab === 'yaml' ? (
              <div className="space-y-3">
                <div className="rounded-xl border border-border bg-background/80 p-3 text-xs text-muted-foreground">
                  YAML mode gives full control over the canonical interview artifact. Saving rewrites it into the server's canonical form and clears interview approval metadata.
                </div>
                <YamlEditor
                  value={yamlDraft}
                  onChange={(value) => {
                    draftRevisionRef.current += 1
                    setYamlDraft(value)
                  }}
                  className="min-h-[520px] rounded-xl border border-border bg-background"
                />
                {yamlValidation?.error ? (
                  <div className="rounded-md border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/20 dark:text-red-200">
                    {yamlValidation.error}
                  </div>
                ) : (
                  <div className="rounded-md border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/20 dark:text-emerald-200">
                    YAML looks structurally valid. Saving will canonicalize the document.
                  </div>
                )}
              </div>
            ) : interviewDocument ? (
              <InterviewApprovalAnswerEditor
                document={interviewDocument}
                drafts={answerDrafts}
                disabled={isSaving}
                onAnswerChange={(questionId, answer) => {
                  draftRevisionRef.current += 1
                  setAnswerDrafts((current) => ({
                    ...current,
                    [questionId]: answer,
                  }))
                }}
              />
            ) : (
              <div className="rounded-md border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/20 dark:text-red-200">
                The final interview artifact could not be parsed. Switch to YAML mode to inspect the raw document.
              </div>
            )}
          </div>
        ) : interviewDocument ? (
          <InterviewDocumentView document={interviewDocument} hideAiAnswerBadge />
        ) : (
          <RawArtifactBlock content={rawContent.trim() ? rawContent : ''} emptyLabel="No interview artifact available yet." />
        )}
      </div>

      <CollapsiblePhaseLogSection
        phase={phase}
        phaseAttempt={logPhaseAttempt}
        logMode={logMode}
        ticket={ticket}
        defaultExpanded={false}
        variant="bottom"
        className="px-4 pb-4"
        resizeContainerRef={containerRef}
      />
    </div>
  )
}
