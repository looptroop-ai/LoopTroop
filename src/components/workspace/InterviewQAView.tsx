import { useMemo, useRef, useState, useEffect, useCallback } from 'react'
import type { Ticket } from '@/hooks/useTickets'
import { useInterviewQuestions, useEditInterviewAnswer } from '@/hooks/useTickets'
import type {
  InterviewQuestionView,
} from '@shared/interviewSession'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { LoadingText } from '@/components/ui/LoadingText'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { QuestionList } from './QuestionList'
import { AnswerEditor } from './AnswerEditor'
import { useBatchSubmit, getBatchKey } from '@/hooks/useBatchSubmit'
import { CollapsiblePhaseLogSection } from './CollapsiblePhaseLogSection'
import { SkipReasonField } from './SkipReasonField'

interface InterviewQAViewProps {
  ticket: Ticket
}

const INTERVIEW_FOCUS_EVENT = 'looptroop:interview-focus'

function groupHistory(questions: InterviewQuestionView[]) {
  const groups = new Map<string, InterviewQuestionView[]>()
  for (const question of questions) {
    if (question.status !== 'answered' && question.status !== 'skipped') continue
    const key = question.source === 'coverage_follow_up'
      ? `Coverage Follow-ups${question.roundNumber ? ` · Round ${question.roundNumber}` : ''}`
      : question.source === 'prompt_follow_up'
        ? `PROM4 Follow-ups${question.roundNumber ? ` · Round ${question.roundNumber}` : ''}`
        : question.source === 'final_free_form'
          ? 'Final Free-Form'
          : question.phase
    const bucket = groups.get(key) ?? []
    bucket.push(question)
    groups.set(key, bucket)
  }
  return Array.from(groups.entries())
}

export function InterviewQAView({ ticket }: InterviewQAViewProps) {
  // Fast Track has one batch, then goes straight to planning: no coverage, approval or PRD.
  const isFastTrack = ticket.effectiveFastTrackEnabled === true
  const { data: interviewData, isLoading } = useInterviewQuestions(ticket.id)
  const { mutateAsync: editAnswerMutation, isPending: isEditingAnswer } = useEditInterviewAnswer()
  const [editingQuestionId, setEditingQuestionId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)
  const [isHistoryOpen, setIsHistoryOpen] = useState(false)
  const [isSkipConfirmOpen, setIsSkipConfirmOpen] = useState(false)
  const [skipAllReason, setSkipAllReason] = useState('')
  const [skipAllError, setSkipAllError] = useState<string | null>(null)
  const [editAnswerError, setEditAnswerError] = useState<string | null>(null)
  const questionRefs = useRef<Record<string, HTMLDivElement | null>>({})

  const {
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
  } = useBatchSubmit(ticket.id)

  const session = interviewData?.session ?? null
  const currentBatch = (() => {
    if (session?.completedAt && !session.currentBatch) return null
    if (!sseBatch) {
      const apiBatch = session?.currentBatch ?? null
      if (apiBatch && getBatchKey(apiBatch) === submittedBatchKey) return null
      return apiBatch
    }
    if (!session?.currentBatch) return sseBatch

    return getBatchKey(sseBatch) === getBatchKey(session.currentBatch)
      ? session.currentBatch
      : sseBatch
  })()
  const currentBatchKey = getBatchKey(currentBatch)
  const batchAnswers = useMemo(
    () => (currentBatchKey ? draftAnswers[currentBatchKey] ?? {} : {}),
    [currentBatchKey, draftAnswers],
  )
  const questionViews = useMemo(
    () => interviewData?.questions ?? [],
    [interviewData?.questions],
  )
  const historyGroups = useMemo(() => groupHistory(questionViews), [questionViews])

  const focusQuestion = useCallback((questionId: string) => {
    const element = questionRefs.current[questionId]
    if (!element) return
    element.scrollIntoView({ behavior: 'smooth', block: 'center' })
    const textarea = element.querySelector('textarea')
    if (textarea instanceof HTMLTextAreaElement) {
      textarea.focus()
    }
  }, [])

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ ticketId?: string; questionId?: string }>).detail
      if (!detail?.questionId || String(detail.ticketId) !== String(ticket.id)) return
      setIsHistoryOpen(true)
      window.requestAnimationFrame(() => focusQuestion(detail.questionId!))
    }

    window.addEventListener(INTERVIEW_FOCUS_EVENT, handler as EventListener)
    return () => window.removeEventListener(INTERVIEW_FOCUS_EVENT, handler as EventListener)
  }, [focusQuestion, ticket.id])

  const batchSkipped = useMemo(
    () => (currentBatchKey ? skippedQuestions[currentBatchKey] ?? new Set<string>() : new Set<string>()),
    [currentBatchKey, skippedQuestions],
  )

  const batchCurrentSelectedOptions = useMemo(
    () => (currentBatchKey ? batchSelectedOptions[currentBatchKey] ?? {} : {}),
    [currentBatchKey, batchSelectedOptions],
  )

  const batchCurrentSkipReasons = useMemo(
    () => (currentBatchKey ? batchSkipReasons[currentBatchKey] ?? {} : {}),
    [currentBatchKey, batchSkipReasons],
  )

  const onBatchAnswer = useCallback((questionId: string, value: string) => {
    handleBatchAnswer(currentBatchKey, questionId, value)
  }, [currentBatchKey, handleBatchAnswer])

  const onOptionToggle = useCallback((questionId: string, optionId: string) => {
    const question = currentBatch?.questions.find((q) => q.id === questionId)
    const isSingleChoice = question?.answerType === 'single_choice'
    handleOptionToggle(currentBatchKey, questionId, optionId, isSingleChoice)
  }, [currentBatchKey, currentBatch, handleOptionToggle])

  const onSkipQuestion = useCallback((questionId: string) => {
    handleSkipQuestion(currentBatchKey, questionId)
  }, [currentBatchKey, handleSkipQuestion])

  const onUnskipQuestion = useCallback((questionId: string) => {
    handleUnskipQuestion(currentBatchKey, questionId)
  }, [currentBatchKey, handleUnskipQuestion])

  const onSkipReasonChange = useCallback((questionId: string, reason: string) => {
    handleSkipReasonChange(currentBatchKey, questionId, reason)
  }, [currentBatchKey, handleSkipReasonChange])

  const onSubmitBatch = useCallback(async () => {
    await handleSubmitBatch(currentBatch, currentBatchKey, batchAnswers)
  }, [handleSubmitBatch, currentBatch, currentBatchKey, batchAnswers])

  const onConfirmSkipAll = useCallback(async () => {
    setSkipAllError(null)
    try {
      await handleConfirmSkipAll(currentBatch, currentBatchKey, batchAnswers, skipAllReason)
    } catch (err) {
      // Keep the dialog and the typed reason. Closing on failure loses what the
      // user wrote and hides that nothing happened.
      setSkipAllError(err instanceof Error ? err.message : 'Failed to skip the remaining questions')
      return
    }
    setIsSkipConfirmOpen(false)
    setSkipAllReason('')
  }, [handleConfirmSkipAll, currentBatch, currentBatchKey, batchAnswers, skipAllReason])

  const handleStartEdit = useCallback((questionId: string, currentAnswer: string) => {
    setEditAnswerError(null)
    setEditingQuestionId(questionId)
    setEditingText(currentAnswer)
  }, [])

  const handleCancelEdit = useCallback(() => {
    setEditAnswerError(null)
    setEditingQuestionId(null)
    setEditingText('')
  }, [])

  const handleSaveEdit = useCallback(async () => {
    if (!editingQuestionId || !currentBatch) return
    setEditAnswerError(null)
    try {
      await editAnswerMutation({
        ticketId: ticket.id,
        batchNumber: currentBatch.batchNumber,
        questionId: editingQuestionId,
        answer: editingText,
      })
    } catch (err) {
      // Keep the editor open and the rewritten answer in it. Closing on failure threw
      // the text away and left the old answer on screen as if the edit had taken.
      setEditAnswerError(err instanceof Error ? err.message : 'Failed to save this answer')
      return
    }
    setEditingQuestionId(null)
    setEditingText('')
  }, [currentBatch, editingQuestionId, editingText, editAnswerMutation, ticket.id])

  if (isLoading && !currentBatch) {
    return (
      <div className="h-full flex items-center justify-center text-xs text-muted-foreground">
        <div className="text-center space-y-2">
          <LoadingText text="Starting AI interview session" className="text-sm font-medium animate-pulse" />
          <p className="text-[10px]">{isFastTrack ? 'Loading your questions.' : 'The winning AI model is preparing questions.'}</p>
        </div>
      </div>
    )
  }


  if (session?.completedAt && !currentBatch) {
    return (
      <div className="h-full flex items-center justify-center text-xs text-muted-foreground">
        <Card className="max-w-sm">
          <CardContent className="py-6 text-center space-y-2">
            <p className="text-sm font-medium text-foreground">Interview Complete</p>
            <p className="text-xs">{isFastTrack ? 'Your answers are saved. Writing the bead plan…' : 'The normalized interview artifact is ready. Moving to coverage verification…'}</p>
          </CardContent>
        </Card>
      </div>
    )
  }

  if (processingError && !currentBatch) {
    return (
      <div className="h-full flex items-center justify-center text-xs text-muted-foreground">
        <Card className="max-w-sm border-destructive/40">
          <CardContent className="py-6 text-center space-y-3">
            <p className="text-sm font-medium text-destructive">Processing Error</p>
            <p className="text-xs text-muted-foreground">{processingError}</p>
            <p className="text-[10px] text-muted-foreground">
              The batch has been restored. You can re-submit your answers.
            </p>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => setProcessingError(null)}
            >
              Dismiss
            </Button>
          </CardContent>
        </Card>
      </div>
    )
  }

  const questions = currentBatch?.questions ?? []
  const allBatchAnswersFilled = currentBatch ? questions.every((question) => {
    const isChoiceQ = question.answerType === 'single_choice' || question.answerType === 'multiple_choice'
    const hasText = Boolean(batchAnswers[question.id]?.trim())
    const hasSelection = (batchCurrentSelectedOptions[question.id] ?? []).length > 0
    return isChoiceQ ? (hasSelection || hasText) : hasText
  }) : false
  const isBusy = isSubmitting || isSkipping

  return (
    <div ref={containerRef} className="h-full flex flex-col overflow-hidden">
      <Dialog open={isSkipConfirmOpen} onOpenChange={(open) => { setIsSkipConfirmOpen(open); if (!open) setSkipAllError(null) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Skip Remaining Interview Questions</DialogTitle>
            <DialogDescription>
              This keeps the answers you already submitted, preserves anything currently typed in this batch,
              marks every other unanswered interview question as skipped, {isFastTrack
                ? 'and starts planning. The model writing the bead plan decides the skipped questions and reads whatever you write below.'
                : 'and moves the ticket to Interview Approval. The skipped questions are answered by AI models at the start of the PRD phase. Those models get to read whatever you write below.'}
            </DialogDescription>
          </DialogHeader>
          <SkipReasonField
            label="Why skip the rest"
            value={skipAllReason}
            onChange={setSkipAllReason}
            disabled={isBusy}
            placeholder="Optional. Applies to every question you have not already given a reason for."
            help="Questions you gave your own reason for keep it."
          />
          {skipAllError && (
            <p role="alert" className="text-xs text-destructive">{skipAllError}</p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setIsSkipConfirmOpen(false)} disabled={isBusy}>
              Keep Interview
            </Button>
            <Button variant="destructive" size="sm" onClick={onConfirmSkipAll} disabled={isBusy}>
              {isSkipping ? <LoadingText text="Skipping" /> : isFastTrack ? 'Skip to Planning' : 'Skip to Approval'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
        <QuestionList
          historyGroups={historyGroups}
          showHistory={isHistoryOpen}
          onToggleHistory={() => setIsHistoryOpen(v => !v)}
          editingQuestionId={editingQuestionId}
          editingText={editingText}
          isEditingAnswer={isEditingAnswer || isSubmitting || isSkipping}
          editError={editAnswerError}
          onEditingTextChange={setEditingText}
          onStartEdit={handleStartEdit}
          onCancelEdit={handleCancelEdit}
          onSaveEdit={handleSaveEdit}
          questionRefs={questionRefs}
        />

        {!currentBatch ? (
          <div className="flex items-center justify-center py-12 text-xs text-muted-foreground">
            <div className="text-center space-y-2">
              <LoadingText text={isSubmitting ? "AI is analyzing your answers" : "Preparing interview batch"} className="text-sm font-medium animate-pulse" />
              <p className="text-[10px]">{isSubmitting ? "Preparing the next interview step." : "Waiting for the next interview questions."}</p>
            </div>
          </div>
        ) : (
          <AnswerEditor
            questions={questions}
            batchAnswers={batchAnswers}
            batchSkipped={batchSkipped}
            batchSelectedOptions={batchCurrentSelectedOptions}
            batchSkipReasons={batchCurrentSkipReasons}
            isBusy={isBusy}
            isSubmitting={isSubmitting}
            autosaveState={autosaveState}
            lastAutosavedAt={lastAutosavedAt}
            allBatchAnswersFilled={allBatchAnswersFilled}
            onBatchAnswer={onBatchAnswer}
            onOptionToggle={onOptionToggle}
            onSkipQuestion={onSkipQuestion}
            onUnskipQuestion={onUnskipQuestion}
            onSkipReasonChange={onSkipReasonChange}
            onSubmitBatch={onSubmitBatch}
            onShowSkipConfirm={() => setIsSkipConfirmOpen(true)}
            questionRefs={questionRefs}
            currentBatch={currentBatch}
          />
        )}
      </div>

      {currentBatch && currentBatch.progress.total > 0 && (
        <div className="shrink-0 px-4 pb-1">
          <div className="h-1 bg-muted rounded-full overflow-hidden">
            <div
              className="h-full bg-primary transition-all duration-300"
              style={{ width: `${(currentBatch.progress.current / currentBatch.progress.total) * 100}%` }}
            />
          </div>
        </div>
      )}

      <CollapsiblePhaseLogSection
        phase={ticket.status}
        ticket={ticket}
        defaultExpanded={false}
        variant="bottom"
        className="px-4 pb-4"
        resizeContainerRef={containerRef}
      />
    </div>
  )
}
