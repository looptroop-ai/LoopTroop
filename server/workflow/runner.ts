import { createActor } from 'xstate'
import { removeCanceledExecutionSetupFolder } from '../phases/executionSetup/storage'
import { ticketMachine } from '../machines/ticketMachine'
import type { TicketContext, TicketEvent } from '../machines/types'
import { isCancellationError } from '../lib/abort'
import { logSafe, logSafeError } from '../lib/logSafe'
import { isMockOpenCodeMode } from '../opencode/factory'
import {
  appendBlockedErrorDiagnosticsSummary,
  buildOpenCodeBlockedErrorDiagnostics,
  mergeErrorCodes,
} from '../opencode/blockedErrorDiagnostics'
import { getErrorMessage } from '@shared/typeGuards'
import { abortTicketSessions } from '../opencode/sessionManager'
import { clearTicketWindows } from './questionWindows'
import { expirePhaseRetryNote } from './retryNotes'
import { hasInterviewRecoveryRequested } from './phases/interviewPhase'

const ERR_DELIBERATION_DATA_LOST = 'Council data lost after restart. Retry to re-run deliberation.'
const ERR_PRD_DATA_LOST = 'Council data lost after restart. Retry to re-run PRD drafting.'
const ERR_BEADS_DATA_LOST = 'Council data lost after restart. Retry to re-run beads drafting.'
/** Each pass's own token, so a pass releases only the claim it made. */
const cancellationCleanupInFlight = new Map<string, symbol>()
const cancellationCleanupRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const cancellationCleanupRetryAttempts = new Map<string, number>()
const CANCELLATION_CLEANUP_RETRY_BASE_MS = 250
const CANCELLATION_CLEANUP_RETRY_MAX_MS = 30_000
const MAX_CANCELLATION_CLEANUP_RETRIES = 8

// Import from phase modules
import {
  // State
  runningPhases,
  interviewQASessions,
  phaseIntermediate,
  cancelTicket,
  cleanupTicketState,
  markTicketCancellationPending,
  clearTicketCancellationPending,
  getTicketCancellationGeneration,
  isTicketCancellationPending,
  getOrCreateAbortSignal,
  isRuntimeStopping,

  // Helpers
  emitPhaseLog,
  tryRecoverPhaseIntermediate,

  // Interview phase
  handleInterviewDeliberate,
  handleInterviewVote,
  handleInterviewCompile,
  handleFastTrackInterview,
  handleInterviewQAStart,
  claimInterviewBatch,
  renewInterviewBatchClaim,
  handleInterviewQABatch,
  processInterviewBatchAsync,
  releaseInterviewBatch,
  skipAllInterviewQuestionsToApproval,
  handleMockCouncilDeliberate,
  handleMockInterviewVote,
  handleMockInterviewCompile,
  handleMockInterviewQAStart,

  // PRD phase
  handlePrdDraft,
  handlePrdVote,
  handlePrdRefine,
  handleMockPrdDraft,
  handleMockPrdVote,
  handleMockPrdRefine,

  // Beads phase
  handleBeadsDraft,
  handleBeadsVote,
  handleBeadsRefine,
  handleBeadsExpansion,
  handleMockBeadsDraft,
  handleMockBeadsVote,
  handleMockBeadsRefine,
  handleMockBeadsExpansion,

  // Execution phase
  handleCoding,
  handleExecutionSetupPlanGeneration,
  handleExecutionSetup,
  handleMockExecutionUnsupported,

  // Verification phase
  handleRelevantFilesScan,
  handleCoverageVerification,
  handlePreFlight,
  handleFinalTest,
  handleMockCoverage,

  // Integration phase
  handleIntegration,
  handleCreatePullRequest,

  // Cleanup phase
  handleCleanup,
} from './phases'
import { handleManualQaChecklistGeneration, resumeFailedManualQaSubmission } from '../phases/manualQa'
import { isWorkflowPhaseId, type WorkflowPhaseId } from '@shared/workflowMeta'
import { OpenCodeUnavailableError, TicketWorkspaceNotInitializedError } from '../lib/workflowErrors'

// Re-export public API for external callers
export {
  cancelTicket,
  markTicketCancellationPending,
  clearTicketCancellationPending,
  getTicketCancellationGeneration,
  isTicketCancellationPending,
  claimInterviewBatch,
  renewInterviewBatchClaim,
  handleInterviewQABatch,
  processInterviewBatchAsync,
  releaseInterviewBatch,
  skipAllInterviewQuestionsToApproval,
  handleRelevantFilesScan,
}

// Every workflow state must explicitly choose a mock handler or no automatic work.
const mockLifecycleHandlers: Record<WorkflowPhaseId, ((
  ticketId: string,
  context: TicketContext,
  sendEvent: (event: TicketEvent) => void,
) => Promise<void>) | undefined> = {
  DRAFT: undefined,
  SCANNING_RELEVANT_FILES: async (_ticketId, _context, sendEvent) => {
    sendEvent({ type: 'RELEVANT_FILES_READY' })
  },
  COUNCIL_DELIBERATING: handleMockCouncilDeliberate,
  COUNCIL_VOTING_INTERVIEW: handleMockInterviewVote,
  COMPILING_INTERVIEW: async (ticketId, context, sendEvent) => {
    if (context.lockedFastTrackEnabled) {
      await handleFastTrackInterview(ticketId, context, sendEvent, getOrCreateAbortSignal(ticketId))
      return
    }
    await handleMockInterviewCompile(ticketId, context, sendEvent)
  },
  WAITING_INTERVIEW_ANSWERS: async (ticketId, context, sendEvent) => {
    if (context.lockedFastTrackEnabled) {
      await handleInterviewQAStart(ticketId, context, sendEvent, getOrCreateAbortSignal(ticketId))
    } else if (!interviewQASessions.has(ticketId)) {
      await handleMockInterviewQAStart(ticketId, context)
    }
  },
  VERIFYING_INTERVIEW_COVERAGE: async (ticketId, context, sendEvent) => {
    await handleMockCoverage(ticketId, context, 'interview', sendEvent)
  },
  WAITING_INTERVIEW_APPROVAL: undefined,
  DRAFTING_PRD: handleMockPrdDraft,
  COUNCIL_VOTING_PRD: handleMockPrdVote,
  REFINING_PRD: handleMockPrdRefine,
  VERIFYING_PRD_COVERAGE: async (ticketId, context, sendEvent) => {
    await handleMockCoverage(ticketId, context, 'prd', sendEvent)
  },
  WAITING_PRD_APPROVAL: undefined,
  DRAFTING_BEADS: handleMockBeadsDraft,
  COUNCIL_VOTING_BEADS: handleMockBeadsVote,
  REFINING_BEADS: handleMockBeadsRefine,
  VERIFYING_BEADS_COVERAGE: async (ticketId, context, sendEvent) => {
    await handleMockCoverage(ticketId, context, 'beads', sendEvent)
  },
  EXPANDING_BEADS: handleMockBeadsExpansion,
  WAITING_BEADS_APPROVAL: undefined,
  PRE_FLIGHT_CHECK: async (ticketId, context, sendEvent) => {
    await handleMockExecutionUnsupported(ticketId, context, 'PRE_FLIGHT_CHECK', sendEvent)
  },
  GENERATING_EXECUTION_SETUP_PLAN: async (ticketId, context, sendEvent) => {
    await handleMockExecutionUnsupported(ticketId, context, 'GENERATING_EXECUTION_SETUP_PLAN', sendEvent)
  },
  WAITING_EXECUTION_SETUP_APPROVAL: undefined,
  PREPARING_EXECUTION_ENV: async (ticketId, context, sendEvent) => {
    await handleMockExecutionUnsupported(ticketId, context, 'PREPARING_EXECUTION_ENV', sendEvent)
  },
  CODING: async (ticketId, context, sendEvent) => {
    await handleMockExecutionUnsupported(ticketId, context, 'CODING', sendEvent)
  },
  RUNNING_FINAL_TEST: async (ticketId, context, sendEvent) => {
    await handleMockExecutionUnsupported(ticketId, context, 'RUNNING_FINAL_TEST', sendEvent)
  },
  GENERATING_QA_CHECKLIST: async (ticketId, context, sendEvent) => {
    await handleMockExecutionUnsupported(ticketId, context, 'GENERATING_QA_CHECKLIST', sendEvent)
  },
  WAITING_MANUAL_QA: undefined,
  INTEGRATING_CHANGES: async (ticketId, context, sendEvent) => {
    await handleMockExecutionUnsupported(ticketId, context, 'INTEGRATING_CHANGES', sendEvent)
  },
  CREATING_PULL_REQUEST: async (ticketId, context, sendEvent) => {
    await handleMockExecutionUnsupported(ticketId, context, 'CREATING_PULL_REQUEST', sendEvent)
  },
  WAITING_PR_REVIEW: undefined,
  CLEANING_ENV: async (ticketId, context, sendEvent) => {
    await handleMockExecutionUnsupported(ticketId, context, 'CLEANING_ENV', sendEvent)
  },
  COMPLETED: undefined,
  CANCELED: undefined,
  BLOCKED_ERROR: undefined,
}

function resolveSnapshotState(
  snapshot: ReturnType<ReturnType<typeof createActor<typeof ticketMachine>>['getSnapshot']>,
) {
  return typeof snapshot.value === 'string' ? snapshot.value : JSON.stringify(snapshot.value)
}

function buildWorkflowErrorEvent(
  message: string,
  codes: string[] = [],
  error?: unknown,
): Extract<TicketEvent, { type: 'ERROR' }> {
  const diagnosticResult = buildOpenCodeBlockedErrorDiagnostics({
    error,
    fallbackMessage: message,
  })
  const mergedCodes = mergeErrorCodes(codes, diagnosticResult.errorCodes)
  return {
    type: 'ERROR',
    message: appendBlockedErrorDiagnosticsSummary(message, diagnosticResult.diagnostics),
    ...(mergedCodes.length > 0 ? { codes: mergedCodes } : {}),
    ...(diagnosticResult.diagnostics ? { diagnostics: diagnosticResult.diagnostics } : {}),
  }
}

function scheduleCancellationCleanupRetry(ticketId: string, retry: () => void) {
  if (cancellationCleanupRetryTimers.has(ticketId)) return
  const attempt = (cancellationCleanupRetryAttempts.get(ticketId) ?? 0) + 1
  if (attempt > MAX_CANCELLATION_CLEANUP_RETRIES) {
    cancellationCleanupRetryAttempts.delete(ticketId)
    console.warn(`[workflow] Giving up automatic cancellation cleanup retries for ticket ${logSafe(ticketId)}; manual retry remains available`)
    return
  }
  cancellationCleanupRetryAttempts.set(ticketId, attempt)
  const delay = Math.min(
    CANCELLATION_CLEANUP_RETRY_BASE_MS * (2 ** (attempt - 1)),
    CANCELLATION_CLEANUP_RETRY_MAX_MS,
  )
  const timer = setTimeout(() => {
    cancellationCleanupRetryTimers.delete(ticketId)
    retry()
  }, delay)
  timer.unref?.()
  cancellationCleanupRetryTimers.set(ticketId, timer)
}

function clearCancellationCleanupRetry(ticketId: string) {
  const timer = cancellationCleanupRetryTimers.get(ticketId)
  if (timer) clearTimeout(timer)
  cancellationCleanupRetryTimers.delete(ticketId)
  cancellationCleanupRetryAttempts.delete(ticketId)
}

/** Tests reuse one ticket id, and an armed retry timer makes the runner skip the next cleanup. */
export function clearAllCancellationCleanupStateForTests(): void {
  for (const ticketId of cancellationCleanupRetryTimers.keys()) clearCancellationCleanupRetry(ticketId)
  cancellationCleanupRetryAttempts.clear()
  cancellationCleanupInFlight.clear()
}

type WorkflowActor = ReturnType<typeof createActor<typeof ticketMachine>>

/**
 * Once a cancel is confirmed (OpenCode work stopped, so no setup command can still
 * be writing), drop the ticket's setup folder with its package caches. A failure
 * here never undoes the cancel; the folder is only disk space.
 */
async function releaseCanceledTicketSetupFolder(ticketId: string): Promise<void> {
  try {
    await removeCanceledExecutionSetupFolder(ticketId)
  } catch (error) {
    // Startup retries leftovers of canceled tickets (`sweepCanceledExecutionSetupFolders`).
    console.warn(`[workflow] Could not remove the execution setup folder of canceled ticket ${logSafe(ticketId)}:`, logSafeError(error))
  }
}

async function attemptCancellationCleanup(
  ticketId: string,
  actor: WorkflowActor,
  sendEvent: (event: TicketEvent) => void,
): Promise<void> {
  const state = resolveSnapshotState(actor.getSnapshot())
  if (state !== 'CANCELED' && !isTicketCancellationPending(ticketId)) return
  if (cancellationCleanupInFlight.has(ticketId)) return

  const claim = Symbol(ticketId)
  cancellationCleanupInFlight.set(ticketId, claim)
  let dispatchedCancel = false
  const cancellationGeneration = getTicketCancellationGeneration(ticketId)
  const isCancellationStillOwned = () => (
    getTicketCancellationGeneration(ticketId) === cancellationGeneration
    && (resolveSnapshotState(actor.getSnapshot()) === 'CANCELED'
      || isTicketCancellationPending(ticketId))
  )
  try {
    const sessionsStopped = await abortTicketSessions(ticketId)
    // Retry can supersede this pass during the awaited remote stop. Do not
    // clear question windows belonging to that newer run either.
    if (resolveSnapshotState(actor.getSnapshot()) !== 'CANCELED'
      && !isTicketCancellationPending(ticketId)) {
      clearCancellationCleanupRetry(ticketId)
      return
    }
    const windowsCleared = sessionsStopped
      ? await clearTicketWindows(
        ticketId,
        'ticket_canceled',
        'The ticket was canceled while the question was open.',
        isCancellationStillOwned,
      )
      : false
    if (!sessionsStopped || !windowsCleared) {
      // An explicit Retry may have completed while the remote stop was in
      // flight. Do not leave a stale retry timer behind after that newer run
      // has cleared the durable cancellation fence.
      if (resolveSnapshotState(actor.getSnapshot()) !== 'CANCELED'
        && !isTicketCancellationPending(ticketId)) {
        clearCancellationCleanupRetry(ticketId)
        return
      }
      console.warn(`[workflow] Could not confirm cancellation cleanup for ticket ${logSafe(ticketId)}; retaining remote-session state`)
      scheduleCancellationCleanupRetry(ticketId, () => {
        void attemptCancellationCleanup(ticketId, actor, sendEvent)
      })
      return
    }

    const cleanupState = resolveSnapshotState(actor.getSnapshot())
    if (cleanupState === 'CANCELED') {
      clearCancellationCleanupRetry(ticketId)
      cleanupTicketState(ticketId)
      await releaseCanceledTicketSetupFolder(ticketId)
      return
    }
    if (!isTicketCancellationPending(ticketId)) {
      // The explicit Retry path owns the new run once it clears this marker;
      // the old cancellation pass must not send CANCEL into that run.
      clearCancellationCleanupRetry(ticketId)
      return
    }

    // The marker remains in force until the actor accepts CANCEL. Keep the
    // in-flight guard across actor.send: subscriptions notify the runner
    // synchronously, and the finally block below starts the one terminal pass
    // after this attempt has released the guard.
    try {
      // Keep the check adjacent to the event dispatch as well as immediately
      // after the awaited cleanup. This is the hand-off point where an
      // explicit Retry could otherwise be superseded by a stale CANCEL.
      const dispatchState = resolveSnapshotState(actor.getSnapshot())
      if (dispatchState === 'CANCELED') {
        clearCancellationCleanupRetry(ticketId)
        cleanupTicketState(ticketId)
        await releaseCanceledTicketSetupFolder(ticketId)
        return
      }
      if (!isTicketCancellationPending(ticketId)) {
        clearCancellationCleanupRetry(ticketId)
        return
      }
      dispatchedCancel = true
      sendEvent({ type: 'CANCEL' })
      if (resolveSnapshotState(actor.getSnapshot()) !== 'CANCELED') {
        scheduleCancellationCleanupRetry(ticketId, () => {
          void attemptCancellationCleanup(ticketId, actor, sendEvent)
        })
      }
    } catch (error) {
      console.warn(`[workflow] Could not send CANCEL after confirmed cleanup for ticket ${logSafe(ticketId)}; retaining pending marker:`, logSafeError(error))
      scheduleCancellationCleanupRetry(ticketId, () => {
        void attemptCancellationCleanup(ticketId, actor, sendEvent)
      })
    }
  } catch (error) {
    console.warn(`[workflow] Cancellation cleanup failed for ticket ${logSafe(ticketId)}; retaining remote-session state:`, logSafeError(error))
    scheduleCancellationCleanupRetry(ticketId, () => {
      void attemptCancellationCleanup(ticketId, actor, sendEvent)
    })
  } finally {
    // Only this pass's own claim: the state can have been reset under a pass
    // still finishing, and a newer pass's claim must survive this one ending.
    if (cancellationCleanupInFlight.get(ticketId) === claim) cancellationCleanupInFlight.delete(ticketId)
    if (dispatchedCancel
      && resolveSnapshotState(actor.getSnapshot()) === 'CANCELED'
      && !cancellationCleanupRetryTimers.has(ticketId)) {
      void attemptCancellationCleanup(ticketId, actor, sendEvent)
    }
  }
}

/** Redrive a durable failed-cancel marker while the actor is still non-terminal. */
export function schedulePendingCancellationCleanupRetry(
  ticketId: string,
  actor: WorkflowActor,
  sendEvent: (event: TicketEvent) => void,
): void {
  if (!isTicketCancellationPending(ticketId)) return
  if (cancellationCleanupInFlight.has(ticketId) || cancellationCleanupRetryTimers.has(ticketId)) return
  scheduleCancellationCleanupRetry(ticketId, () => {
    void attemptCancellationCleanup(ticketId, actor, sendEvent)
  })
}

function startCodingPhase(
  ticketId: string,
  actor: ReturnType<typeof createActor<typeof ticketMachine>>,
  sendEvent: (event: TicketEvent) => void,
) {
  const snapshot = actor.getSnapshot()
  const state = resolveSnapshotState(snapshot)
  const key = `${ticketId}:CODING`

  if (isRuntimeStopping() || state !== 'CODING' || runningPhases.has(key) || isTicketCancellationPending(ticketId)) return

  const signal = getOrCreateAbortSignal(ticketId)
  const context = snapshot.context

  runningPhases.add(key)
  handleCoding(ticketId, context, sendEvent, signal)
    .catch(err => {
      if (isCancellationError(err, signal)) return
      const errMsg = getErrorMessage(err)
      emitPhaseLog(ticketId, context.externalId, 'CODING', 'error', errMsg)
      sendEvent(buildWorkflowErrorEvent(errMsg, ['CODING_FAILED'], err))
    })
    .finally(() => {
      runningPhases.delete(key)

      // CODING self-transitions after each successful bead. Re-check the actor
      // once the current pass unwinds so the next bead can start.
      queueMicrotask(() => {
        startCodingPhase(ticketId, actor, sendEvent)
      })
    })
}

export function attachWorkflowRunner(
  ticketId: string,
  actor: ReturnType<typeof createActor<typeof ticketMachine>>,
  sendEvent: (event: TicketEvent) => void,
  options?: { processInitialSnapshot?: boolean },
) {
  let previousState: string | undefined
  const processSnapshot = (snapshot: ReturnType<typeof actor.getSnapshot>) => {
    const state = resolveSnapshotState(snapshot)
    if (previousState && previousState !== state && isWorkflowPhaseId(previousState)
      && state !== 'BLOCKED_ERROR' && state !== 'CANCELED') {
      expirePhaseRetryNote(ticketId, previousState)
    }
    previousState = state
    const context = snapshot.context
    const key = `${ticketId}:${state}`

    // When the ticket reaches CANCELED, abort all running work
    if (state === 'CANCELED') {
      cancelTicket(ticketId)
      if (!cancellationCleanupInFlight.has(ticketId) && !cancellationCleanupRetryTimers.has(ticketId)) {
        void attemptCancellationCleanup(ticketId, actor, sendEvent)
      }
      return
    }

    if (state === 'COMPLETED') {
      clearCancellationCleanupRetry(ticketId)
      cleanupTicketState(ticketId)
      return
    }

    // A failed cancel can leave the actor in its original live phase. The
    // durable marker is itself the restart-safe work queue: retry cleanup
    // before the phase gate so no planning or coding handler can start again.
    if (isTicketCancellationPending(ticketId)) {
      schedulePendingCancellationCleanupRetry(ticketId, actor, sendEvent)
      return
    }

    // A transition made while the server stops is stored; the next start runs its phase.
    if (isRuntimeStopping() || runningPhases.has(key)) return

    const signal = getOrCreateAbortSignal(ticketId)

    if (isMockOpenCodeMode() && isWorkflowPhaseId(state)) {
      // The own-key workflow check above restricts access to our static, exhaustive handler record.
      // nosemgrep: javascript.lang.security.audit.unsafe-dynamic-method.unsafe-dynamic-method
      const mockHandler = mockLifecycleHandlers[state]
      if (mockHandler) {
        runningPhases.add(key)
        mockHandler(ticketId, context, sendEvent)
          .catch((err: unknown) => {
            if (isCancellationError(err, signal)) return
            const errMsg = getErrorMessage(err)
            emitPhaseLog(ticketId, context.externalId, state, 'error', errMsg)
            sendEvent(buildWorkflowErrorEvent(errMsg, ['MOCK_LIFECYCLE_FAILED'], err))
          })
          .finally(() => {
            runningPhases.delete(key)
          })
      }
      return
    }

    if (state === 'SCANNING_RELEVANT_FILES') {
      runningPhases.add(key)
        handleRelevantFilesScan(ticketId, context, sendEvent, signal)
        .catch((err: unknown) => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'SCANNING_RELEVANT_FILES', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['RELEVANT_FILES_SCAN_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'COUNCIL_DELIBERATING') {
      runningPhases.add(key)
      handleInterviewDeliberate(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          const codes = err instanceof OpenCodeUnavailableError
            ? ['OPENCODE_UNREACHABLE']
            : err instanceof TicketWorkspaceNotInitializedError
              ? ['WORKSPACE_NOT_INITIALIZED']
              : ['QUORUM_NOT_MET']
          emitPhaseLog(ticketId, context.externalId, 'COUNCIL_DELIBERATING', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, codes, err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'COUNCIL_VOTING_INTERVIEW') {
      if (phaseIntermediate.has(`${ticketId}:interview`) || tryRecoverPhaseIntermediate(ticketId, context, 'interview', false)) {
        runningPhases.add(key)
        handleInterviewVote(ticketId, context, sendEvent, signal)
          .catch(err => {
            if (isCancellationError(err, signal)) return
            const errMsg = getErrorMessage(err)
            emitPhaseLog(ticketId, context.externalId, 'COUNCIL_VOTING_INTERVIEW', 'error', errMsg)
            sendEvent(buildWorkflowErrorEvent(errMsg, ['QUORUM_NOT_MET'], err))
          })
          .finally(() => {
            runningPhases.delete(key)
          })
      } else {
        sendEvent({ type: 'ERROR', message: ERR_DELIBERATION_DATA_LOST, codes: ['INTERMEDIATE_DATA_LOST'] })
      }
    } else if (state === 'COMPILING_INTERVIEW') {
      if (context.lockedFastTrackEnabled) {
        runningPhases.add(key)
        handleFastTrackInterview(ticketId, context, sendEvent, signal)
          .catch(err => {
            if (isCancellationError(err, signal)) return
            const errMsg = getErrorMessage(err)
            emitPhaseLog(ticketId, context.externalId, 'COMPILING_INTERVIEW', 'error', errMsg)
            sendEvent(buildWorkflowErrorEvent(errMsg, ['FAST_TRACK_INTERVIEW_FAILED'], err))
          })
          .finally(() => {
            runningPhases.delete(key)
          })
      } else if (phaseIntermediate.has(`${ticketId}:interview`) || tryRecoverPhaseIntermediate(ticketId, context, 'interview', true)) {
        runningPhases.add(key)
        handleInterviewCompile(ticketId, context, sendEvent, signal)
          .catch(err => {
            if (isCancellationError(err, signal)) return
            const errMsg = getErrorMessage(err)
            emitPhaseLog(ticketId, context.externalId, 'COMPILING_INTERVIEW', 'error', errMsg)
            sendEvent(buildWorkflowErrorEvent(errMsg, [], err))
          })
          .finally(() => {
            runningPhases.delete(key)
          })
      } else {
        sendEvent({ type: 'ERROR', message: ERR_DELIBERATION_DATA_LOST, codes: ['INTERMEDIATE_DATA_LOST'] })
      }
    } else if (state === 'WAITING_INTERVIEW_ANSWERS') {
      // Start PROM4 session if not already running
      const qaInitKey = `${ticketId}:interview_qa_init`
      if ((!interviewQASessions.has(ticketId) || hasInterviewRecoveryRequested(ticketId)) && !runningPhases.has(qaInitKey)) {
        runningPhases.add(qaInitKey)
        handleInterviewQAStart(ticketId, context, sendEvent, signal)
          .catch(err => {
            if (isCancellationError(err, signal)) return
            const errMsg = getErrorMessage(err)
            emitPhaseLog(ticketId, context.externalId, 'WAITING_INTERVIEW_ANSWERS', 'error', errMsg)
            sendEvent(buildWorkflowErrorEvent(errMsg, ['PROM4_INIT_FAILED'], err))
          })
          .finally(() => {
            runningPhases.delete(qaInitKey)
          })
      }
    } else if (state === 'VERIFYING_INTERVIEW_COVERAGE') {
      runningPhases.add(key)
      handleCoverageVerification(ticketId, context, sendEvent, 'interview', signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'VERIFYING_INTERVIEW_COVERAGE', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['COVERAGE_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'DRAFTING_PRD') {
      runningPhases.add(key)
      handlePrdDraft(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'DRAFTING_PRD', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['QUORUM_NOT_MET'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'COUNCIL_VOTING_PRD') {
      if (phaseIntermediate.has(`${ticketId}:prd`) || tryRecoverPhaseIntermediate(ticketId, context, 'prd', false)) {
        runningPhases.add(key)
        handlePrdVote(ticketId, context, sendEvent, signal)
          .catch(err => {
            if (isCancellationError(err, signal)) return
            const errMsg = getErrorMessage(err)
            emitPhaseLog(ticketId, context.externalId, 'COUNCIL_VOTING_PRD', 'error', errMsg)
            sendEvent(buildWorkflowErrorEvent(errMsg, ['QUORUM_NOT_MET'], err))
          })
          .finally(() => {
            runningPhases.delete(key)
          })
      } else {
        sendEvent({ type: 'ERROR', message: ERR_PRD_DATA_LOST, codes: ['INTERMEDIATE_DATA_LOST'] })
      }
    } else if (state === 'REFINING_PRD') {
      if (phaseIntermediate.has(`${ticketId}:prd`) || tryRecoverPhaseIntermediate(ticketId, context, 'prd', true)) {
        runningPhases.add(key)
        handlePrdRefine(ticketId, context, sendEvent, signal)
          .catch(err => {
            if (isCancellationError(err, signal)) return
            const errMsg = getErrorMessage(err)
            emitPhaseLog(ticketId, context.externalId, 'REFINING_PRD', 'error', errMsg)
            sendEvent(buildWorkflowErrorEvent(errMsg, [], err))
          })
          .finally(() => {
            runningPhases.delete(key)
          })
      } else {
        sendEvent({ type: 'ERROR', message: ERR_PRD_DATA_LOST, codes: ['INTERMEDIATE_DATA_LOST'] })
      }
    } else if (state === 'VERIFYING_PRD_COVERAGE') {
      runningPhases.add(key)
      handleCoverageVerification(ticketId, context, sendEvent, 'prd', signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'VERIFYING_PRD_COVERAGE', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['COVERAGE_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'DRAFTING_BEADS') {
      runningPhases.add(key)
      handleBeadsDraft(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'DRAFTING_BEADS', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['QUORUM_NOT_MET'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'COUNCIL_VOTING_BEADS') {
      if (phaseIntermediate.has(`${ticketId}:beads`) || tryRecoverPhaseIntermediate(ticketId, context, 'beads', false)) {
        runningPhases.add(key)
        handleBeadsVote(ticketId, context, sendEvent, signal)
          .catch(err => {
            if (isCancellationError(err, signal)) return
            const errMsg = getErrorMessage(err)
            emitPhaseLog(ticketId, context.externalId, 'COUNCIL_VOTING_BEADS', 'error', errMsg)
            sendEvent(buildWorkflowErrorEvent(errMsg, ['QUORUM_NOT_MET'], err))
          })
          .finally(() => {
            runningPhases.delete(key)
          })
      } else {
        sendEvent({ type: 'ERROR', message: ERR_BEADS_DATA_LOST, codes: ['INTERMEDIATE_DATA_LOST'] })
      }
    } else if (state === 'REFINING_BEADS') {
      if (phaseIntermediate.has(`${ticketId}:beads`) || tryRecoverPhaseIntermediate(ticketId, context, 'beads', true)) {
        runningPhases.add(key)
        handleBeadsRefine(ticketId, context, sendEvent, signal)
          .catch(err => {
            if (isCancellationError(err, signal)) return
            const errMsg = getErrorMessage(err)
            emitPhaseLog(ticketId, context.externalId, 'REFINING_BEADS', 'error', errMsg)
            sendEvent(buildWorkflowErrorEvent(errMsg, [], err))
          })
          .finally(() => {
            runningPhases.delete(key)
          })
      } else {
        sendEvent({ type: 'ERROR', message: ERR_BEADS_DATA_LOST, codes: ['INTERMEDIATE_DATA_LOST'] })
      }
    } else if (state === 'VERIFYING_BEADS_COVERAGE') {
      runningPhases.add(key)
      handleCoverageVerification(ticketId, context, sendEvent, 'beads', signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'VERIFYING_BEADS_COVERAGE', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['COVERAGE_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'EXPANDING_BEADS') {
      runningPhases.add(key)
      handleBeadsExpansion(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'EXPANDING_BEADS', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['EXPANSION_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'PRE_FLIGHT_CHECK') {
      runningPhases.add(key)
      handlePreFlight(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'PRE_FLIGHT_CHECK', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['PREFLIGHT_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'GENERATING_EXECUTION_SETUP_PLAN') {
      runningPhases.add(key)
      handleExecutionSetupPlanGeneration(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'GENERATING_EXECUTION_SETUP_PLAN', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['EXECUTION_SETUP_PLAN_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'PREPARING_EXECUTION_ENV') {
      runningPhases.add(key)
      handleExecutionSetup(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'PREPARING_EXECUTION_ENV', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['EXECUTION_SETUP_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'CODING') {
      startCodingPhase(ticketId, actor, sendEvent)
    } else if (state === 'RUNNING_FINAL_TEST') {
      runningPhases.add(key)
      handleFinalTest(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'RUNNING_FINAL_TEST', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['TESTS_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'GENERATING_QA_CHECKLIST') {
      runningPhases.add(key)
      handleManualQaChecklistGeneration(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'GENERATING_QA_CHECKLIST', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['MANUAL_QA_CHECKLIST_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'WAITING_MANUAL_QA') {
      runningPhases.add(key)
      resumeFailedManualQaSubmission(ticketId, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          if (err?.manualQaErrorReported === true) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'WAITING_MANUAL_QA', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, [typeof err?.code === 'string' ? err.code : 'MANUAL_QA_SUBMISSION_RESUME_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'INTEGRATING_CHANGES') {
      runningPhases.add(key)
      handleIntegration(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'INTEGRATING_CHANGES', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['INTEGRATION_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'CREATING_PULL_REQUEST') {
      runningPhases.add(key)
      handleCreatePullRequest(ticketId, context, sendEvent, signal)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'CREATING_PULL_REQUEST', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['PULL_REQUEST_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    } else if (state === 'CLEANING_ENV') {
      runningPhases.add(key)
      handleCleanup(ticketId, context, sendEvent)
        .catch(err => {
          if (isCancellationError(err, signal)) return
          const errMsg = getErrorMessage(err)
          emitPhaseLog(ticketId, context.externalId, 'CLEANING_ENV', 'error', errMsg)
          sendEvent(buildWorkflowErrorEvent(errMsg, ['CLEANUP_FAILED'], err))
        })
        .finally(() => {
          runningPhases.delete(key)
        })
    }
  }

  actor.subscribe(processSnapshot)

  // XState subscriptions added after actor.start() do not replay the current
  // restored snapshot. Hydrated tickets need the active state to be processed
  // immediately after the runner is attached, otherwise work can sit idle until
  // some unrelated event arrives.
  if (options?.processInitialSnapshot !== false) {
    processSnapshot(actor.getSnapshot())
  }
}
