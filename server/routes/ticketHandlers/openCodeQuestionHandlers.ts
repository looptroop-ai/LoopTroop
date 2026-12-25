import type { Context } from 'hono'
import { buildOpenCodeQuestionLogIdentity, type OpenCodeQuestionLogAction } from '@shared/logIdentity'
import { listOpenCodeSessionsForTicket } from '../../opencode/sessionManager'
import { logSafe, logSafeError } from '../../lib/logSafe'
import { getOpenCodeAdapter } from '../../opencode/factory'
import { broadcaster } from '../../sse/broadcaster'
import { appendLogEvent, createLogEvent, shouldSkipLogEvent } from '../../log/executionLog'
import {
  getTicketContext,
  listNonTerminalTicketRefs,
} from '../../storage/tickets'
import { getErrorMessage } from '@shared/typeGuards'
import {
  emitRoutePhaseLog,
  getRequiredRouteParam,
  getTicketParam,
} from './routeUtils'
import {
  opencodeQuestionReplySchema,
  opencodeQuestionSkipSchema,
  opencodeQuestionTimerStopSchema,
} from './schemas'
import { normalizeSkipReason } from '@shared/skipReceipt'
import type { AiQuestionTimerState } from '@shared/aiQuestions'
import {
  attachRequest,
  claimRequestForReply,
  getTicketQuestionState,
  markRequestReplied,
  markRequestSkipped,
  UNTRACKED_CLAIM_ID,
  reconcileAgainstPending,
  releaseRequestClaim,
  stopTicketTimers,
} from '../../workflow/questionWindows'
import { resolveAiQuestionSettings } from '../../workflow/phases/helpers'
import { resolveStoredWorkflowPhase, type WorkflowPhaseId } from '@shared/workflowMeta'

function emitOpenCodeQuestionLog(
  ticketId: string,
  phase: WorkflowPhaseId,
  content: string,
  data: {
    requestId: string
    sessionId?: string
    modelId?: string
    phaseAttempt?: number
    kind?: 'session' | 'error'
    type?: 'info' | 'error'
    action: OpenCodeQuestionLogAction
  },
) {
  const timestamp = new Date().toISOString()
  const logType = data.type ?? (data.kind === 'error' ? 'error' : 'info')
  const source = data.kind === 'error' ? 'error' : data.modelId ? `model:${data.modelId}` as const : 'opencode'
  const identity = buildOpenCodeQuestionLogIdentity({
    sessionId: data.sessionId,
    requestId: data.requestId,
    action: data.action,
  })
  const structuredExtra = {
    audience: 'ai' as const,
    kind: data.kind ?? 'session',
    op: 'append' as const,
    streaming: false,
    entryId: identity.entryId,
    fingerprint: identity.fingerprint,
    ...(data.modelId ? { modelId: data.modelId } : {}),
    ...(data.sessionId ? { sessionId: data.sessionId } : {}),
    ...(typeof data.phaseAttempt === 'number' && Number.isFinite(data.phaseAttempt) ? { phaseAttempt: data.phaseAttempt } : {}),
  }
  const emissionData = {
    ticketId,
    requestId: data.requestId,
    fingerprint: identity.fingerprint,
    timestamp,
    ...(typeof data.phaseAttempt === 'number' && Number.isFinite(data.phaseAttempt) ? { phaseAttempt: data.phaseAttempt } : {}),
  }
  // Built once, and its attempt handed to the append: each build could otherwise look the attempt up in the database.
  const event = createLogEvent(
    ticketId,
    logType,
    phase,
    content,
    emissionData,
    source,
    phase,
    structuredExtra,
  )
  if (shouldSkipLogEvent(ticketId, phase, event)) {
    return
  }

  broadcaster.broadcast(ticketId, 'log', { ...event })
  appendLogEvent(
    ticketId,
    logType,
    phase,
    content,
    emissionData,
    source,
    phase,
    { ...structuredExtra, phaseAttempt: event.phaseAttempt },
  )
}

/**
 * What is outstanding for a ticket, reconciled against OpenCode.
 *
 * The window store is the live record and the adapter is the authority. A poll
 * that succeeds is allowed to prune: anything OpenCode no longer lists was
 * resolved somewhere this process could not see, and showing it would leave a
 * question on screen that nobody can answer. A poll that *fails* prunes nothing
 * — an unreachable server is not evidence that a question went away.
 */
async function getTicketPendingOpenCodeQuestions(ticketId: string) {
  const ticketContext = getTicketContext(ticketId)
  if (!ticketContext) return null

  const sessions = listOpenCodeSessionsForTicket(ticketId, ['active'])
  const sessionsById = new Map(sessions.map((session) => [session.sessionId, session]))
  const knownBeforeListing = new Set(getTicketQuestionState(ticketId).requests.map((request) => request.requestId))

  try {
    const adapter = getOpenCodeAdapter()
    // The question endpoint is location-scoped. Ask once per active session so
    // the adapter can resolve OpenCode's trusted session directory; the ticket's
    // attached project root is not necessarily the session's worktree.
    const listed = await Promise.allSettled(
      sessions.map((session) => adapter.listPendingQuestions(undefined, undefined, session.sessionId)),
    )
    const successfullyListedSessionIds = new Set<string>()
    const pending = listed.flatMap((result, index) => {
      const session = sessions[index]
      if (result.status === 'fulfilled') {
        if (session) successfullyListedSessionIds.add(session.sessionId)
        return result.value
      }
      console.warn(`[questions] Could not list pending questions for session ${logSafe(session?.sessionId ?? 'unknown')}:`, logSafeError(result.reason))
      return []
    })
    const live = pending.filter((request) => sessionsById.has(request.sessionID))
    // A failed listing is not evidence that that session resolved its questions,
    // but successful sessions are still authoritative for their own rows. With
    // no active sessions, preserve the previous all-prune behavior.
    // A question the stream delivered while the listing ran is missing from it
    // without being resolved. Pruning it would also bar it from coming back.
    const arrivedMeanwhile = getTicketQuestionState(ticketId).requests
      .map((request) => request.requestId)
      .filter((requestId) => !knownBeforeListing.has(requestId))
    reconcileAgainstPending(
      ticketId,
      new Set([...live.map((request) => request.id), ...arrivedMeanwhile]),
      sessions.length > 0 ? successfullyListedSessionIds : undefined,
    )

    // Anything OpenCode has that no window covers arrived while this process was
    // not listening — a restart, or a stream frame that never landed. Arm it now
    // rather than leaving a question with no clock on it.
    const known = new Set(getTicketQuestionState(ticketId).requests.map((request) => request.requestId))
    for (const request of live) {
      if (known.has(request.id)) continue
      const session = sessionsById.get(request.sessionID)
      attachRequest({
        ticketId,
        sessionId: request.sessionID,
        requestId: request.id,
        memberId: session?.memberId ?? null,
        // A session row stores its phase as free text, so it is checked against
        // the known statuses. The ticket's own status is the fallback rather than
        // dropping the question: an unclocked question waits forever, which is
        // the failure this path exists to stop.
        phase: resolveStoredWorkflowPhase(session?.phase, ticketContext.localTicket.status),
        phaseAttempt: session?.phaseAttempt ?? 1,
        windowMs: resolveAiQuestionSettings(ticketId).windowMs,
        questions: request.questions,
        tool: request.tool,
      })
    }
  } catch {
    // Fall through to whatever the window store already knows.
  }

  const state = getTicketQuestionState(ticketId)
  return state.requests.map((request) => ({
    type: 'opencode_question' as const,
    action: 'asked' as const,
    ticketId,
    ticketExternalId: ticketContext.externalId,
    ticketTitle: ticketContext.localTicket.title,
    status: ticketContext.localTicket.status,
    phase: request.phase,
    phaseAttempt: request.phaseAttempt,
    modelId: request.memberId ?? undefined,
    sessionId: request.sessionId,
    requestId: request.requestId,
    questions: request.questions,
    questionCount: request.questionCount,
    tool: request.tool,
    timerKey: request.timerKey,
    timestamp: request.receivedAt,
  }))
}

async function findPendingOpenCodeQuestionForTicket(ticketId: string, requestId: string) {
  const questions = await getTicketPendingOpenCodeQuestions(ticketId)
  if (!questions) return null
  return questions.find((request) => request.requestId === requestId) ?? null
}

export async function handleListOpenCodeQuestions(c: Context) {
  const ticketId = getTicketParam(c)
  if (!getTicketContext(ticketId)) return c.json({ error: 'Ticket not found' }, 404)

  try {
    const questions = await getTicketPendingOpenCodeQuestions(ticketId)
    if (!questions) return c.json({ error: 'Ticket not found' }, 404)
    return c.json({ questions, timer: getTicketQuestionState(ticketId).timer })
  } catch (err) {
    const message = getErrorMessage(err)
    // The ticket may have gone, or hold a status that is not a declared one.
    // The failure still has to be logged against something real, and reading the
    // row (not building the whole ticket) cannot fail in turn and hide this error.
    emitRoutePhaseLog(ticketId, resolveStoredWorkflowPhase(getTicketContext(ticketId)?.localTicket.status), 'error', `Failed to list OpenCode questions: ${message}`)
    return c.json({ error: 'Failed to list OpenCode questions', details: message }, 500)
  }
}

async function resolveQuestionSessionDirectory(
  adapter: ReturnType<typeof getOpenCodeAdapter>,
  sessionId: string,
): Promise<string> {
  const session = await adapter.getSession(sessionId)
  const directory = session?.directory ?? session?.projectPath
  if (!directory) throw new Error(`OpenCode session ${sessionId} has no trusted worktree directory`)
  return directory
}

/** Tickets asked at once, so one slow OpenCode answer does not hold up every ticket after it. */
const LIST_ALL_CONCURRENCY = 8

export async function handleListAllOpenCodeQuestions(c: Context) {
  const questions: NonNullable<Awaited<ReturnType<typeof getTicketPendingOpenCodeQuestions>>> = []
  const timers: Record<string, AiQuestionTimerState> = {}
  const errors: Array<{ ticketId: string; message: string }> = []

  const ticketIds = listNonTerminalTicketRefs()
  const listed: Array<{ questions: typeof questions | null; timer: AiQuestionTimerState | null } | { error: string }> = []
  let nextTicket = 0
  await Promise.all(Array.from({ length: Math.min(LIST_ALL_CONCURRENCY, ticketIds.length) }, async () => {
    while (nextTicket < ticketIds.length) {
      const index = nextTicket++
      const ticketId = ticketIds[index]!
      try {
        const ticketQuestions = await getTicketPendingOpenCodeQuestions(ticketId)
        listed[index] = { questions: ticketQuestions, timer: getTicketQuestionState(ticketId).timer }
      } catch (err) {
        listed[index] = { error: getErrorMessage(err) }
      }
    }
  }))
  for (const [index, result] of listed.entries()) {
    const ticketId = ticketIds[index]!
    if ('error' in result) {
      errors.push({ ticketId, message: result.error })
    } else if (result.questions?.length) {
      questions.push(...result.questions)
      if (result.timer) timers[ticketId] = result.timer
    }
  }

  return c.json({
    questions,
    timers,
    ...(errors.length > 0 ? { errors } : {}),
  })
}

export async function handleReplyOpenCodeQuestion(c: Context) {
  const ticketId = getTicketParam(c)
  const requestId = getRequiredRouteParam(c, 'requestId')
  const ticketContext = getTicketContext(ticketId)
  if (!ticketContext) return c.json({ error: 'Ticket not found' }, 404)

  const body = await c.req.json().catch(() => ({}))
  const parsed = opencodeQuestionReplySchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Invalid question reply payload', details: parsed.error.flatten() }, 400)
  }

  const question = await findPendingOpenCodeQuestionForTicket(ticketId, requestId)
  if (!question) return c.json({ error: 'OpenCode question request not found for ticket' }, 404)

  // Claim before calling OpenCode. Expiry, cancellation and this answer all race
  // for the same request, and whoever loses must do nothing at all rather than
  // send a second verdict for a question that already has one. The id is what
  // completes the claim afterwards — resolving it by claiming a second time
  // could never succeed, because the request is no longer pending.
  const claimId = claimRequestForReply(ticketId, question.sessionId, requestId)
  if (!claimId) {
    return c.json({ error: 'That question was already resolved' }, 409)
  }

  try {
    const adapter = getOpenCodeAdapter()
    await resolveQuestionSessionDirectory(adapter, question.sessionId)
    await adapter.replyQuestion(requestId, parsed.data.answers, undefined, undefined, question.sessionId)
    if (!markRequestReplied(ticketId, question.sessionId, requestId, claimId) && claimId !== UNTRACKED_CLAIM_ID) {
      // Closed while OpenCode was being told: its session ended, or a person
      // stopped its model. That close wrote the record and told the screen.
      return c.json({ error: 'That question was closed before your answer was recorded' }, 409)
    }
    emitOpenCodeQuestionLog(ticketId, question.phase, '[QUESTION] AI question answered.', {
      requestId,
      sessionId: question.sessionId,
      modelId: question.modelId,
      phaseAttempt: question.phaseAttempt,
      action: 'replied',
    })
    broadcaster.broadcast(ticketId, 'needs_input', {
      type: 'opencode_question_resolved',
      action: 'replied',
      ticketId,
      requestId,
      sessionId: question.sessionId,
      timestamp: new Date().toISOString(),
    })
    return c.json({ success: true })
  } catch (err) {
    releaseRequestClaim(ticketId, question.sessionId, requestId, claimId)
    const message = getErrorMessage(err)
    emitOpenCodeQuestionLog(ticketId, question.phase, `[ERROR] Failed to answer OpenCode question: ${message}`, {
      requestId,
      sessionId: question.sessionId,
      modelId: question.modelId,
      phaseAttempt: question.phaseAttempt,
      kind: 'error',
      type: 'error',
      action: 'reply_failed',
    })
    return c.json({ error: 'Failed to answer OpenCode question', details: message }, 500)
  }
}

export async function handleRejectOpenCodeQuestion(c: Context) {
  const ticketId = getTicketParam(c)
  const requestId = getRequiredRouteParam(c, 'requestId')
  const ticketContext = getTicketContext(ticketId)
  if (!ticketContext) return c.json({ error: 'Ticket not found' }, 404)

  const body = await c.req.json().catch(() => ({}))
  const parsed = opencodeQuestionSkipSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Invalid question skip payload', details: parsed.error.flatten() }, 400)
  }
  const reason = normalizeSkipReason(parsed.data.reason ?? null)

  const question = await findPendingOpenCodeQuestionForTicket(ticketId, requestId)
  if (!question) return c.json({ error: 'OpenCode question request not found for ticket' }, 404)

  const claimId = claimRequestForReply(ticketId, question.sessionId, requestId)
  if (!claimId) {
    return c.json({ error: 'That question was already resolved' }, 409)
  }

  try {
    const adapter = getOpenCodeAdapter()
    await resolveQuestionSessionDirectory(adapter, question.sessionId)
    await adapter.rejectQuestion(requestId, undefined, undefined, question.sessionId)
    // Written after the rejection lands, so the trail never records a decision
    // OpenCode was never told about.
    if (!markRequestSkipped(ticketId, question.sessionId, requestId, reason, claimId) && claimId !== UNTRACKED_CLAIM_ID) {
      // Closed while OpenCode was being told, as for an answer.
      return c.json({ error: 'That question was closed before your skip was recorded' }, 409)
    }
    const receiptLine = reason ? ` Reason: ${reason}` : ''
    emitOpenCodeQuestionLog(ticketId, question.phase, `[QUESTION] AI question skipped.${receiptLine}`, {
      requestId,
      sessionId: question.sessionId,
      modelId: question.modelId,
      phaseAttempt: question.phaseAttempt,
      action: 'rejected',
    })
    broadcaster.broadcast(ticketId, 'needs_input', {
      type: 'opencode_question_resolved',
      action: 'rejected',
      ticketId,
      requestId,
      sessionId: question.sessionId,
      resolution: 'user_skipped',
      timestamp: new Date().toISOString(),
    })
    return c.json({ success: true })
  } catch (err) {
    releaseRequestClaim(ticketId, question.sessionId, requestId, claimId)
    const message = getErrorMessage(err)
    emitOpenCodeQuestionLog(ticketId, question.phase, `[ERROR] Failed to skip OpenCode question: ${message}`, {
      requestId,
      sessionId: question.sessionId,
      modelId: question.modelId,
      phaseAttempt: question.phaseAttempt,
      kind: 'error',
      type: 'error',
      action: 'reject_failed',
    })
    return c.json({ error: 'Failed to skip OpenCode question', details: message }, 500)
  }
}

/**
 * A person is dealing with this, so the clock stops.
 *
 * Every way of engaging arrives here — switching model tabs, moving between
 * questions, focusing an answer field, pressing Stop timer. The client fires it
 * once and remembers it did; a second call returns the same state rather than an
 * error, because a keystroke is not a failure.
 *
 * There is no matching resume. Stopping is a statement that a human has this,
 * and the ways out of it are answering and skipping.
 */
export async function handleStopOpenCodeQuestionTimer(c: Context) {
  const ticketId = getTicketParam(c)
  const ticketContext = getTicketContext(ticketId)
  if (!ticketContext) return c.json({ error: 'Ticket not found' }, 404)

  const body = await c.req.json().catch(() => ({}))
  const parsed = opencodeQuestionTimerStopSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Invalid stop payload', details: parsed.error.flatten() }, 400)
  }

  const timers = stopTicketTimers(ticketId, 'user')
  return c.json({ success: true, timers, timer: getTicketQuestionState(ticketId).timer })
}
