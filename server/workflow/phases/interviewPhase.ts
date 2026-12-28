import { resolvePhaseAttempt } from '../../storage/ticketPhaseAttempts'
import { expirePhaseRetryNote } from '../retryNotes'
import { OpenCodeUnavailableError, TicketWorkspaceNotInitializedError } from '../../lib/workflowErrors'
import { logSafe, logSafeError } from '../../lib/logSafe'
import type { TicketContext, TicketEvent } from '../../machines/types'
import type { DraftResult, MemberOutcome, Vote, VotePresentationOrder } from '../../council/types'
import { CancelledError, throwIfAborted, VOTING_RUBRIC_INTERVIEW } from '../../council/types'
import { conductVoting, selectWinner } from '../../council/voter'
import { refineDraft } from '../../council/refiner'
import { requireWinnerDraft } from '../../council/draftUtils'
import { checkMemberResponseQuorum, checkQuorum } from '../../council/quorum'
import { deliberateInterview } from '../../phases/interview/deliberate'
import { generateDrafts } from '../../council/drafter'
import { FAST_TRACK_MAX_INTERVIEW_QUESTIONS } from '@shared/fastTrack'
import { attachStructuredRetryDiagnostic, buildStructuredRetryDiagnostic } from '../../lib/structuredRetryDiagnostics'
import { buildYamlDocument } from '../../structuredOutput/yamlUtils'
import { startInterviewSession, submitBatchToSession, type BatchResponse } from '../../phases/interview/qa'
import {
  listOpenCodeSessionsForTicket,
  SessionManager,
} from '../../opencode/sessionManager'
import { getPendingSessionContinuationForTicketPhase } from '../../opencode/sessionContinuation'
import { buildCompiledInterviewArtifact, requireCompiledInterviewArtifact } from '../../phases/interview/compiled'
import {
  buildCanonicalInterviewYaml,
  buildInterviewQuestionViews,
  buildPersistedBatch,
  completeInterviewBySkippingRemaining,
  resolveSkippedQuestionIdsForSkipAll,
  countCoverageFollowUpQuestions,
  createInterviewSessionSnapshot,
  INTERVIEW_QA_SESSION_ARTIFACT,
  INTERVIEW_SESSION_ARTIFACT,
  markInterviewSessionComplete,
  parseInterviewSessionSnapshot,
  recordBatchAnswers,
  recordPreparedBatch,
  serializeInterviewSessionSnapshot,
} from '../../phases/interview/sessionState'
import { buildMinimalContext, type TicketState } from '../../opencode/contextBuilder'
import { buildPromptFromTemplate, PROM2, PROM3, PROM_FAST_TRACK_INTERVIEW } from '../../prompts/index'
import { randomUUID } from 'node:crypto'
import { and, eq, exists, gt, lte } from 'drizzle-orm'
import { interviewBatchClaims, phaseArtifacts } from '../../db/schema'
import { getLatestPhaseArtifact, getTicketByRef, getTicketContext, getTicketPaths, insertPhaseArtifact, upsertLatestPhaseArtifact, countPhaseArtifacts, readTicketFile, removeTicketFile, writeTicketFile } from '../../storage/tickets'
import { compareAndSetLatestPhaseArtifact, forgetArtifactManifestFields } from '../../storage/ticketArtifacts'
import { isMockOpenCodeMode } from '../../opencode/factory'
import { credentialsWereSent, openCodeAuthAdvice } from '../../opencode/connection'
import { safeAtomicWriteWithin } from '../../io/atomicWrite'
import { readFileNoFollowSync } from '../../io/readFile'
import { resolveContainedPath } from '../../lib/containedPath'
import { broadcaster } from '../../sse/broadcaster'
import { resolve } from 'path'
import * as jsYaml from 'js-yaml'
import { normalizeInterviewQuestionsOutput, normalizeInterviewRefinementOutput, normalizeInterviewTurnOutput } from '../../structuredOutput'
import type { InterviewQuestionChange } from '@shared/interviewQuestions'
import type { InterviewSessionSnapshot } from '@shared/interviewSession'
import { cloneSnapshot, nowIso } from '../../phases/interview/interviewUtils'
import {
  buildInterviewUiRefinementDiffArtifact,
  buildInterviewUiRefinementDiffArtifactFromChanges,
} from '@shared/refinementDiffArtifacts'
import { calculateFollowUpLimit } from '../../phases/interview/followUpBudget'
import {
  deleteSkipReceiptsForAction,
  deriveSkipActionId,
  formatSkipReceiptLogLines,
  listSkipEvents,
  writeSkipReceipts,
} from '../skipReceipts'
import type { SkipActor } from '@shared/skipReceipt'
import { raceWithCancel, throwIfCancelled } from '../../lib/abort'
import { PROFILE_DEFAULTS } from '../../db/defaults'
import { persistUiRefinementDiffArtifact } from '../refinementDiffArtifacts'
import { persistUiArtifactCompanionArtifact } from '../artifactCompanions'
import { withStructuredRetryDiagnosticAttempt } from '@shared/structuredRetryDiagnostics'
import { getErrorMessage } from '@shared/typeGuards'

import { adapter, interviewQASessions, phaseIntermediate, SKIP_ALL_INTERVIEW_COVERAGE_RESPONSE, getOrCreateAbortSignal } from './state'
import {
  emitPhaseLog,
  emitModelSystemLog,
  emitAiMilestone,
  emitOpenCodeSessionLogs,
  emitOpenCodeStreamEvent,
  emitOpenCodePromptLog,
  emitDraftProgressInfoLog,
  applyDraftProgress,
  applyVoteProgress,
  createOpenCodeStreamState,
  resolveInterviewDraftSettings,
  resolveCouncilRuntimeSettings,
  resolveAiResponseTimeoutForTicket,
  resolveStructuredRetryRuntimeSettings,
  resolveStructuredRetryCountForTicket,
  resolveCouncilMembers,
  resolveImplementerMember,
  loadTicketDirContext,
  formatCouncilResolutionLog,
  formatDraftRoundSummary,
  summarizeDraftOutcomes,
  createPendingDrafts,
  upsertCouncilDraftArtifact,
  upsertCouncilVoteArtifact,
  emitCouncilDecisionLogs,
  buildCouncilQuorumErrorWithDiagnostics,
  buildStructuredMetadata,
  stringifyToolDetail,
  mapCouncilStageToStatus,
} from './helpers'
import type { OpenCodeStreamState } from './types'

const INTERVIEW_BATCH_IN_FLIGHT_ARTIFACT = 'interview_batch_in_flight'

function logInterviewBatchNormalization(
  ticketId: string,
  externalId: string,
  modelId: string,
  sessionId: string,
  batch: BatchResponse,
) {
  if (!batch.structuredOutput || (!batch.structuredOutput.repairWarnings.length && !batch.structuredOutput.autoRetryCount)) return
  const metadata = buildStructuredMetadata(batch.structuredOutput)
  const interventions = (metadata.interventions ?? []).map((intervention) => ({
    ...intervention,
    ...(intervention.technicalDetail ? { technicalDetail: stringifyToolDetail(intervention.technicalDetail, 1000) } : {}),
    ...(intervention.rawMessages ? { rawMessages: intervention.rawMessages.map((message) => stringifyToolDetail(message, 1000)) } : {}),
    ...(intervention.examples ? { examples: intervention.examples.map((example) => ({
      ...example,
      ...(example.before ? { before: stringifyToolDetail(example.before, 1000) } : {}),
      ...(example.after ? { after: stringifyToolDetail(example.after, 1000) } : {}),
    })) } : {}),
  }))
  const content = [
    'Interview output normalization:',
    ...interventions.filter((intervention) => intervention.stage !== 'retry')
      .map((intervention) => stringifyToolDetail(`${intervention.title}: ${intervention.exactCorrection ?? intervention.summary}`, 1000)),
    ...(metadata.autoRetryCount > 0 ? [`Interview output accepted after ${metadata.autoRetryCount} structured retry attempt(s).`] : []),
  ].join('\n')
  const structuredOutput = {
    ...metadata,
    repairWarnings: metadata.repairWarnings.map((warning) => stringifyToolDetail(warning, 1000)),
    ...(metadata.validationError ? { validationError: stringifyToolDetail(metadata.validationError, 1000) } : {}),
    interventions,
  }
  emitModelSystemLog(
    ticketId,
    externalId,
    'WAITING_INTERVIEW_ANSWERS',
    'info',
    content,
    modelId,
    { sessionId, structuredOutput },
  )
}

interface InterruptedInterviewBatch {
  originalSnapshot: InterviewSessionSnapshot
  answeredSnapshotFingerprint: string
}

export function readInterviewQASessionArtifact(ticketId: string): { sessionId: string; winnerId: string } | null {
  const artifact = getLatestPhaseArtifact(ticketId, INTERVIEW_QA_SESSION_ARTIFACT, 'WAITING_INTERVIEW_ANSWERS')
  if (!artifact) return null

  try {
    const parsed = JSON.parse(artifact.content) as { sessionId?: unknown; winnerId?: unknown }
    if (typeof parsed.sessionId !== 'string' || typeof parsed.winnerId !== 'string') {
      return null
    }
    return { sessionId: parsed.sessionId, winnerId: parsed.winnerId }
  } catch {
    return null
  }
}

export function readInterviewSessionSnapshotArtifact(ticketId: string): InterviewSessionSnapshot | null {
  const artifact = getLatestPhaseArtifact(ticketId, INTERVIEW_SESSION_ARTIFACT)
  return parseInterviewSessionSnapshot(artifact?.content)
}

export function writeInterviewSessionSnapshotArtifact(ticketId: string, snapshot: InterviewSessionSnapshot) {
  upsertLatestPhaseArtifact(
    ticketId,
    INTERVIEW_SESSION_ARTIFACT,
    'WAITING_INTERVIEW_ANSWERS',
    serializeInterviewSessionSnapshot(snapshot),
  )
}

const INTERVIEW_FAILED_SUBMISSION_ARTIFACT = 'interview_failed_submission'
const INTERVIEW_RETRY_REQUESTED_ARTIFACT = 'interview_retry_requested'

export function hasInterviewRecoveryRequested(ticketId: string): boolean {
  const pending = getPendingSessionContinuationForTicketPhase(ticketId, 'WAITING_INTERVIEW_ANSWERS')
  return Boolean(pending && listOpenCodeSessionsForTicket(ticketId, ['active']).some(session =>
    session.sessionId === pending.sessionId && session.phase === 'WAITING_INTERVIEW_ANSWERS'
    && session.phaseAttempt === resolvePhaseAttempt(ticketId, 'WAITING_INTERVIEW_ANSWERS')))
    || getLatestPhaseArtifact(ticketId, INTERVIEW_RETRY_REQUESTED_ARTIFACT, 'WAITING_INTERVIEW_ANSWERS')?.content === 'true'
}

function clearInterviewRecoveryArtifacts(ticketId: string): void {
  expirePhaseRetryNote(ticketId, 'WAITING_INTERVIEW_ANSWERS')
  const context = getTicketContext(ticketId)
  if (!context) return
  for (const artifactType of [INTERVIEW_FAILED_SUBMISSION_ARTIFACT, INTERVIEW_RETRY_REQUESTED_ARTIFACT]) {
    const artifact = getLatestPhaseArtifact(ticketId, artifactType, 'WAITING_INTERVIEW_ANSWERS')
    if (artifact) context.projectDb.delete(phaseArtifacts).where(eq(phaseArtifacts.id, artifact.id)).run()
  }
}

async function completeInterviewQASession(ticketId: string): Promise<void> {
  const session = interviewQASessions.get(ticketId) ?? readInterviewQASessionArtifact(ticketId)
  if (session) await new SessionManager(adapter).completeSession(session.sessionId)
  interviewQASessions.delete(ticketId)
  const context = getTicketContext(ticketId)
  const artifact = getLatestPhaseArtifact(ticketId, INTERVIEW_QA_SESSION_ARTIFACT, 'WAITING_INTERVIEW_ANSWERS')
  if (context && artifact) context.projectDb.delete(phaseArtifacts).where(and(
    eq(phaseArtifacts.ticketId, context.localTicketId),
    eq(phaseArtifacts.phase, 'WAITING_INTERVIEW_ANSWERS'),
    eq(phaseArtifacts.phaseAttempt, artifact.phaseAttempt),
    eq(phaseArtifacts.artifactType, INTERVIEW_QA_SESSION_ARTIFACT),
  )).run()
}

export function readInterviewRetrySnapshot(ticketId: string): InterviewSessionSnapshot | null {
  const current = readInterviewSessionSnapshotArtifact(ticketId)
  const artifact = getLatestPhaseArtifact(ticketId, INTERVIEW_FAILED_SUBMISSION_ARTIFACT, 'WAITING_INTERVIEW_ANSWERS')
  if (artifact && current) {
    try {
      const stored = JSON.parse(artifact.content) as { snapshot?: unknown; baselineFingerprint?: unknown }
      if (stored.baselineFingerprint === snapshotFingerprint(current)) {
        return parseInterviewSessionSnapshot(JSON.stringify(stored.snapshot)) ?? current
      }
    } catch { /* The current saved answers remain authoritative. */ }
  }
  return current
}

export function persistInterviewRetrySnapshot(ticketId: string, snapshot: InterviewSessionSnapshot): void {
  // The caller owns the ticket claim through dispatch; snapshot persistence must not delete it.
  clearInterruptedInterviewBatch(ticketId)
  persistInterviewSession(ticketId, snapshot)
  upsertLatestPhaseArtifact(ticketId, INTERVIEW_RETRY_REQUESTED_ARTIFACT, 'WAITING_INTERVIEW_ANSWERS', 'true')
}

export function persistInterviewSession(ticketId: string, snapshot: InterviewSessionSnapshot) {
  writeInterviewSessionSnapshotArtifact(ticketId, snapshot)
}

function writeInterruptedInterviewBatch(ticketId: string, record: InterruptedInterviewBatch): void {
  upsertLatestPhaseArtifact(
    ticketId,
    INTERVIEW_BATCH_IN_FLIGHT_ARTIFACT,
    'WAITING_INTERVIEW_ANSWERS',
    JSON.stringify(record),
  )
}

function readInterruptedInterviewBatch(ticketId: string): InterruptedInterviewBatch | null {
  const artifact = getLatestPhaseArtifact(ticketId, INTERVIEW_BATCH_IN_FLIGHT_ARTIFACT, 'WAITING_INTERVIEW_ANSWERS')
  if (!artifact) return null
  try {
    const parsed: unknown = JSON.parse(artifact.content)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Partial<InterruptedInterviewBatch>
    if (typeof record.answeredSnapshotFingerprint !== 'string' || !record.originalSnapshot) return null
    const originalSnapshot = parseInterviewSessionSnapshot(JSON.stringify(record.originalSnapshot))
    return originalSnapshot ? { originalSnapshot, answeredSnapshotFingerprint: record.answeredSnapshotFingerprint } : null
  } catch {
    return null
  }
}

function clearInterruptedInterviewBatch(ticketId: string): void {
  const context = getTicketContext(ticketId)
  const artifact = getLatestPhaseArtifact(ticketId, INTERVIEW_BATCH_IN_FLIGHT_ARTIFACT, 'WAITING_INTERVIEW_ANSWERS')
  if (!context || !artifact) return
  context.projectDb.delete(phaseArtifacts).where(eq(phaseArtifacts.id, artifact.id)).run()
}

export function loadCanonicalInterview(ticketDir: string): string | undefined {
  try {
    return readFileNoFollowSync(resolveContainedPath(ticketDir, 'interview.yaml', { allowMissing: true }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export function writeCanonicalInterview(ticketId: string, ticketDir: string, snapshot: InterviewSessionSnapshot) {
  const interviewPath = resolve(ticketDir, 'interview.yaml')
  safeAtomicWriteWithin(ticketDir, 'interview.yaml', buildCanonicalInterviewYaml(ticketId, snapshot))
  return interviewPath
}

export function buildInterviewAnswerSummary(snapshot: InterviewSessionSnapshot | null): string {
  if (!snapshot) return ''
  const views = buildInterviewQuestionViews(snapshot)
  const answered = views
    .filter((question) => question.status === 'answered' || question.status === 'skipped')
    .map((question) => [
      `${question.id}: ${question.question}`,
      question.status === 'skipped'
        ? 'Answer: [SKIPPED]'
        : `Answer: ${question.answer ?? ''}`,
    ].join('\n'))
  return answered.join('\n\n')
}

export function buildFormattedBatchAnswers(
  questions: Array<{ id: string; answerType?: string; options?: Array<{ id: string; label: string }> }>,
  batchAnswers: Record<string, string>,
  selectedOptions: Record<string, string[]> = {},
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const question of questions) {
    const freeText = batchAnswers[question.id] ?? ''
    const selectedIds = selectedOptions[question.id] ?? []
    const isChoiceQ = question.answerType === 'single_choice' || question.answerType === 'multiple_choice'
    if (isChoiceQ && selectedIds.length > 0) {
      const labelMap = new Map((question.options ?? []).map((opt) => [opt.id, opt.label]))
      const selectedLabels = selectedIds.map((id) => labelMap.get(id) ?? id).map((label) => `"${label}"`).join(', ')
      result[question.id] = freeText.trim()
        ? `Selected: ${selectedLabels}. Notes: ${freeText}`
        : `Selected: ${selectedLabels}`
    } else {
      result[question.id] = freeText
    }
  }
  return result
}

/**
 * Records what a committed interview action skipped.
 *
 * Called at the commit point rather than on click: a reason typed against a
 * question the person then answered must never become history, and a skip that
 * was never submitted is not a decision.
 */
function recordInterviewSkipReceipts(input: {
  ticketId: string
  externalId: string
  ticketStatusBefore: string
  surface: 'interview_question' | 'interview_all'
  snapshot: InterviewSessionSnapshot
  questionIds: string[]
  /** Passed in: `recordBatchAnswers` clears `currentBatch` as it commits. */
  batchNumber: number | null
  bulkReason?: string | null
  skippedBy?: SkipActor
  onRecorded?: (actionId: string) => void
}): string | null {
  const skipped = input.questionIds
    .map((questionId) => ({ questionId, answer: input.snapshot.answers[questionId] }))
    .filter((entry) => entry.answer?.skipped === true)
  if (skipped.length === 0) return null

  const items = skipped.map((entry) => ({
    itemId: entry.questionId,
    reason: entry.answer?.skipReason ?? null,
  }))
  const actionId = deriveSkipActionId(input.surface, [
    input.ticketId,
    input.batchNumber,
    ...items.flatMap((item) => [item.itemId, item.reason]),
    input.bulkReason ?? null,
  ])

  const receipts = writeSkipReceipts({
    ticketId: input.ticketId,
    surface: input.surface,
    itemType: 'interview_question',
    phase: 'WAITING_INTERVIEW_ANSWERS',
    ticketStatusBefore: input.ticketStatusBefore,
    actionId,
    items,
    skippedBy: input.skippedBy,
    // Only the bulk action gets a summary row. Skipping three questions inside a
    // batch you then submit is three decisions, not a fourth one about the batch.
    summary: input.surface === 'interview_all'
      ? { itemType: 'interview_batch', reason: input.bulkReason ?? null }
      : null,
  })

  // Tell the caller before emitting the human-readable log lines. If a log
  // sink fails, the durable receipt still needs to be part of its rollback.
  input.onRecorded?.(actionId)
  for (const line of formatSkipReceiptLogLines(receipts)) {
    emitPhaseLog(input.ticketId, input.externalId, 'WAITING_INTERVIEW_ANSWERS', 'info', line)
  }
  return actionId
}

/**
 * Where one batch reports the skip receipt it wrote, for the caller that may
 * have to undo it.
 *
 * `processInterviewBatchAsync` restores the previous snapshot when the AI call
 * fails, which un-does the skips; the receipts have to go with them. This was a
 * ticket-keyed module map, which made the record shared mutable state between
 * requests: any other submission for the same ticket — a coverage batch on the
 * synchronous path, a duplicate, a retry — overwrote or deleted the in-flight
 * batch's entry on its way through, and the rollback then found nothing to
 * remove. Per call, there is nothing to collide with.
 */
export interface InterviewBatchSkipReceipt {
  actionId?: string
  /**
   * `updatedAt` of the last session this call persisted.
   *
   * The revert below compares it against what is on disk. Reverting to a
   * snapshot that predates somebody else's write is how a stuck task undoes a
   * completed skip-all, and a revert cannot be taken back.
   */
  persistedUpdatedAt?: string
  /** Exact normalized snapshot written before the model call. */
  persistedSnapshotFingerprint?: string
}

/**
 * How long a claim stays valid when the caller names no budget of its own.
 *
 * Only a backstop for the crash case: the route derives its own expiry from the
 * batch timeout, and every path releases explicitly. This is what stops a
 * daemon that died mid-batch from wedging the ticket forever.
 */
const DEFAULT_BATCH_CLAIM_TTL_MS = 60 * 60 * 1000
const INTERVIEW_STOP_PENDING_PREFIX = 'interview-stop-pending:'
const INTERVIEW_STOP_PENDING_EXPIRY = '9999-12-31T23:59:59.999Z'
const PROCESS_BOOT_ID = randomUUID()

export type InterviewBatchStopKind = 'answer' | 'skip'

function buildPendingStopToken(kind: InterviewBatchStopKind): string {
  return `${INTERVIEW_STOP_PENDING_PREFIX}${kind}:${randomUUID()}`
}

function isPendingStopRecoveryReservation(token: string): boolean {
  const parts = token.slice(INTERVIEW_STOP_PENDING_PREFIX.length).split(':')
  return parts.length === 5 && (parts[0] === 'answer' || parts[0] === 'skip') && parts[1] === 'recovery'
}

function buildPendingStopRecoveryToken(kind: InterviewBatchStopKind): string {
  return `${INTERVIEW_STOP_PENDING_PREFIX}${kind}:recovery:${process.pid}:${PROCESS_BOOT_ID}:${randomUUID()}`
}

function parsePendingStopKind(token: string): InterviewBatchStopKind | null {
  if (!token.startsWith(INTERVIEW_STOP_PENDING_PREFIX)) return null
  const kind = token.slice(INTERVIEW_STOP_PENDING_PREFIX.length).split(':', 1)[0]
  return kind === 'answer' || kind === 'skip' ? kind : null
}

// Claim timestamps are persisted as ISO text. Keep the validity comparison
// independent of Date#toISOString so a fixed-clock test can still distinguish
// a live lease from an expired one.
function isoFromEpoch(milliseconds: number): string {
  const date = new Date(milliseconds)
  const pad = (value: number, width = 2) => String(value).padStart(width, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)}Z`
}

function isClaimOwnerProvablyDead(token: string): boolean {
  const parts = token.startsWith(INTERVIEW_STOP_PENDING_PREFIX)
    ? token.slice(INTERVIEW_STOP_PENDING_PREFIX.length).split(':')
    : token.split(':')
  const ownerPid = Number(token.startsWith(INTERVIEW_STOP_PENDING_PREFIX)
    ? (parts[1] === 'recovery' ? parts[2] : NaN)
    : parts[0])
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return false
  const ownerBootId = token.startsWith(INTERVIEW_STOP_PENDING_PREFIX)
    ? (parts[1] === 'recovery' ? parts[3] : undefined)
    : parts[1]
  if (ownerPid === process.pid) {
    // PID reuse is possible after a daemon restart, so the claim's boot id
    // decides whether this process is the one that took it.
    return ownerBootId !== undefined && ownerBootId !== PROCESS_BOOT_ID
  }
  try {
    process.kill(ownerPid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * Claims the answer batch for a ticket, in the project database.
 *
 * The route accepted a second submission whenever a session existed, even after
 * the first had cleared `currentBatch`. The second then deleted the first's
 * skip-receipt entry, failed with no active batch, and left the first's
 * rollback with nothing to remove — so a failed AI call reverted the snapshot
 * while its receipts stayed behind, describing skips the ticket no longer had.
 *
 * Held by both submission paths, not just the asynchronous one: a coverage
 * batch and a mock-mode batch run synchronously, and one of those arriving
 * during an in-flight AI batch walked into the same race from the other side.
 *
 * **Durable and cross-process, because a `Set` in one daemon is neither.** Two
 * daemons opened on one project share nothing but these files, and both would
 * have accepted the same batch; a restart mid-batch dropped the claim entirely.
 * The row's primary key is the ticket, so the exclusion is the table's
 * constraint rather than a check the reader has to remember, and the decision
 * is a conditional write rather than a read taken before one. SQLite is
 * synchronous here, so no caller had to become async for this.
 *
 * Returns the acquisition's token, or null when someone else holds it.
 */
export function claimInterviewBatch(ticketId: string, ttlMs = DEFAULT_BATCH_CLAIM_TTL_MS): string | null {
  const context = getTicketContext(ticketId)
  if (!context) return null

  const token = `${process.pid}:${PROCESS_BOOT_ID}:${randomUUID()}`
  const now = Date.now()
  const nowIso = new Date(now).toISOString()
  const claim = {
    ticketId: context.localTicketId,
    token,
    claimedAt: nowIso,
    // Clamped at zero, not one: a zero-length lease is a claim that is expired
    // the instant it is written, which is exactly what the takeover tests need
    // to assert without waiting on the wall clock. A negative TTL is nonsense
    // and lands on the same instant rather than in the past.
    expiresAt: new Date(now + Math.max(0, ttlMs)).toISOString(),
  }

  return context.projectDb.transaction((tx): string | null => {
    // A foreign process id that no longer exists proves that the daemon which
    // held this row is gone. Unknown or live owners remain protected; expiry
    // is still the fallback when liveness cannot be checked.
    const existing = tx
      .select({ token: interviewBatchClaims.token })
      .from(interviewBatchClaims)
      .where(eq(interviewBatchClaims.ticketId, context.localTicketId))
      .get()
    if (existing && !parsePendingStopKind(existing.token) && isClaimOwnerProvablyDead(existing.token)) {
      tx.delete(interviewBatchClaims)
        .where(and(eq(interviewBatchClaims.ticketId, context.localTicketId), eq(interviewBatchClaims.token, existing.token)))
        .run()
    }

    // **The write is the guard.** Deciding from a `SELECT` first and writing
    // after would be exactly as unsafe as the `Set` this replaced: the shim
    // opens transactions with a plain `BEGIN`, so in WAL two daemons both read
    // a snapshot with no live claim, both pass the check, and the second's
    // unconditional upsert overwrites the first's live row — two winners, which
    // is the one case this table exists to prevent.
    //
    // With the condition on the conflict update, a live row is never touched:
    // SQLite applies `DO UPDATE … WHERE false` as zero rows changed, not an
    // error. Reading our own token back is how we learn whether we won, and it
    // is the same statement's outcome rather than a second opinion.
    //
    // `expires_at` is a fixed-width ISO-8601 UTC string, so comparing it as
    // text is comparing it as time.
    tx.insert(interviewBatchClaims)
      .values(claim)
      .onConflictDoUpdate({
        target: interviewBatchClaims.ticketId,
        set: claim,
        // A claim past its expiry belonged to a run that is gone. Taking it
        // over is the recovery path: nothing else would ever release it.
        //
        // `lte`, not `lt`, and the boundary is the whole reason. A claim is
        // live while `expires_at > now` — the test `hasInFlightInterviewBatch`
        // applies, and the one `sessionAuth` and `fileLock` already used. With
        // `lt` here the instant `expires_at === now` satisfied neither side:
        // the claim was not live, and no one could take it over, so the ticket
        // was wedged for that millisecond with no holder to release it. The two
        // conditions have to be exact complements, not merely opposite.
        where: lte(interviewBatchClaims.expiresAt, nowIso),
      })
      .run()

    const held = tx
      .select({ token: interviewBatchClaims.token })
      .from(interviewBatchClaims)
      .where(eq(interviewBatchClaims.ticketId, context.localTicketId))
      .get()
    return held?.token === token ? token : null
  })
}

/**
 * Renews one exact lease generation without taking ownership of another.
 *
 * A planning edit can cross an awaited external stop. The old lease may have
 * expired while that stop was in flight, so a later writer may legitimately
 * replace its row. The conditional update is the fence: the old caller can
 * continue only when the row still carries its own token. It may refresh an
 * expired row that nobody has taken over yet, but it never recreates a row or
 * steals a successor's claim.
 *
 * Unreserved pending-stop markers remain non-expiring. A lifecycle recovery
 * reservation also stays pending until confirmation; renewing it refreshes only
 * its ownership age, while retaining the non-expiring uncertain-stop fence.
 */
export function renewInterviewBatchClaim(
  ticketId: string,
  claimToken: string,
  ttlMs = DEFAULT_BATCH_CLAIM_TTL_MS,
): boolean {
  const context = getTicketContext(ticketId)
  if (!context) return false
  if (parsePendingStopKind(claimToken)) {
    if (!isPendingStopRecoveryReservation(claimToken)) return false
    return context.projectDb.update(interviewBatchClaims).set({ claimedAt: new Date().toISOString() })
      .where(and(eq(interviewBatchClaims.ticketId, context.localTicketId), eq(interviewBatchClaims.token, claimToken))).run().changes > 0
  }
  const now = Date.now()
  const updated = context.projectDb
    .update(interviewBatchClaims)
    .set({
      claimedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + Math.max(0, ttlMs)).toISOString(),
    })
    .where(and(
      eq(interviewBatchClaims.ticketId, context.localTicketId),
      eq(interviewBatchClaims.token, claimToken),
    ))
    .run()
  return updated.changes > 0
}

/** The pending stop marker is a durable retry hand-off, not an expiring lease. */
export function getPendingInterviewBatchStop(ticketId: string): InterviewBatchStopKind | null {
  const context = getTicketContext(ticketId)
  if (!context) return null
  const existing = context.projectDb
    .select({ token: interviewBatchClaims.token })
    .from(interviewBatchClaims)
    .where(eq(interviewBatchClaims.ticketId, context.localTicketId))
    .get()
  return existing ? parsePendingStopKind(existing.token) : null
}

/**
 * Reads the exact marker that a caller observed before it waited for the
 * remote stop. The marker is a generation fence: a later retry may replace
 * it while the caller is awaiting, so the caller must carry this token into
 * the conditional promotion rather than looking up the kind again.
 */
export function getPendingInterviewBatchStopToken(
  ticketId: string,
  kind: InterviewBatchStopKind,
): string | null {
  const context = getTicketContext(ticketId)
  if (!context) return null
  const existing = context.projectDb
    .select({ token: interviewBatchClaims.token })
    .from(interviewBatchClaims)
    .where(eq(interviewBatchClaims.ticketId, context.localTicketId))
    .get()
  return existing && !isPendingStopRecoveryReservation(existing.token)
    && parsePendingStopKind(existing.token) === kind
    ? existing.token
    : null
}

/** Reserves an uncertain stop for one lifecycle recovery before its remote-stop await. */
export function claimInterviewBatchStopRecovery(
  ticketId: string,
  kind: InterviewBatchStopKind,
): string | null {
  const context = getTicketContext(ticketId)
  if (!context) return null
  const token = buildPendingStopRecoveryToken(kind)
  const nowIso = new Date().toISOString()

  return context.projectDb.transaction((tx): string | null => {
    const existing = tx.select({ token: interviewBatchClaims.token, claimedAt: interviewBatchClaims.claimedAt })
      .from(interviewBatchClaims)
      .where(eq(interviewBatchClaims.ticketId, context.localTicketId))
      .get()
    if (!existing || parsePendingStopKind(existing.token) !== kind) return null
    if (isPendingStopRecoveryReservation(existing.token) && !isClaimOwnerProvablyDead(existing.token)
      && Date.parse(existing.claimedAt) > Date.now() - DEFAULT_BATCH_CLAIM_TTL_MS) return null

    const updated = tx.update(interviewBatchClaims)
      .set({ token, claimedAt: nowIso, expiresAt: INTERVIEW_STOP_PENDING_EXPIRY })
      .where(and(
        eq(interviewBatchClaims.ticketId, context.localTicketId),
        eq(interviewBatchClaims.token, existing.token),
      ))
      .run()
    return updated.changes > 0 ? token : null
  })
}

/** Returns an unconfirmed stop reservation to a retryable pending marker. */
export function releaseInterviewBatchStopRecovery(ticketId: string, claimToken: string): boolean {
  if (!isPendingStopRecoveryReservation(claimToken)) return false
  const kind = parsePendingStopKind(claimToken)
  const context = getTicketContext(ticketId)
  if (!kind || !context) return false
  const updated = context.projectDb.update(interviewBatchClaims)
    .set({ token: buildPendingStopToken(kind), claimedAt: new Date().toISOString(), expiresAt: INTERVIEW_STOP_PENDING_EXPIRY })
    .where(and(
      eq(interviewBatchClaims.ticketId, context.localTicketId),
      eq(interviewBatchClaims.token, claimToken),
    ))
    .run()
  return updated.changes > 0
}

/**
 * Converts this call's claim into a retry marker only while it still owns it.
 * A marker cannot be reclaimed by the ordinary lease-expiry path, so a remote
 * stop that was not confirmed remains blocking until a retry confirms it.
 */
export function markInterviewBatchStopPending(
  ticketId: string,
  claimToken: string,
  kind: InterviewBatchStopKind,
): boolean {
  const context = getTicketContext(ticketId)
  if (!context) return false
  const pendingToken = buildPendingStopToken(kind)
  const updated = context.projectDb.update(interviewBatchClaims)
    .set({
      token: pendingToken,
      claimedAt: new Date().toISOString(),
      expiresAt: INTERVIEW_STOP_PENDING_EXPIRY,
    })
    .where(and(
      eq(interviewBatchClaims.ticketId, context.localTicketId),
      eq(interviewBatchClaims.token, claimToken),
    ))
    .run()
  return updated.changes > 0
}

/**
 * Promotes a matching pending stop marker after the remote stop is confirmed.
 * The conditional update makes competing retries mutually exclusive.
 */
export function claimInterviewBatchAfterConfirmedStop(
  ticketId: string,
  kind: InterviewBatchStopKind,
  pendingToken: string,
  ttlMs = DEFAULT_BATCH_CLAIM_TTL_MS,
): string | null {
  const context = getTicketContext(ticketId)
  if (!context) return null
  if (parsePendingStopKind(pendingToken) !== kind) return null
  const now = Date.now()
  const nowIso = new Date(now).toISOString()
  const token = `${process.pid}:${PROCESS_BOOT_ID}:${randomUUID()}`
  const retried = context.projectDb.update(interviewBatchClaims)
    .set({
      token,
      claimedAt: nowIso,
      expiresAt: new Date(now + Math.max(0, ttlMs)).toISOString(),
    })
    .where(and(
      eq(interviewBatchClaims.ticketId, context.localTicketId),
      eq(interviewBatchClaims.token, pendingToken),
    ))
    .run()
  return retried.changes > 0 ? token : null
}

/**
 * Gives the claim back, but only while this acquisition still holds it.
 *
 * Without the token an expired claim that someone else had already taken over
 * would be released by whoever held it before — the same fault
 * `server/io/fileLock.ts` carries a token to prevent.
 *
 * `token` is optional so a caller that only knows the ticket — the cleanup that
 * runs when a ticket reaches a terminal state — can drop the claim outright.
 * **Omitting it anywhere else is a bug**: an untokened release deletes whatever
 * claim the ticket currently has, including one a later submission is holding.
 */
export function releaseInterviewBatch(ticketId: string, token?: string): void {
  // Best effort by design. This runs from a route's error path and from the
  // cleanup that follows a ticket reaching a terminal state, neither of which
  // may throw — and the claim's expiry already covers a release that never
  // happens, which is the same reason a crashed daemon does not wedge a ticket.
  try {
    const context = getTicketContext(ticketId)
    if (!context) return
    context.projectDb
      .delete(interviewBatchClaims)
      .where(token
        ? and(eq(interviewBatchClaims.ticketId, context.localTicketId), eq(interviewBatchClaims.token, token))
        : eq(interviewBatchClaims.ticketId, context.localTicketId))
      .run()
  } catch (error) {
    console.warn(`[interview] Could not release the answer-batch claim for ${logSafe(ticketId)}; it expires on its own.`, logSafeError(error))
  }
}

/** True when a live claim exists for this ticket. */
export function hasInFlightInterviewBatch(ticketId: string): boolean {
  const context = getTicketContext(ticketId)
  if (!context) return false
  const existing = context.projectDb
    .select()
    .from(interviewBatchClaims)
    .where(eq(interviewBatchClaims.ticketId, context.localTicketId))
    .get()
  return Boolean(existing && !isClaimOwnerProvablyDead(existing.token) && Date.parse(existing.expiresAt) > Date.now())
}

export function snapshotFingerprint(snapshot: InterviewSessionSnapshot): string {
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    )
  }
  return JSON.stringify(canonicalize(snapshot))
}

export class InterviewBatchChangedError extends Error {
  constructor() {
    super('Interview batch changed or its claim expired before processing completed')
    this.name = 'InterviewBatchChangedError'
  }
}

function persistInterviewSessionIfCurrent(
  ticketId: string,
  expectedFingerprint: string,
  snapshot: InterviewSessionSnapshot,
  claimToken: string,
): boolean {
  const current = getLatestPhaseArtifact(
    ticketId,
    INTERVIEW_SESSION_ARTIFACT,
    'WAITING_INTERVIEW_ANSWERS',
  )
  const currentSnapshot = parseInterviewSessionSnapshot(current?.content)
  if (!current || !currentSnapshot || snapshotFingerprint(currentSnapshot) !== expectedFingerprint) {
    return false
  }

  const nextContent = serializeInterviewSessionSnapshot(snapshot)
  const context = getTicketContext(ticketId)
  if (!context) return false
  const claimGuard = exists(
    context.projectDb.select({ ticketId: interviewBatchClaims.ticketId })
      .from(interviewBatchClaims)
      .where(and(
        eq(interviewBatchClaims.ticketId, context.localTicketId),
        eq(interviewBatchClaims.token, claimToken),
        gt(interviewBatchClaims.expiresAt, isoFromEpoch(Date.now())),
      )),
  )
  return compareAndSetLatestPhaseArtifact(
    ticketId,
    INTERVIEW_SESSION_ARTIFACT,
    'WAITING_INTERVIEW_ANSWERS',
    current.content,
    nextContent,
    undefined,
    claimGuard,
  )
}

/**
 * Recover a PROM4 batch that was durably answered locally just before the
 * process stopped. The marker is only useful while the normalized snapshot is
 * exactly the intermediate one it names; a later result or edit clears it.
 */
export function restoreInterruptedInterviewBatch(ticketId: string): boolean {
  const marker = readInterruptedInterviewBatch(ticketId)
  if (!marker) return false
  const current = readInterviewSessionSnapshotArtifact(ticketId)
  if (!current) {
    clearInterruptedInterviewBatch(ticketId)
    return false
  }
  if (current.currentBatch) {
    clearInterruptedInterviewBatch(ticketId)
    return false
  }
  const currentFingerprint = snapshotFingerprint(current)
  if (currentFingerprint !== marker.answeredSnapshotFingerprint) {
    clearInterruptedInterviewBatch(ticketId)
    return false
  }

  const claimToken = claimInterviewBatch(ticketId)
  if (!claimToken) return false
  try {
    const restored = cloneSnapshot(marker.originalSnapshot)
    if (!persistInterviewSessionIfCurrent(ticketId, currentFingerprint, restored, claimToken)) return false
    clearInterruptedInterviewBatch(ticketId)
    return true
  } finally {
    releaseInterviewBatch(ticketId, claimToken)
  }
}

function canReattachInterviewBatch(
  current: InterviewSessionSnapshot,
  original: InterviewSessionSnapshot,
): boolean {
  if (!original.currentBatch || current.currentBatch || current.completedAt) return false
  if (JSON.stringify(current.questions) !== JSON.stringify(original.questions)) return false
  if (JSON.stringify(current.batchHistory.slice(0, -1)) !== JSON.stringify(original.batchHistory)) return false
  const lastHistoryEntry = current.batchHistory.at(-1)
  if (!lastHistoryEntry || lastHistoryEntry.batchNumber !== original.currentBatch.batchNumber
    || lastHistoryEntry.source !== original.currentBatch.source
    || lastHistoryEntry.isFinalFreeForm !== original.currentBatch.isFinalFreeForm
    || JSON.stringify(lastHistoryEntry.questionIds) !== JSON.stringify(original.currentBatch.questions.map((question) => question.id))) {
    return false
  }
  const expectedAnswerIds = new Set([
    ...Object.keys(original.answers),
    ...original.currentBatch.questions.map((question) => question.id),
  ])
  return Object.keys(current.answers).length === expectedAnswerIds.size
    && Object.keys(current.answers).every((questionId) => expectedAnswerIds.has(questionId))
}

export function restoreInterviewBatchAfterFailure(
  ticketId: string,
  original: InterviewSessionSnapshot,
  receipt: InterviewBatchSkipReceipt,
  claimToken: string,
): boolean {
  const current = readInterviewSessionSnapshotArtifact(ticketId)
  if (!current) return false
  const preserveSubmission = (restored: InterviewSessionSnapshot) => {
    upsertLatestPhaseArtifact(ticketId, INTERVIEW_FAILED_SUBMISSION_ARTIFACT, 'WAITING_INTERVIEW_ANSWERS', JSON.stringify({
      snapshot: current, baselineFingerprint: snapshotFingerprint(restored),
    }))
  }
  const isSamePersistedSnapshot = Boolean(receipt.persistedSnapshotFingerprint && snapshotFingerprint(current) === receipt.persistedSnapshotFingerprint)
  if (isSamePersistedSnapshot && receipt.persistedSnapshotFingerprint) {
    const restoredWithCas = persistInterviewSessionIfCurrent(ticketId, receipt.persistedSnapshotFingerprint, original, claimToken)
    if (!restoredWithCas) return false
    preserveSubmission(original)
    if (receipt.actionId) deleteSkipReceiptsForAction(ticketId, receipt.actionId)
    clearInterruptedInterviewBatch(ticketId)
    return true
  }


  // An edit may legitimately change only an answer while the model is away.
  // Reattach the old batch onto that newer snapshot so the edit survives and
  // the operator can submit again.
  if (!canReattachInterviewBatch(current, original)) return false
  const restored = cloneSnapshot(current)
  // `recordBatchAnswers` already appended this batch before the worker went
  // away. Reattaching it must not leave a second history entry when the retry
  // submits it again.
  restored.batchHistory = current.batchHistory.slice(0, -1)
  restored.currentBatch = cloneSnapshot(original).currentBatch
  restored.updatedAt = nowIso()
  if (!persistInterviewSessionIfCurrent(ticketId, snapshotFingerprint(current), restored, claimToken)) return false
  preserveSubmission(restored)
  if (receipt.actionId) deleteSkipReceiptsForAction(ticketId, receipt.actionId)
  clearInterruptedInterviewBatch(ticketId)
  return true
}

export function skipAllInterviewQuestionsToApproval(
  ticketId: string,
  batchAnswers: Record<string, string>,
  options: {
    selectedOptions?: Record<string, string[]>
    skipReasons?: Record<string, string>
    bulkReason?: string | null
    claimToken?: string
    expectedSnapshotFingerprint?: string
    skippedBy?: SkipActor
  } = {},
): { snapshot: InterviewSessionSnapshot; canonicalInterview: string } {
  const snapshot = readInterviewSessionSnapshotArtifact(ticketId)
  if (!snapshot) {
    throw new Error('No normalized interview session snapshot found for this ticket')
  }
  if (options.claimToken && !options.expectedSnapshotFingerprint) {
    throw new InterviewBatchChangedError()
  }

  const ticket = getTicketByRef(ticketId)
  const externalId = ticket?.externalId ?? ticketId
  const coverageFollowUpBudgetPercent = ticket?.lockedCoverageFollowUpBudgetPercent
    ?? PROFILE_DEFAULTS.coverageFollowUpBudgetPercent
  const maxCoveragePasses = ticket?.lockedMaxCoveragePasses
    ?? PROFILE_DEFAULTS.maxCoveragePasses
  const paths = getTicketPaths(ticketId)
  if (!paths) {
    throw new TicketWorkspaceNotInitializedError(`Ticket workspace not initialized: missing ticket paths for ${externalId}`)
  }

  // Exactly the questions *this* action skips. Passing every finalized question
  // would re-record a question skipped in an earlier batch under the bulk
  // surface, superseding its original receipt with a decision the user did not
  // make here.
  const skippedByThisAction = resolveSkippedQuestionIdsForSkipAll(
    snapshot,
    batchAnswers,
    options.selectedOptions ?? {},
  )
  const finalizedSnapshot = completeInterviewBySkippingRemaining(snapshot, batchAnswers, {
    selectedOptions: options.selectedOptions,
    skipReasons: options.skipReasons,
    bulkReason: options.bulkReason,
  })
  const canonicalInterview = buildCanonicalInterviewYaml(externalId, finalizedSnapshot)
  const interviewPath = resolve(paths.ticketDir, 'interview.yaml')

  // Skip All spans several durable stores. Keep the exact pre-action values so
  // a failure after the snapshot CAS can put the ticket back into a retryable
  // state instead of leaving a completed session with half its artifacts.
  const canonicalBefore = readTicketFile(ticketId, 'interview.yaml')
  const coverageArtifactDefinitions = [
    {
      artifactType: 'ui_artifact_companion:interview_coverage_input',
      mirrorPath: 'ui/artifact-companions/interview_coverage_input.json',
    },
    {
      artifactType: 'interview_coverage',
      mirrorPath: null,
    },
    {
      artifactType: 'ui_artifact_companion:interview_coverage',
      mirrorPath: 'ui/artifact-companions/interview_coverage.json',
    },
  ] as const
  const coverageArtifactsBefore = new Map(
    coverageArtifactDefinitions.map(({ artifactType }) => [
      artifactType,
      getLatestPhaseArtifact(ticketId, artifactType, 'VERIFYING_INTERVIEW_COVERAGE'),
    ] as const),
  )
  const coverageMirrorsBefore = new Map(
    coverageArtifactDefinitions
      .filter((definition): definition is typeof coverageArtifactDefinitions[number] & { mirrorPath: string } => (
        definition.mirrorPath !== null
      ))
      .map(({ mirrorPath }) => [mirrorPath, readTicketFile(ticketId, mirrorPath)] as const),
  )
  const skipActionIdsBefore = new Set(listSkipEvents(ticketId).map((event) => event.actionId))
  let recordedSkipActionId: string | null = null

  const rollbackSkipAll = (originalError: unknown): never => {
    const rollbackErrors: string[] = []
    let snapshotRestored = false
    try {
      const restored = options.claimToken
        ? persistInterviewSessionIfCurrent(
          ticketId,
          snapshotFingerprint(finalizedSnapshot),
          snapshot,
          options.claimToken,
        )
        : (persistInterviewSession(ticketId, snapshot), true)
      if (!restored) throw new InterviewBatchChangedError()
      snapshotRestored = true
    } catch (error) {
      rollbackErrors.push(`session snapshot: ${getErrorMessage(error)}`)
    }

    // If ownership changed while the action was failing, do not overwrite the
    // successor's files or artifacts. A failed rollback is surfaced instead.
    if (snapshotRestored) {
      const attempt = (label: string, action: () => void) => {
        try {
          action()
        } catch (error) {
          rollbackErrors.push(`${label}: ${getErrorMessage(error)}`)
        }
      }

      if (recordedSkipActionId && !skipActionIdsBefore.has(recordedSkipActionId)) {
        attempt('skip receipts', () => {
          deleteSkipReceiptsForAction(ticketId, recordedSkipActionId!)
        })
      }

      attempt('coverage artifacts', () => {
        const context = getTicketContext(ticketId)
        if (!context) throw new Error(`Ticket not found: ${ticketId}`)
        for (const { artifactType } of coverageArtifactDefinitions) {
          const before = coverageArtifactsBefore.get(artifactType)
          const current = getLatestPhaseArtifact(ticketId, artifactType, 'VERIFYING_INTERVIEW_COVERAGE')
          if (!before) {
            if (current) {
              context.projectDb.delete(phaseArtifacts).where(eq(phaseArtifacts.id, current.id)).run()
            }
            continue
          }
          // The restored row keeps its old id and timestamp, which the manifest
          // cache may still hold for the content being rolled back.
          forgetArtifactManifestFields(ticketId, before.id)
          if (!current || current.id !== before.id) {
            if (current) context.projectDb.delete(phaseArtifacts).where(eq(phaseArtifacts.id, current.id)).run()
            context.projectDb.insert(phaseArtifacts).values({ ...before }).run()
            continue
          }
          context.projectDb.update(phaseArtifacts)
            .set({ content: before.content, updatedAt: before.updatedAt })
            .where(eq(phaseArtifacts.id, before.id))
            .run()
        }
      })

      attempt('canonical interview', () => {
        if (canonicalBefore === null) removeTicketFile(ticketId, 'interview.yaml')
        else writeTicketFile(ticketId, 'interview.yaml', canonicalBefore)
      })

      for (const [mirrorPath, content] of coverageMirrorsBefore) {
        attempt(`coverage mirror ${mirrorPath}`, () => {
          if (content === null) removeTicketFile(ticketId, mirrorPath)
          else writeTicketFile(ticketId, mirrorPath, content)
        })
      }
    }

    if (rollbackErrors.length > 0) {
      throw new Error(
        `Skip All interview finalization failed and rollback was incomplete; retry may be required. `
        + `${rollbackErrors.join('; ')} Original error: ${getErrorMessage(originalError)}`,
      )
    }
    throw originalError
  }

  if (options.claimToken) {
    const persisted = persistInterviewSessionIfCurrent(
      ticketId,
      options.expectedSnapshotFingerprint!,
      finalizedSnapshot,
      options.claimToken,
    )
    if (!persisted) throw new InterviewBatchChangedError()
  } else {
    persistInterviewSession(ticketId, finalizedSnapshot)
  }
  let coverageRunNumber = 1
  let followUpBudgetTotal = 0
  let followUpBudgetUsed = 0
  try {
    writeTicketFile(ticketId, 'interview.yaml', canonicalInterview)
    recordInterviewSkipReceipts({
      ticketId,
      externalId,
      ticketStatusBefore: ticket?.status ?? 'WAITING_INTERVIEW_ANSWERS',
      surface: 'interview_all',
      snapshot: finalizedSnapshot,
      questionIds: [...skippedByThisAction],
      batchNumber: snapshot.currentBatch?.batchNumber ?? null,
      bulkReason: options.bulkReason ?? null,
      skippedBy: options.skippedBy,
      onRecorded: (actionId) => {
        recordedSkipActionId = actionId
      },
    })

    emitPhaseLog(
      ticketId,
      externalId,
      'WAITING_INTERVIEW_ANSWERS',
      'info',
      `${options.skippedBy === 'system' ? 'Unattended mode' : 'User'} skipped all remaining interview questions. Preserving existing answers and finalizing the normalized interview state.`,
    )
    if (!ticket?.lockedFastTrackEnabled) {
      const userAnswers = buildInterviewAnswerSummary(finalizedSnapshot)
      coverageRunNumber = Math.max(1, countPhaseArtifacts(ticketId, 'interview_coverage', 'VERIFYING_INTERVIEW_COVERAGE') || 1)
      followUpBudgetTotal = calculateFollowUpLimit(finalizedSnapshot.maxInitialQuestions, coverageFollowUpBudgetPercent)
      followUpBudgetUsed = countCoverageFollowUpQuestions(finalizedSnapshot)
      persistUiArtifactCompanionArtifact(ticketId, 'VERIFYING_INTERVIEW_COVERAGE', 'interview_coverage_input', {
        interview: canonicalInterview,
        userAnswers,
      })
      upsertLatestPhaseArtifact(
        ticketId,
        'interview_coverage',
        'VERIFYING_INTERVIEW_COVERAGE',
        JSON.stringify({
          winnerId: finalizedSnapshot.winnerId,
          hasGaps: false,
          coverageRunNumber,
          maxCoveragePasses,
          limitReached: false,
          terminationReason: 'clean',
        }),
      )
      persistUiArtifactCompanionArtifact(ticketId, 'VERIFYING_INTERVIEW_COVERAGE', 'interview_coverage', {
        response: SKIP_ALL_INTERVIEW_COVERAGE_RESPONSE,
        normalizedContent: [
          'status: clean',
          'gaps: []',
          'follow_up_questions: []',
        ].join('\n'),
        parsed: {
          status: 'clean',
          gaps: [],
          followUpQuestions: [],
        },
        followUpBudgetPercent: coverageFollowUpBudgetPercent,
        followUpBudgetTotal,
        followUpBudgetUsed,
        followUpBudgetRemaining: Math.max(0, followUpBudgetTotal - followUpBudgetUsed),
        structuredOutput: {
          repairApplied: false,
          repairWarnings: [],
          autoRetryCount: 0,
        },
      })

      emitPhaseLog(
        ticketId,
        externalId,
        'VERIFYING_INTERVIEW_COVERAGE',
        'info',
        `${SKIP_ALL_INTERVIEW_COVERAGE_RESPONSE} Canonical interview.yaml refreshed at ${interviewPath}.`,
      )
    }
  } catch (error) {
    rollbackSkipAll(error)
  }
  interviewQASessions.delete(ticketId)

  return {
    snapshot: finalizedSnapshot,
    canonicalInterview,
  }
}

export function buildCoverageFollowUpCommentary(response: string): string {
  const firstMeaningfulLine = response
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  return firstMeaningfulLine
    ? `Coverage follow-up needed: ${firstMeaningfulLine}`
    : 'Coverage follow-up questions generated to close remaining gaps.'
}

export async function restoreInterviewQASession(ticketId: string, signal?: AbortSignal) {
  throwIfAborted(signal, ticketId)
  const cached = interviewQASessions.get(ticketId)
  const persisted = cached ?? readInterviewQASessionArtifact(ticketId)
  if (!persisted) return null

  // Finished or abandoned conversations must stay retired.
  const ownership = listOpenCodeSessionsForTicket(ticketId, ['active', 'abandoned', 'completed'])
    .find((row) => row.sessionId === persisted.sessionId)
  if (ownership && ownership.state !== 'active') {
    interviewQASessions.delete(ticketId)
    return null
  }

  throwIfAborted(signal, ticketId)
  // After server restart the in-memory map is empty. Reload from DB and trust
  // the persisted session ID rather than a session listing, which can be
  // incomplete (capped or failing) and would abandon valid sessions. The actual OpenCode prompt call surfaces a real error if
  // the session is gone.
  interviewQASessions.set(ticketId, persisted)
  return persisted
}

export function buildInterviewVotePrompt(
  ticketState: TicketState,
  anonymizedDrafts: string[],
  rubric: Array<{ category: string; weight: number; description: string }>,
) {
  const voteContext = [
    ...buildMinimalContext('interview_vote', {
      ...ticketState,
      drafts: anonymizedDrafts,
    }),
    {
      type: 'text' as const,
      source: 'vote_rubric',
      content: [
        'Detailed scoring rubric:',
        ...rubric.map(item => `- ${item.category} (${item.weight}pts): ${item.description}`),
        '',
        'Use the exact PROM2 `draft_scores` YAML schema. Keep the exact draft labels, include only rubric integer fields plus `total_score`, and do not add prose or extra keys.',
      ].join('\n'),
    },
  ]
  return [{ type: 'text' as const, content: buildPromptFromTemplate(PROM2, voteContext) }]
}

export function buildInterviewRefinePrompt(
  ticketState: TicketState,
  winnerDraft: DraftResult,
  losingDrafts: DraftResult[],
) {
  const refineContext = buildMinimalContext('interview_refine', {
    ...ticketState,
    drafts: [
      ['## Winning Draft', winnerDraft.content].join('\n'),
      ...losingDrafts.map((draft, index) => [
        `## Alternative Draft ${index + 1} (model: ${draft.memberId})`,
        draft.content,
      ].join('\n')),
    ],
  })
  return [{ type: 'text' as const, content: buildPromptFromTemplate(PROM3, refineContext) }]
}

export async function handleInterviewDeliberate(
  ticketId: string,
  context: TicketContext,
  sendEvent: (event: TicketEvent) => void,
  signal: AbortSignal,
) {
  const phase = 'COUNCIL_DELIBERATING' as const
  const { worktreePath, ticket, relevantFiles } = loadTicketDirContext(context)

  emitPhaseLog(
    ticketId,
    context.externalId,
    phase,
    'info',
    `Ticket workspace ready for council drafting at ${worktreePath}.`,
  )

  // Step 1: Health-check OpenCode before doing any work
  throwIfAborted(signal, ticketId)
  try {
    const health = await raceWithCancel(adapter.checkHealth(signal), signal, ticketId)
    throwIfAborted(signal, ticketId)
    if (!health.available) {
      // A server that refuses LoopTroop is running; restarting does not change
      // the password it is sent. The advice alone: the error opens with the
      // same sentence, so appending it said everything twice.
      const msg = health.failureKind === 'authentication'
        ? openCodeAuthAdvice(credentialsWereSent(health))
        : `OpenCode server is not running. Restart LoopTroop (\`looptroop restart\`) so it starts OpenCode again. (${health.error ?? 'connection refused'})`
      emitPhaseLog(ticketId, context.externalId, phase, 'error', msg)
      throw new OpenCodeUnavailableError(msg)
    }
    emitPhaseLog(
      ticketId,
      context.externalId,
      phase,
      'info',
      `OpenCode health check passed${health.version ? ` (version=${health.version})` : ''}.`,
    )
  } catch (err) {
    throwIfCancelled(err, signal, ticketId)
    // Re-throw if we already formatted the message
    if (err instanceof OpenCodeUnavailableError) throw err
    const msg = `OpenCode server is not running. Restart LoopTroop (\`looptroop restart\`) so it starts OpenCode again. (${getErrorMessage(err)})`
    emitPhaseLog(ticketId, context.externalId, phase, 'error', msg)
    throw new OpenCodeUnavailableError(msg)
  }

  // Step 2: Resolve council members from locked config (frozen at ticket start)
  const council = resolveCouncilMembers(context)
  const members = council.members
  emitPhaseLog(
    ticketId,
    context.externalId,
    phase,
    'info',
    formatCouncilResolutionLog(context, council),
  )

  const ticketDescription = ticket?.description ?? ''
  emitPhaseLog(ticketId, context.externalId, phase, 'info', `Loaded relevant files artifact (${relevantFiles?.length ?? 0} chars).`)
  const draftSettings = resolveInterviewDraftSettings(context)

  // Build context via buildMinimalContext with full ticket state
  const ticketState: TicketState = {
    ticketId: context.externalId,
    title: context.title,
    description: ticketDescription,
    relevantFiles,
  }
  const ticketContext = buildMinimalContext('interview_draft', ticketState)

  emitPhaseLog(ticketId, context.externalId, phase, 'info', `Interview council drafting started. Context: ${ticketContext.length} parts, description=${ticketDescription.length > 0 ? 'present' : 'missing'}, relevantFiles=${relevantFiles ? 'loaded' : 'missing'}.`)
  emitPhaseLog(
    ticketId,
    context.externalId,
    phase,
    'info',
    `Interview draft settings: max_initial_questions=${draftSettings.maxInitialQuestions}, ai_response_timeout=${draftSettings.draftTimeoutMs}ms, min_council_quorum=${draftSettings.minQuorum}.`,
  )
  emitPhaseLog(ticketId, context.externalId, phase, 'info', `Dispatching interview draft requests to ${members.length} council members.`)

  if (signal.aborted) throw new CancelledError(ticketId)
  const startedAt = Date.now()
  const streamStates = new Map<string, OpenCodeStreamState>()
  const liveDrafts = createPendingDrafts(members)
  upsertCouncilDraftArtifact(ticketId, phase, 'interview_drafts', liveDrafts, undefined, false, draftSettings.minQuorum)
  const result = await deliberateInterview(
    adapter,
    members,
    ticketContext,
    worktreePath,
    {
      ...draftSettings,
      maxStructuredRetries: resolveStructuredRetryRuntimeSettings(context).structuredRetryCount,
      ticketId,
    },
    signal,
    (entry) => {
      const targetStatus = mapCouncilStageToStatus('interview', entry.stage)
      const streamState = streamStates.get(entry.sessionId) ?? createOpenCodeStreamState()
      streamStates.set(entry.sessionId, streamState)
      emitOpenCodeSessionLogs(
        ticketId,
        context.externalId,
        targetStatus,
        entry.memberId,
        entry.sessionId,
        entry.stage,
        entry.response,
        entry.messages,
        streamState,
      )
    },
    (entry) => {
      const targetStatus = mapCouncilStageToStatus('interview', entry.stage)
      const streamState = streamStates.get(entry.sessionId) ?? createOpenCodeStreamState()
      streamStates.set(entry.sessionId, streamState)
      emitOpenCodeStreamEvent(
        ticketId,
        context.externalId,
        targetStatus,
        entry.memberId,
        entry.sessionId,
        entry.event,
        streamState,
      )
    },
    (entry) => {
      const targetStatus = mapCouncilStageToStatus('interview', entry.stage)
      emitOpenCodePromptLog(
        ticketId,
        context.externalId,
        targetStatus,
        entry.memberId,
        entry.event,
      )
    },
    (entry) => {
      emitDraftProgressInfoLog(ticketId, context.externalId, phase, 'Interview', entry)
      if (!applyDraftProgress(liveDrafts, entry)) return
      if (entry.structuredOutput?.repairWarnings.length) {
        emitPhaseLog(
          ticketId,
          context.externalId,
          phase,
          'info',
          `${entry.memberId} Interview draft normalization applied repairs: ${entry.structuredOutput.repairWarnings.join(' ')}`,
          { source: 'system', modelId: entry.memberId },
        )
      }
      if (entry.structuredOutput?.validationError && entry.structuredOutput.autoRetryCount > 0) {
        emitPhaseLog(
          ticketId,
          context.externalId,
          phase,
          'info',
          `${entry.memberId} Interview draft required ${entry.structuredOutput.autoRetryCount} structured retry attempt(s): ${entry.structuredOutput.validationError}`,
          { source: 'system', modelId: entry.memberId },
        )
      }
      upsertCouncilDraftArtifact(ticketId, phase, 'interview_drafts', liveDrafts, undefined, false, draftSettings.minQuorum)
    },
  )

  const draftSummary = summarizeDraftOutcomes(result.drafts)
  emitPhaseLog(
    ticketId,
    context.externalId,
    phase,
    'info',
    formatDraftRoundSummary(
      'Interview draft round',
      Date.now() - startedAt,
      draftSettings.draftTimeoutMs,
      Boolean(result.deadlineReached),
      draftSummary,
    ),
  )
  const quorum = checkQuorum(result.drafts, draftSettings.minQuorum)
  const nextStatus = quorum.passed ? 'COUNCIL_VOTING_INTERVIEW' : 'BLOCKED_ERROR'
  emitCouncilDecisionLogs(
    ticketId,
    context.externalId,
    phase,
    draftSettings.draftTimeoutMs,
    Boolean(result.deadlineReached),
    result.memberOutcomes,
    quorum,
    nextStatus,
  )

  upsertCouncilDraftArtifact(ticketId, phase, 'interview_drafts', result.drafts, result.memberOutcomes, true, draftSettings.minQuorum)
  emitPhaseLog(
    ticketId,
    context.externalId,
    phase,
    'info',
    `Saved interview draft artifact with ${Object.keys(result.memberOutcomes).length} member outcomes.`,
  )

  if (!quorum.passed) {
    throw buildCouncilQuorumErrorWithDiagnostics(
      `Council quorum not met for interview_draft: ${quorum.message}`,
      result.drafts,
    )
  }

  // Store intermediate data for vote/refine steps
  phaseIntermediate.set(`${ticketId}:interview`, {
    drafts: result.drafts,
    memberOutcomes: result.memberOutcomes,
    worktreePath,
    phase: result.phase,
    ticketState,
  })

  // DraftPhaseResult → Record<string, unknown>: structurally compatible but lacks index signature
  sendEvent({ type: 'QUESTIONS_READY', result: { ...result } })
}

export async function handleInterviewVote(
  ticketId: string,
  context: TicketContext,
  sendEvent: (event: TicketEvent) => void,
  signal: AbortSignal,
) {
  const intermediate = phaseIntermediate.get(`${ticketId}:interview`)
  if (!intermediate) {
    throw new Error('No interview drafts found: cannot vote')
  }

  const { members } = resolveCouncilMembers(context)
  const councilSettings = resolveCouncilRuntimeSettings(context)
  const interviewTicketState = intermediate.ticketState ?? (() => {
    const { ticket, relevantFiles } = loadTicketDirContext(context)
    return {
      ticketId: context.externalId,
      title: context.title,
      description: ticket?.description ?? '',
      relevantFiles,
    } satisfies TicketState
  })()
  const streamStates = new Map<string, OpenCodeStreamState>()
  const liveVotes: Vote[] = []
  const liveVoterOutcomes = members.reduce<Record<string, MemberOutcome>>((acc, member) => {
    acc[member.modelId] = 'pending'
    return acc
  }, {})
  const liveVoterDetails = new Map<string, { voterId: string; error?: string; rawResponse?: string; normalizedResponse?: string; structuredOutput?: NonNullable<typeof intermediate.drafts[number]['structuredOutput']>; rawAttempts?: NonNullable<typeof intermediate.drafts[number]['rawAttempts']> }>()

  emitPhaseLog(ticketId, context.externalId, 'COUNCIL_VOTING_INTERVIEW', 'info',
    `Interview voting started with ${members.length} council members on ${intermediate.drafts.filter(d => d.outcome === 'completed').length} drafts.`)
  upsertCouncilVoteArtifact(ticketId, 'COUNCIL_VOTING_INTERVIEW', 'interview_votes', intermediate.drafts, [], liveVoterOutcomes, [...liveVoterDetails.values()], undefined, undefined, undefined, false, councilSettings.minQuorum)

  if (signal.aborted) throw new CancelledError(ticketId)
  const voteRun = await conductVoting(
    adapter,
    members,
    intermediate.drafts,
    [],
    intermediate.worktreePath,
    intermediate.phase,
    councilSettings.draftTimeoutMs,
    signal,
    (entry) => {
      const streamState = streamStates.get(entry.sessionId) ?? createOpenCodeStreamState()
      streamStates.set(entry.sessionId, streamState)
      emitOpenCodeSessionLogs(
        ticketId,
        context.externalId,
        'COUNCIL_VOTING_INTERVIEW',
        entry.memberId,
        entry.sessionId,
        entry.stage,
        entry.response,
        entry.messages,
        streamState,
      )
    },
    (entry) => {
      const streamState = streamStates.get(entry.sessionId) ?? createOpenCodeStreamState()
      streamStates.set(entry.sessionId, streamState)
      emitOpenCodeStreamEvent(
        ticketId,
        context.externalId,
        'COUNCIL_VOTING_INTERVIEW',
        entry.memberId,
        entry.sessionId,
        entry.event,
        streamState,
      )
    },
    (entry) => {
      emitOpenCodePromptLog(
        ticketId,
        context.externalId,
        'COUNCIL_VOTING_INTERVIEW',
        entry.memberId,
        entry.event,
      )
    },
    (entry) => {
      applyVoteProgress({ votes: liveVotes, voterOutcomes: liveVoterOutcomes, voterDetails: liveVoterDetails }, entry)
      upsertCouncilVoteArtifact(ticketId, 'COUNCIL_VOTING_INTERVIEW', 'interview_votes', intermediate.drafts, liveVotes, liveVoterOutcomes, [...liveVoterDetails.values()], undefined, undefined, undefined, false, councilSettings.minQuorum)
    },
    ({ anonymizedDrafts, rubric }) => buildInterviewVotePrompt(
      interviewTicketState,
      anonymizedDrafts.map(draft => draft.content),
      rubric,
    ),
    {
      ticketId,
      phase: 'COUNCIL_VOTING_INTERVIEW',
    },
    PROM2.toolPolicy,
    resolveStructuredRetryRuntimeSettings(context).structuredRetryCount,
  )

  const voteQuorum = checkMemberResponseQuorum(voteRun.memberOutcomes, councilSettings.minQuorum)
  const nextVoteStatus = voteQuorum.passed ? 'COMPILING_INTERVIEW' : 'BLOCKED_ERROR'
  emitCouncilDecisionLogs(
    ticketId,
    context.externalId,
    'COUNCIL_VOTING_INTERVIEW',
    councilSettings.draftTimeoutMs,
    voteRun.deadlineReached,
    voteRun.memberOutcomes,
    voteQuorum,
    nextVoteStatus,
  )

  if (!voteQuorum.passed) {
    upsertCouncilVoteArtifact(
      ticketId,
      'COUNCIL_VOTING_INTERVIEW',
      'interview_votes',
      intermediate.drafts,
      voteRun.votes,
      voteRun.memberOutcomes,
      voteRun.voterDetails,
      voteRun.presentationOrders,
      undefined,
      undefined,
      true,
      councilSettings.minQuorum,
    )
    throw buildCouncilQuorumErrorWithDiagnostics(
      `Interview voting quorum not met: ${voteQuorum.message}`,
      voteRun.voterDetails,
    )
  }

  if (voteRun.votes.length === 0) {
    throw new Error('Interview voting failed: no valid vote responses received')
  }

  const { winnerId, totalScore } = selectWinner(voteRun.votes, members)

  // Store vote results for refine step
  intermediate.votes = voteRun.votes
  intermediate.presentationOrders = voteRun.presentationOrders
  intermediate.winnerId = winnerId

  upsertCouncilVoteArtifact(
    ticketId,
    'COUNCIL_VOTING_INTERVIEW',
    'interview_votes',
    intermediate.drafts,
    voteRun.votes,
    voteRun.memberOutcomes,
    voteRun.voterDetails,
    voteRun.presentationOrders,
    winnerId,
    totalScore,
    true,
    councilSettings.minQuorum,
  )
  emitPhaseLog(
    ticketId,
    context.externalId,
    'COUNCIL_VOTING_INTERVIEW',
    'info',
    `Interview voting selected winner: ${winnerId} (score: ${totalScore}).`,
    { source: 'system', modelId: winnerId },
  )
  sendEvent({ type: 'WINNER_SELECTED', winner: winnerId })
}

export async function handleInterviewCompile(
  ticketId: string,
  context: TicketContext,
  sendEvent: (event: TicketEvent) => void,
  signal: AbortSignal,
) {
  const intermediate = phaseIntermediate.get(`${ticketId}:interview`)
  if (!intermediate || !intermediate.winnerId) {
    throw new Error('No interview vote results found: cannot refine')
  }

  const winnerDraft = requireWinnerDraft(intermediate.drafts, intermediate.winnerId, 'Interview')
  const losingDrafts = intermediate.drafts.filter(d => d.memberId !== intermediate.winnerId && d.outcome === 'completed')
  const councilSettings = resolveCouncilRuntimeSettings(context)
  const interviewTicketState = intermediate.ticketState ?? (() => {
    const { ticket, relevantFiles } = loadTicketDirContext(context)
    return {
      ticketId: context.externalId,
      title: context.title,
      description: ticket?.description ?? '',
      relevantFiles,
    } satisfies TicketState
  })()
  const streamStates = new Map<string, OpenCodeStreamState>()

  emitPhaseLog(ticketId, context.externalId, 'COMPILING_INTERVIEW', 'info',
    `Interview refinement started. Winner: ${intermediate.winnerId}, incorporating ideas from ${losingDrafts.length} alternative drafts.`,
    { source: 'system', modelId: intermediate.winnerId })

  if (signal.aborted) throw new CancelledError(ticketId)

  // Refinement cross-validates against the winning draft, so an unparseable
  // winner fails every attempt identically: the retry prompt asks the model to
  // rewrite its refinement, and the input that actually broke is not the one it
  // can change. The beads and PRD phases check this up front; so does this one.
  // Cap of 0 — uncapped — because that is what the refinement validator parses
  // the same winner with. Passing the live cap here made the pre-check stricter
  // than the guard it stands in front of, so a winner the refinement would have
  // accepted could be refused as unparseable.
  const interviewWinnerCheck = normalizeInterviewQuestionsOutput(winnerDraft.content, 0)
  if (!interviewWinnerCheck.ok) {
    throw new Error(
      `Winning interview draft from ${winnerDraft.memberId} could not be parsed, so refinement cannot cross-validate against it: ${interviewWinnerCheck.error}`,
    )
  }

  let structuredMeta = buildStructuredMetadata({ autoRetryCount: 0, repairApplied: false, repairWarnings: [] })
  let parsedRefinementChanges: InterviewQuestionChange[] = []
  const refinementRun = await refineDraft(
    adapter,
    winnerDraft,
    losingDrafts,
    [],
    intermediate.worktreePath,
    councilSettings.draftTimeoutMs,
    signal,
    (entry) => {
      const streamState = streamStates.get(entry.sessionId) ?? createOpenCodeStreamState()
      streamStates.set(entry.sessionId, streamState)
      emitOpenCodeSessionLogs(
        ticketId,
        context.externalId,
        'COMPILING_INTERVIEW',
        entry.memberId,
        entry.sessionId,
        entry.stage,
        entry.response,
        entry.messages,
        streamState,
      )
    },
    (entry) => {
      const streamState = streamStates.get(entry.sessionId) ?? createOpenCodeStreamState()
      streamStates.set(entry.sessionId, streamState)
      emitOpenCodeStreamEvent(
        ticketId,
        context.externalId,
        'COMPILING_INTERVIEW',
        entry.memberId,
        entry.sessionId,
        entry.event,
        streamState,
      )
    },
    (entry) => {
      emitOpenCodePromptLog(
        ticketId,
        context.externalId,
        'COMPILING_INTERVIEW',
        entry.memberId,
        entry.event,
      )
    },
    {
      ticketId,
      phase: 'COMPILING_INTERVIEW',
    },
    (activeWinnerDraft, activeLosingDrafts) => buildInterviewRefinePrompt(
      interviewTicketState,
      activeWinnerDraft,
      activeLosingDrafts,
    ),
    (content) => {
      const losingDraftMeta = losingDrafts.map((d) => ({ memberId: d.memberId, content: d.content }))
      const result = normalizeInterviewRefinementOutput(
        content,
        winnerDraft.content,
        resolveInterviewDraftSettings(context).maxInitialQuestions,
        losingDraftMeta,
      )
      if (!result.ok) {
        const retryAttempt = (structuredMeta.autoRetryCount ?? 0) + 1
        structuredMeta = buildStructuredMetadata(structuredMeta, {
          autoRetryCount: retryAttempt,
          validationError: result.error,
          ...(result.retryDiagnostic
            ? { retryDiagnostics: [withStructuredRetryDiagnosticAttempt(result.retryDiagnostic, retryAttempt)!] }
            : {}),
        })
        throw new Error(result.error)
      }
      structuredMeta = buildStructuredMetadata(structuredMeta, {
        repairApplied: result.repairApplied,
        repairWarnings: result.repairWarnings,
        autoRetryCount: structuredMeta.autoRetryCount,
      })
      parsedRefinementChanges = result.value.changes
      return { normalizedContent: result.normalizedContent }
    },
    PROM3.outputFormat,
    undefined,
    PROM3.toolPolicy,
    resolveStructuredRetryRuntimeSettings(context).structuredRetryCount,
    resolveCouncilMembers(context).members.find((member) => member.modelId === winnerDraft.memberId)?.variant,
  )
  const refinedContent = refinementRun.content

  // Clean up intermediate data
  phaseIntermediate.delete(`${ticketId}:interview`)

  try {
    const paths = getTicketPaths(ticketId)
    if (!paths) {
      throw new TicketWorkspaceNotInitializedError(`Ticket workspace not initialized: missing ticket paths for ${context.externalId}`)
    }
    const losingDraftMeta = losingDrafts.map((d) => ({ memberId: d.memberId, content: d.content }))
    const compiledArtifact = buildCompiledInterviewArtifact(
      intermediate.winnerId,
      refinedContent,
      winnerDraft.content,
      resolveInterviewDraftSettings(context).maxInitialQuestions,
      losingDraftMeta,
    )
    const uiDiffArtifact = parsedRefinementChanges.length > 0
      ? buildInterviewUiRefinementDiffArtifactFromChanges({
          winnerId: intermediate.winnerId,
          changes: parsedRefinementChanges,
        })
      : buildInterviewUiRefinementDiffArtifact({
          winnerId: intermediate.winnerId,
          winnerDraftContent: winnerDraft.content,
          refinedContent: compiledArtifact.refinedContent,
          losingDrafts: losingDrafts.map((draft) => ({ memberId: draft.memberId, content: draft.content })),
        })

    insertPhaseArtifact(ticketId, {
      phase: 'COMPILING_INTERVIEW',
      artifactType: 'interview_compiled',
      content: JSON.stringify({
        refinedContent: compiledArtifact.refinedContent,
        ...(refinementRun.steeredByOperator ? { steeredByOperator: true } : {}),
        ...(refinementRun.rawAttempts.length > 0 ? { rawAttempts: refinementRun.rawAttempts } : {}),
      }),
    })
    persistUiArtifactCompanionArtifact(ticketId, 'COMPILING_INTERVIEW', 'interview_compiled', {
      winnerId: compiledArtifact.winnerId,
      questions: compiledArtifact.questions,
      questionCount: compiledArtifact.questionCount,
      structuredOutput: structuredMeta,
      ...(refinementRun.steeredByOperator ? { steeredByOperator: true } : {}),
      ...(refinementRun.rawAttempts.length > 0 ? { rawAttempts: refinementRun.rawAttempts } : {}),
    })

    // Persist winnerId separately so it survives server restarts and is available
    // for VERIFYING_INTERVIEW_COVERAGE and downstream phases (PROM4/PROM5 wiring)
    insertPhaseArtifact(ticketId, {
      phase: 'COMPILING_INTERVIEW',
      artifactType: 'interview_winner',
      content: JSON.stringify({ winnerId: intermediate.winnerId }),
    })
    persistUiRefinementDiffArtifact(ticketId, 'COMPILING_INTERVIEW', paths.ticketDir, uiDiffArtifact)

    emitModelSystemLog(
      ticketId,
      context.externalId,
      'COMPILING_INTERVIEW',
      'info',
      `Compiled final interview from winner ${intermediate.winnerId}. Validated ${compiledArtifact.questionCount} normalized questions.`,
      intermediate.winnerId,
    )

    sendEvent({ type: 'READY' })
    broadcaster.broadcast(ticketId, 'needs_input', {
      ticketId,
      type: 'interview_questions',
      context: {
        questions: compiledArtifact.refinedContent,
        parsedQuestions: compiledArtifact.questions,
        winnerId: intermediate.winnerId,
      },
    })
  } catch (error) {
    const message = getErrorMessage(error)
    throw new Error(`PROM3 refinement output failed validation: ${message}`)
  }
}

/**
 * Fast Track's whole interview: the main implementer writes one short batch,
 * with no council, no follow-ups, no coverage check and no approval. The batch
 * is stored as the current one, so the answer screen and routes work unchanged.
 */
export async function handleFastTrackInterview(
  ticketId: string,
  context: TicketContext,
  sendEvent: (event: TicketEvent) => void,
  signal: AbortSignal,
) {
  const phase = 'COMPILING_INTERVIEW' as const
  const { worktreePath, ticket, relevantFiles } = loadTicketDirContext(context)
  const member = resolveImplementerMember(context)
  const prompt = buildPromptFromTemplate(PROM_FAST_TRACK_INTERVIEW, buildMinimalContext('interview_draft', {
    ticketId: context.externalId,
    title: context.title,
    description: ticket?.description ?? '',
    relevantFiles,
  }))

  const parseBatch = (content: string) => {
    const result = normalizeInterviewTurnOutput(content, FAST_TRACK_MAX_INTERVIEW_QUESTIONS, true)
    if (result.ok && result.value.kind === 'batch') return { ...result, batch: result.value.batch }
    const error = result.ok ? 'Expected one <INTERVIEW_BATCH> block with questions' : result.error
    throw attachStructuredRetryDiagnostic(
      new Error(error),
      (result.ok ? undefined : result.retryDiagnostic)
        ?? buildStructuredRetryDiagnostic({ attempt: 1, rawResponse: content, validationError: error }),
    )
  }

  let parsed: ReturnType<typeof parseBatch>
  let structuredOutput: DraftResult['structuredOutput']
  if (isMockOpenCodeMode()) {
    parsed = parseBatch(`<INTERVIEW_BATCH>\n${buildYamlDocument({
      batch_number: 1,
      progress: { current: 1, total: 1 },
      is_final_free_form: false,
      ai_commentary: 'Mock Fast Track batch ready.',
      questions: buildMockInterviewQuestions(),
    })}\n</INTERVIEW_BATCH>`)
  } else {
    const streamState = createOpenCodeStreamState()
    let accepted: ReturnType<typeof parseBatch> | undefined
    emitPhaseLog(ticketId, context.externalId, phase, 'info', `Asking ${member.modelId} for the Fast Track questions.`)
    const run = await generateDrafts(
      adapter,
      [member],
      [{ type: 'text', content: prompt }],
      worktreePath,
      resolveCouncilRuntimeSettings(context).draftTimeoutMs,
      signal,
      (entry) => emitOpenCodeSessionLogs(
        ticketId, context.externalId, phase, entry.memberId, entry.sessionId, entry.stage, entry.response, entry.messages, streamState,
      ),
      (entry) => emitOpenCodeStreamEvent(
        ticketId, context.externalId, phase, entry.memberId, entry.sessionId, entry.event, streamState,
      ),
      undefined,
      (content) => {
        accepted = parseBatch(content)
        return {
          normalizedContent: accepted.normalizedContent,
          repairApplied: accepted.repairApplied,
          repairWarnings: accepted.repairWarnings,
        }
      },
      {
        ticketId,
        phase,
        toolPolicy: PROM_FAST_TRACK_INTERVIEW.toolPolicy,
        onPromptDispatched: (entry) => emitOpenCodePromptLog(ticketId, context.externalId, phase, entry.memberId, entry.event),
        maxStructuredRetries: resolveStructuredRetryRuntimeSettings(context).structuredRetryCount,
        structuredRetrySchemaReminder: PROM_FAST_TRACK_INTERVIEW.outputFormat,
      },
    )
    throwIfAborted(signal, ticketId)
    const quorum = checkQuorum(run.drafts, 1)
    if (!quorum.passed || !accepted) {
      throw buildCouncilQuorumErrorWithDiagnostics(`Fast Track questions failed: ${run.drafts[0]?.error ?? quorum.message}`, run.drafts)
    }
    parsed = accepted
    structuredOutput = run.drafts[0]?.structuredOutput
  }

  const { batch } = parsed
  if (batch.questions.length === 0) {
    // Nothing is open, so there is no batch to answer: plan straight away, as with the interview Off.
    emitModelSystemLog(ticketId, context.externalId, phase, 'info',
      `Fast Track has nothing to ask. Writing the bead plan.${batch.aiCommentary ? ` ${batch.aiCommentary}` : ''}`, member.modelId)
    sendEvent({ type: 'INTERVIEW_COMPLETE' })
    return
  }
  // The compiled list and the batch must agree on every field, and a compiled question needs a phase.
  const questions = batch.questions.map((question) => ({ ...question, phase: question.phase ?? 'Foundation' }))
  const compiledQuestions = questions.map(({ id, phase: questionPhase, question }) => ({ id, phase: questionPhase, question }))
  const emptySnapshot = createInterviewSessionSnapshot({
    winnerId: member.modelId,
    compiledQuestions,
    maxInitialQuestions: FAST_TRACK_MAX_INTERVIEW_QUESTIONS,
    followUpBudgetPercent: 0,
  })
  const persistedBatch = buildPersistedBatch(
    {
      questions,
      progress: { current: 1, total: 1 },
      isComplete: false,
      isFinalFreeForm: false,
      aiCommentary: batch.aiCommentary,
      batchNumber: 1,
    },
    'fast_track',
    emptySnapshot,
  )

  // Same artifacts as a council interview, so the answer screen and history read them unchanged.
  insertPhaseArtifact(ticketId, {
    phase,
    artifactType: 'interview_compiled',
    content: JSON.stringify({ refinedContent: buildYamlDocument({ questions: compiledQuestions }) }),
  })
  persistUiArtifactCompanionArtifact(ticketId, phase, 'interview_compiled', {
    winnerId: member.modelId,
    questions: compiledQuestions,
    questionCount: compiledQuestions.length,
    ...(structuredOutput ? { structuredOutput } : {}),
  })
  insertPhaseArtifact(ticketId, {
    phase,
    artifactType: 'interview_winner',
    content: JSON.stringify({ winnerId: member.modelId }),
  })
  persistInterviewSession(ticketId, recordPreparedBatch(emptySnapshot, persistedBatch))
  emitModelSystemLog(ticketId, context.externalId, phase, 'info',
    `Fast Track interview ready with ${compiledQuestions.length} question(s).`, member.modelId)
  sendEvent({ type: 'READY' })
}

export async function handleInterviewQAStart(
  ticketId: string,
  context: TicketContext,
  sendEvent: (event: TicketEvent) => void,
  signal: AbortSignal,
) {
  if (context.lockedFastTrackEnabled) {
    // The one batch was stored while compiling; there is no PROM4 session to start.
    const snapshot = readInterviewSessionSnapshotArtifact(ticketId)
    if (snapshot?.currentBatch) {
      broadcaster.broadcast(ticketId, 'needs_input', { ticketId, type: 'interview_batch', batch: snapshot.currentBatch })
    } else if (snapshot?.completedAt) {
      // Answers were saved but the process stopped before the ticket moved on, possibly
      // before interview.yaml was written. Write it again so the plan still sees them.
      writeCanonicalInterview(context.externalId, loadTicketDirContext(context).ticketDir, snapshot)
      sendEvent({ type: 'INTERVIEW_COMPLETE' })
    } else {
      sendEvent({ type: 'ERROR', message: 'Fast Track interview questions are missing; retry the interview.', codes: ['FAST_TRACK_NO_QUESTIONS'] })
    }
    return
  }

  const continuationRequested = getPendingSessionContinuationForTicketPhase(ticketId, 'WAITING_INTERVIEW_ANSWERS') !== null
  const retryRequested = getLatestPhaseArtifact(ticketId, INTERVIEW_RETRY_REQUESTED_ARTIFACT, 'WAITING_INTERVIEW_ANSWERS')?.content === 'true'
  if (!retryRequested && !continuationRequested) restoreInterruptedInterviewBatch(ticketId)
  else clearInterruptedInterviewBatch(ticketId)
  const persistedSnapshot = continuationRequested ? readInterviewRetrySnapshot(ticketId) : readInterviewSessionSnapshotArtifact(ticketId)
  if (persistedSnapshot?.currentBatch && !retryRequested && !continuationRequested) {
    emitPhaseLog(
      ticketId,
      context.externalId,
      'WAITING_INTERVIEW_ANSWERS',
      'info',
      `Resuming persisted interview batch ${persistedSnapshot.currentBatch.batchNumber}.`,
    )
    broadcaster.broadcast(ticketId, 'needs_input', {
      ticketId,
      type: 'interview_batch',
      batch: persistedSnapshot.currentBatch,
    })
    return
  }

  const restoredSession = retryRequested || continuationRequested ? null : await restoreInterviewQASession(ticketId, signal)
  if (restoredSession) {
    emitModelSystemLog(
      ticketId,
      context.externalId,
      'WAITING_INTERVIEW_ANSWERS',
      'info',
      `Reattached PROM4 session ${restoredSession.sessionId} for ${restoredSession.winnerId}.`,
      restoredSession.winnerId,
    )
    return
  }

  const { worktreePath, ticket, relevantFiles } = loadTicketDirContext(context)
  const interviewSettings = resolveInterviewDraftSettings(context)

  // Resolve winnerId from persisted artifact
  const winnerArtifact = getLatestPhaseArtifact(ticketId, 'interview_winner')

  let winnerId = ''
  if (winnerArtifact) {
    try {
      const parsed = JSON.parse(winnerArtifact.content) as { winnerId?: string }
      winnerId = parsed.winnerId ?? ''
    } catch { /* ignore */ }
  }
  if (!winnerId) {
    const msg = 'No interview winner found: cannot start PROM4 session'
    emitPhaseLog(ticketId, context.externalId, 'WAITING_INTERVIEW_ANSWERS', 'error', msg)
    sendEvent({ type: 'ERROR', message: msg, codes: ['PROM4_NO_WINNER'] })
    return
  }

  const compiledArtifact = getLatestPhaseArtifact(ticketId, 'interview_compiled')

  let compiledInterview: ReturnType<typeof requireCompiledInterviewArtifact>
  try {
    compiledInterview = requireCompiledInterviewArtifact(compiledArtifact?.content)
  } catch (error) {
    const details = getErrorMessage(error)
    const code = compiledArtifact ? 'PROM4_INVALID_COMPILED_INTERVIEW' : 'PROM4_NO_COMPILED_INTERVIEW'
    const msg = compiledArtifact
      ? `Compiled interview artifact invalid; cannot start PROM4 session: ${details}`
      : 'No validated compiled interview found: cannot start PROM4 session'
    emitPhaseLog(ticketId, context.externalId, 'WAITING_INTERVIEW_ANSWERS', 'error', msg)
    sendEvent({ type: 'ERROR', message: msg, codes: [code] })
    return
  }

  const ticketState: TicketState = {
    ticketId: context.externalId,
    title: context.title,
    description: ticket?.description ?? '',
    relevantFiles,
    interview: compiledInterview.refinedContent,
  }

  const baseSnapshot = persistedSnapshot ?? createInterviewSessionSnapshot({
    winnerId,
    compiledQuestions: compiledInterview.questions,
    maxInitialQuestions: interviewSettings.maxInitialQuestions,
    followUpBudgetPercent: interviewSettings.coverageFollowUpBudgetPercent,
  })

  emitModelSystemLog(
    ticketId,
    context.externalId,
    'WAITING_INTERVIEW_ANSWERS',
    'info',
    `Starting PROM4 interview session with winning model: ${winnerId}`,
    winnerId,
  )

  if (signal.aborted) throw new CancelledError(ticketId)
  const streamState = createOpenCodeStreamState()

  const { sessionId, firstBatch } = await startInterviewSession(
    adapter,
    worktreePath,
    winnerId,
    compiledInterview.refinedContent,
    ticketState,
    interviewSettings.maxInitialQuestions,
    interviewSettings.coverageFollowUpBudgetPercent,
    signal,
    (entry) => {
      emitOpenCodeStreamEvent(
        ticketId,
        context.externalId,
        'WAITING_INTERVIEW_ANSWERS',
        winnerId,
        entry.sessionId,
        entry.event,
        streamState,
      )
    },
    (entry) => {
      emitOpenCodePromptLog(
        ticketId,
        context.externalId,
        'WAITING_INTERVIEW_ANSWERS',
        winnerId,
        entry.event,
      )
    },
    ticketId,
    interviewSettings.draftTimeoutMs,
    resolveStructuredRetryRuntimeSettings(context).structuredRetryCount,
    persistedSnapshot ?? undefined,
  )
  throwIfAborted(signal, ticketId)

  // Store session info
  interviewQASessions.set(ticketId, { sessionId, winnerId })
  insertPhaseArtifact(ticketId, {
    phase: 'WAITING_INTERVIEW_ANSWERS',
    artifactType: INTERVIEW_QA_SESSION_ARTIFACT,
    content: JSON.stringify({ sessionId, winnerId }),
  })

  const submittedBatch = baseSnapshot.batchHistory.at(-1)
  if ((retryRequested || continuationRequested) && submittedBatch) {
    recordInterviewSkipReceipts({
      ticketId, externalId: context.externalId, ticketStatusBefore: 'WAITING_INTERVIEW_ANSWERS',
      surface: 'interview_question', snapshot: baseSnapshot,
      questionIds: submittedBatch.questionIds, batchNumber: submittedBatch.batchNumber,
    })
  }
  clearInterviewRecoveryArtifacts(ticketId)
  if (firstBatch.isComplete) {
    const completedSnapshot = markInterviewSessionComplete(baseSnapshot, firstBatch.finalYaml)
    const paths = getTicketPaths(ticketId)
    if (!paths) throw new TicketWorkspaceNotInitializedError('Ticket workspace not initialized')
    writeCanonicalInterview(context.externalId, paths.ticketDir, completedSnapshot)
    persistInterviewSession(ticketId, completedSnapshot)
    logInterviewBatchNormalization(ticketId, context.externalId, winnerId, sessionId, firstBatch)
    await completeInterviewQASession(ticketId)
    sendEvent({ type: 'INTERVIEW_COMPLETE' })
    return
  }

  const persistedBatch = buildPersistedBatch(firstBatch, 'prom4', baseSnapshot)
  const updatedSnapshot = recordPreparedBatch(baseSnapshot, persistedBatch)
  persistInterviewSession(ticketId, updatedSnapshot)
  logInterviewBatchNormalization(ticketId, context.externalId, winnerId, sessionId, firstBatch)

  emitModelSystemLog(
    ticketId,
    context.externalId,
    'WAITING_INTERVIEW_ANSWERS',
    'info',
    `PROM4 session started (session=${sessionId}). First batch: ${persistedBatch.questions.length} questions.`,
    winnerId,
  )
  emitAiMilestone(
    ticketId,
    context.externalId,
    'WAITING_INTERVIEW_ANSWERS',
    `PROM4 session created for ${winnerId} (session=${sessionId}).`,
    `${sessionId}:prom4-created`,
    {
      modelId: winnerId,
      sessionId,
      source: `model:${winnerId}`,
    },
  )

  // Broadcast first batch to frontend via SSE
  broadcaster.broadcast(ticketId, 'needs_input', {
    ticketId,
    type: 'interview_batch',
    batch: persistedBatch,
  })
}

/**
 * Handle a batch of user answers submitted during the PROM4 interview loop.
 * Called by the API route, not the state machine subscriber.
 */
export async function handleInterviewQABatch(
  ticketId: string,
  batchAnswers: Record<string, string>,
  selectedOptions: Record<string, string[]> = {},
  skipReasons: Record<string, string> = {},
  skipReceipt?: InterviewBatchSkipReceipt,
  claimToken?: string,
  onPersisted?: (receipt: InterviewBatchSkipReceipt) => void,
): Promise<BatchResponse> {
  const snapshot = readInterviewSessionSnapshotArtifact(ticketId)
  if (!snapshot?.currentBatch) {
    throw new Error('No active interview batch for this ticket')
  }

  const ticket = getTicketByRef(ticketId)
  const externalId = ticket?.externalId ?? ticketId
  const currentBatch = snapshot.currentBatch
  const answeredSnapshot = recordBatchAnswers(snapshot, batchAnswers, selectedOptions, skipReasons)

  // Record receipts immediately after the matching snapshot commit. Keeping
  // the write behind the CAS means a rejected coverage submission cannot leave
  // skip history for an answer state that never became authoritative.
  const recordBatchSkipReceipt = () => {
    const actionId = recordInterviewSkipReceipts({
      ticketId,
      externalId,
      ticketStatusBefore: ticket?.status ?? 'WAITING_INTERVIEW_ANSWERS',
      surface: 'interview_question',
      snapshot: answeredSnapshot,
      questionIds: currentBatch.questions.map((question) => question.id),
      batchNumber: currentBatch.batchNumber,
    })
    if (skipReceipt) {
      if (actionId) skipReceipt.actionId = actionId
      else delete skipReceipt.actionId
    }
    return actionId
  }

  if (isMockOpenCodeMode()) {
    if (currentBatch.source === 'prom4' && currentBatch.batchNumber === 1) {
      const followUpBatch = buildPersistedBatch(
        {
          questions: buildMockInterviewFollowUpQuestions().map(({ id, question, phase, priority, rationale }) => ({
            id,
            question,
            phase,
            priority,
            rationale,
          })),
          progress: { current: 2, total: 2 },
          isComplete: false,
          isFinalFreeForm: false,
          aiCommentary: 'Mock follow-up batch ready.',
          batchNumber: 2,
        },
        'prom4',
        answeredSnapshot,
      )
      const updatedSnapshot = recordPreparedBatch(answeredSnapshot, followUpBatch)
      persistInterviewSession(ticketId, updatedSnapshot)
      recordBatchSkipReceipt()
      return followUpBatch
    }

    const completedSnapshot = markInterviewSessionComplete(answeredSnapshot)
    const paths = getTicketPaths(ticketId)
    if (paths) {
      writeCanonicalInterview(ticket?.externalId ?? ticketId, paths.ticketDir, completedSnapshot)
    }
    persistInterviewSession(ticketId, completedSnapshot)
    recordBatchSkipReceipt()
    return {
      questions: [],
      progress: currentBatch.progress,
      isComplete: true,
      isFinalFreeForm: currentBatch.isFinalFreeForm,
      aiCommentary: 'Mock interview complete.',
      batchNumber: currentBatch.batchNumber,
    }
  }

  if (currentBatch.source !== 'prom4') {
    const isFastTrack = currentBatch.source === 'fast_track'
    const paths = getTicketPaths(ticketId)
    if (!paths) {
      throw new TicketWorkspaceNotInitializedError(`Ticket workspace not initialized: missing ticket paths for ${externalId}`)
    }
    const completedSnapshot = markInterviewSessionComplete(answeredSnapshot)
    const expectedFingerprint = snapshotFingerprint(snapshot)
    if (!claimToken || !persistInterviewSessionIfCurrent(ticketId, expectedFingerprint, completedSnapshot, claimToken)) {
      throw new Error('Interview batch changed or its claim expired before processing completed')
    }
    let batchSkipActionId: string | null = null
    try {
      batchSkipActionId = recordBatchSkipReceipt()
      writeCanonicalInterview(externalId, paths.ticketDir, completedSnapshot)
    } catch (error) {
      persistInterviewSessionIfCurrent(ticketId, snapshotFingerprint(completedSnapshot), snapshot, claimToken)
      if (batchSkipActionId) deleteSkipReceiptsForAction(ticketId, batchSkipActionId)
      if (skipReceipt) delete skipReceipt.actionId
      throw error
    }
    await completeInterviewQASession(ticketId)
    emitPhaseLog(
      ticketId,
      externalId,
      'WAITING_INTERVIEW_ANSWERS',
      'info',
      isFastTrack
        ? 'Fast Track answers captured. Writing the bead plan.'
        : `Coverage follow-up batch ${currentBatch.batchNumber} captured. Returning to interview coverage verification.`,
    )
    return {
      questions: [],
      progress: currentBatch.progress,
      isComplete: true,
      isFinalFreeForm: false,
      aiCommentary: isFastTrack ? 'Answers captured. Writing the bead plan.' : 'Coverage follow-up answers captured. Re-running coverage.',
      batchNumber: currentBatch.batchNumber,
    }
  }

  // Persist intermediate state immediately: answers saved, currentBatch cleared.
  // The asynchronous PROM4 path uses the same claim-and-content CAS as its
  // result and rollback writes, so a worker that lost ownership cannot clear a
  // successor's batch before it reaches its first await.
  const needsClaimedPersistence = !isMockOpenCodeMode()
  const hasInterruptedBatchMarker = needsClaimedPersistence
    && currentBatch.source === 'prom4'
    && Boolean(claimToken)
  if (hasInterruptedBatchMarker) {
    writeInterruptedInterviewBatch(ticketId, {
      originalSnapshot: cloneSnapshot(snapshot),
      answeredSnapshotFingerprint: snapshotFingerprint(answeredSnapshot),
    })
  }
  const persistedWithClaim = needsClaimedPersistence
    && Boolean(claimToken && persistInterviewSessionIfCurrent(ticketId, snapshotFingerprint(snapshot), answeredSnapshot, claimToken))
  if (needsClaimedPersistence && !persistedWithClaim) {
    if (hasInterruptedBatchMarker) clearInterruptedInterviewBatch(ticketId)
    if (skipReceipt?.actionId) {
      deleteSkipReceiptsForAction(ticketId, skipReceipt.actionId)
      delete skipReceipt.actionId
    }
    throw new Error('Interview batch changed or its claim expired before processing started')
  }
  if (!needsClaimedPersistence) {
    persistInterviewSession(ticketId, answeredSnapshot)
  }
  recordBatchSkipReceipt()
  if (skipReceipt) skipReceipt.persistedUpdatedAt = answeredSnapshot.updatedAt
  if (skipReceipt) skipReceipt.persistedSnapshotFingerprint = snapshotFingerprint(answeredSnapshot)
  if (skipReceipt) onPersisted?.(skipReceipt)

  // Get session info from memory or reload from DB
  const persistedSessionInfo = readInterviewQASessionArtifact(ticketId)
  const signal = getOrCreateAbortSignal(ticketId)
  let sessionInfo = await restoreInterviewQASession(ticketId, signal)
  if (!sessionInfo) {
    if (persistedSessionInfo?.sessionId === 'mock-session') {
      const paths = getTicketPaths(ticketId)
      if (!paths) {
        throw new TicketWorkspaceNotInitializedError(`Ticket workspace not initialized: missing ticket paths for ${externalId}`)
      }

      const nextMockBatch = buildPersistedMockInterviewBatch(answeredSnapshot)
      if (!nextMockBatch) {
        const rawFinalYaml = buildCanonicalInterviewYaml(externalId, answeredSnapshot)
        const completedSnapshot = markInterviewSessionComplete(answeredSnapshot, rawFinalYaml)
        writeCanonicalInterview(externalId, paths.ticketDir, completedSnapshot)
        persistInterviewSession(ticketId, completedSnapshot)

        emitPhaseLog(
          ticketId,
          externalId,
          'WAITING_INTERVIEW_ANSWERS',
          'info',
          'Persisted mock interview completed after restart-safe batch replay.',
        )

        return {
          questions: [],
          progress: currentBatch.progress,
          isComplete: true,
          isFinalFreeForm: currentBatch.isFinalFreeForm,
          aiCommentary: 'Mock interview complete.',
          batchNumber: currentBatch.batchNumber,
        }
      }

      const persistedNextBatch = buildPersistedBatch(nextMockBatch, 'prom4', answeredSnapshot)
      const updatedSnapshot = recordPreparedBatch(answeredSnapshot, persistedNextBatch)
      persistInterviewSession(ticketId, updatedSnapshot)

      emitPhaseLog(
        ticketId,
        externalId,
        'WAITING_INTERVIEW_ANSWERS',
        'info',
        `Persisted mock interview advanced to batch ${persistedNextBatch.batchNumber}.`,
      )

      return persistedNextBatch
    }

  }

  const streamState = createOpenCodeStreamState()
  const formattedAnswers = buildFormattedBatchAnswers(currentBatch.questions, batchAnswers, selectedOptions)
  const paths = getTicketPaths(ticketId)
  let result: BatchResponse | undefined
  const winnerId = sessionInfo?.winnerId ?? persistedSessionInfo?.winnerId ?? snapshot.winnerId
  const onStreamEvent = (entry: { sessionId: string; event: Parameters<typeof emitOpenCodeStreamEvent>[5] }) => {
    emitOpenCodeStreamEvent(
      ticketId,
      externalId,
      'WAITING_INTERVIEW_ANSWERS',
      winnerId,
      entry.sessionId,
      entry.event,
      streamState,
    )
  }
  const onPromptDispatched = (entry: { sessionId: string; event: Parameters<typeof emitOpenCodePromptLog>[4] }) => {
    emitOpenCodePromptLog(
      ticketId,
      externalId,
      'WAITING_INTERVIEW_ANSWERS',
      winnerId,
      entry.event,
    )
  }
  if (!sessionInfo) {
    if (!paths) {
      throw new TicketWorkspaceNotInitializedError(`Ticket workspace not initialized: missing ticket paths for ${externalId}`)
    }
    const replacement = await startInterviewSession(
      adapter,
      paths.worktreePath,
      winnerId,
      '',
      {
        ticketId: externalId,
        title: ticket?.title ?? '',
        description: ticket?.description ?? '',
      },
      answeredSnapshot.maxInitialQuestions,
      0,
      signal,
      onStreamEvent,
      onPromptDispatched,
      ticketId,
      resolveAiResponseTimeoutForTicket(ticketId),
      resolveStructuredRetryCountForTicket(ticketId),
      answeredSnapshot,
    )
    sessionInfo = { sessionId: replacement.sessionId, winnerId }
    interviewQASessions.set(ticketId, sessionInfo)
    upsertLatestPhaseArtifact(
      ticketId,
      INTERVIEW_QA_SESSION_ARTIFACT,
      'WAITING_INTERVIEW_ANSWERS',
      JSON.stringify(sessionInfo),
    )
    result = replacement.firstBatch
  }
  let restartOptions: Parameters<typeof submitBatchToSession>[9] | undefined
  if (paths) {
    restartOptions = {
      projectPath: paths.worktreePath,
      ticketState: {
        ticketId: externalId,
        title: ticket?.title ?? '',
        description: ticket?.description ?? '',
      },
      snapshot: answeredSnapshot,
    }
  }
  if (sessionInfo && !result) {
    result = await submitBatchToSession(
      adapter,
      sessionInfo.sessionId,
      formattedAnswers,
      signal,
      sessionInfo.winnerId,
      onStreamEvent,
      onPromptDispatched,
      ticketId,
      resolveAiResponseTimeoutForTicket(ticketId),
      restartOptions,
      resolveStructuredRetryCountForTicket(ticketId),
    )
  }
  if (!result) throw new Error('Interview session did not return a batch response')
  if (!sessionInfo) throw new Error('Interview session was not established')
  throwIfAborted(signal, ticketId)

  const expectedFingerprint = skipReceipt?.persistedSnapshotFingerprint

  const restartedSession = result.sessionId && result.sessionId !== sessionInfo.sessionId
    ? result.sessionId
    : null
  const persistResultSnapshot = (nextSnapshot: InterviewSessionSnapshot) => {
    if (!expectedFingerprint || !claimToken
      || !persistInterviewSessionIfCurrent(ticketId, expectedFingerprint, nextSnapshot, claimToken)) {
      throw new Error('Interview batch changed or its claim expired while the model was processing')
    }
    clearInterruptedInterviewBatch(ticketId)
    clearInterviewRecoveryArtifacts(ticketId)

    if (restartedSession) {
      interviewQASessions.set(ticketId, { sessionId: restartedSession, winnerId: sessionInfo.winnerId })
      upsertLatestPhaseArtifact(
        ticketId,
        INTERVIEW_QA_SESSION_ARTIFACT,
        'WAITING_INTERVIEW_ANSWERS',
        JSON.stringify({ sessionId: restartedSession, winnerId: sessionInfo.winnerId }),
      )
      emitPhaseLog(
        ticketId,
        externalId,
        'WAITING_INTERVIEW_ANSWERS',
        'info',
        `PROM4 session restarted after structured-output failure (old=${sessionInfo.sessionId}, new=${restartedSession}).`,
      )
    }
  }

  if (result.isComplete) {
    if (!paths) {
      throw new TicketWorkspaceNotInitializedError(`Ticket workspace not initialized: missing ticket paths for ${externalId}`)
    }

    const completedSnapshot = markInterviewSessionComplete(answeredSnapshot, result.finalYaml)
    persistResultSnapshot(completedSnapshot)
    try {
      writeCanonicalInterview(externalId, paths.ticketDir, completedSnapshot)
    } catch (error) {
      if (expectedFingerprint && claimToken) {
        persistInterviewSessionIfCurrent(ticketId, snapshotFingerprint(completedSnapshot), answeredSnapshot, claimToken)
      }
      throw error
    }
    logInterviewBatchNormalization(ticketId, externalId, winnerId, result.sessionId ?? sessionInfo.sessionId, result)
    await completeInterviewQASession(ticketId)

    emitPhaseLog(
      ticketId,
      externalId,
      'WAITING_INTERVIEW_ANSWERS',
      'info',
      `PROM4 interview complete. Canonical interview.yaml regenerated from normalized session state.`,
    )

    return {
      ...result,
      batchNumber: currentBatch.batchNumber,
    }
  }

  const persistedNextBatch = buildPersistedBatch(result, 'prom4', answeredSnapshot)
  const updatedSnapshot = recordPreparedBatch(answeredSnapshot, persistedNextBatch)
  persistResultSnapshot(updatedSnapshot)
  logInterviewBatchNormalization(ticketId, externalId, winnerId, result.sessionId ?? sessionInfo.sessionId, result)

  emitPhaseLog(ticketId, externalId, 'WAITING_INTERVIEW_ANSWERS', 'info',
    `PROM4 batch ${persistedNextBatch.batchNumber}: ${persistedNextBatch.questions.length} questions. Progress: ${persistedNextBatch.progress.current}/${persistedNextBatch.progress.total}.`)

  return persistedNextBatch
}

/**
 * Fire-and-forget wrapper for handleInterviewQABatch.
 * Records answers synchronously (via handleInterviewQABatch's intermediate persist),
 * then processes the AI call in the background. On error, reverts to the original
 * snapshot so the user can retry.
 *
 * Returns a Promise that resolves with the BatchResponse (for .then()/.catch() chaining
 * in the route handler). Callers should NOT await this — call it fire-and-forget.
 */
export function processInterviewBatchAsync(
  ticketId: string,
  batchAnswers: Record<string, string>,
  originalSnapshot: InterviewSessionSnapshot,
  selectedOptions: Record<string, string[]> = {},
  skipReasons: Record<string, string> = {},
  /**
   * The claim this batch was dispatched under. PROM4 result and rollback writes
   * are rejected when it is missing, and the final release is skipped too.
  */
  claimToken?: string,
  /** Keep the durable claim while a timeout's remote stop is unverified. */
  mayReleaseClaim: () => boolean = () => true,
  onPersisted?: (receipt: InterviewBatchSkipReceipt) => void,
): Promise<BatchResponse> {
  // This call's own receipt, so the revert below can only ever undo the skips
  // this call wrote.
  const skipReceipt: InterviewBatchSkipReceipt = {}
  return handleInterviewQABatch(ticketId, batchAnswers, selectedOptions, skipReasons, skipReceipt, claimToken, onPersisted)
    .catch((err) => {
      // Revert to original snapshot so the user can retry the submission —
      // but only while the session is still the one this call left behind.
      //
      // A task that outlived its own claim has no business rewriting a session
      // somebody else has moved on: skip-all completing the interview, or a
      // later batch being answered, would both be undone by a revert to a
      // snapshot from before either. The claim makes that rare; this makes it
      // impossible, because a revert is unrecoverable and a skipped revert is
      // not.
      try {
        const restored = claimToken
          ? restoreInterviewBatchAfterFailure(ticketId, originalSnapshot, skipReceipt, claimToken)
          : false
        if (!restored) {
          console.warn(`[runner] Not reverting the interview session for ${logSafe(ticketId)}: it has moved on since this batch wrote it.`)
        }
      } catch (revertErr) {
        console.error(`[runner] Failed to revert interview snapshot for ${logSafe(ticketId)}:`, logSafeError(revertErr))
      }
      throw err
    })
    .finally(() => {
      // With the token, so a task that outlived its own claim cannot delete the
      // one a later submission is holding.
      if (mayReleaseClaim() && claimToken) releaseInterviewBatch(ticketId, claimToken)
    })
}

export function buildMockInterviewQuestions() {
  return [
    {
      id: 'goal',
      phase: 'foundation',
      question: 'What is the primary outcome this ticket should deliver?',
      priority: 'critical',
      rationale: 'Clarifies the core success criteria.',
    },
    {
      id: 'constraints',
      phase: 'structure',
      question: 'What implementation constraints or boundaries should the agent respect?',
      priority: 'high',
      rationale: 'Prevents invalid implementation choices.',
    },
    {
      id: 'verification',
      phase: 'assembly',
      question: 'How should success be verified once implementation is complete?',
      priority: 'high',
      rationale: 'Defines acceptance and testing expectations.',
    },
  ]
}

export function buildMockInterviewFollowUpQuestions() {
  return [
    {
      id: 'tradeoffs',
      phase: 'assembly',
      question: 'If scope or complexity has to move, which tradeoffs are acceptable and which are not?',
      priority: 'medium',
      rationale: 'Captures prioritization boundaries before implementation starts.',
    },
  ]
}

export function buildMockInterviewFinalQuestion() {
  return {
    id: 'final_notes',
    phase: 'assembly',
    question: 'What is the most important implementation note or edge case the agent should not miss?',
    priority: 'high',
    rationale: 'Captures the last high-signal guidance before implementation begins.',
  }
}

export function buildPersistedMockInterviewBatch(
  snapshot: InterviewSessionSnapshot,
): BatchResponse | null {
  const answeredBatchCount = snapshot.batchHistory.length

  if (answeredBatchCount === 1) {
    return {
      questions: buildMockInterviewFollowUpQuestions().map(({ id, question, phase, priority, rationale }) => ({
        id,
        question,
        phase,
        priority,
        rationale,
      })),
      progress: { current: 2, total: 3 },
      isComplete: false,
      isFinalFreeForm: false,
      aiCommentary: 'One follow-up question to pin down acceptable tradeoffs.',
      batchNumber: 2,
    }
  }

  if (answeredBatchCount === 2) {
    const finalQuestion = buildMockInterviewFinalQuestion()
    return {
      questions: [{
        id: finalQuestion.id,
        question: finalQuestion.question,
        phase: finalQuestion.phase,
        priority: finalQuestion.priority,
        rationale: finalQuestion.rationale,
      }],
      progress: { current: 3, total: 3 },
      isComplete: false,
      isFinalFreeForm: true,
      aiCommentary: 'One final question before the interview artifact is finalized.',
      batchNumber: 3,
    }
  }

  return null
}

export function buildMockInterviewCompiledContent() {
  return jsYaml.dump({
    questions: buildMockInterviewQuestions().map(({ id, phase, question, priority, rationale }) => ({
      id,
      phase,
      question,
      priority,
      rationale,
    })),
  }, { lineWidth: 120, noRefs: true }) as string
}

export function buildMockInterviewDraftContent(variantIndex: number) {
  const questions = buildMockInterviewQuestions().map((question) => ({ ...question }))
  if (variantIndex > 0) {
    questions.push({
      id: `tradeoffs-${variantIndex + 1}`,
      phase: 'assembly',
      question: 'Which tradeoffs are acceptable if scope, timing, or implementation complexity conflict?',
      priority: 'medium',
      rationale: 'Surfaces prioritization decisions before implementation starts.',
    })
  }

  return jsYaml.dump({
    questions: questions.map(({ id, phase, question, priority, rationale }) => ({
      id,
      phase,
      question,
      priority,
      rationale,
    })),
  }, { lineWidth: 120, noRefs: true }) as string
}

export function buildMockInterviewDrafts(members: Array<{ modelId: string; name: string }>): DraftResult[] {
  return members.map((member, index) => ({
    memberId: member.modelId,
    content: index === 0 ? buildMockInterviewCompiledContent() : buildMockInterviewDraftContent(index),
    outcome: 'completed',
    duration: 1,
    questionCount: index === 0 ? buildMockInterviewQuestions().length : buildMockInterviewQuestions().length + 1,
  }))
}

export function buildMockInterviewVoteResult(
  members: Array<{ modelId: string; name: string }>,
  drafts: DraftResult[],
): {
  votes: Vote[]
  voterOutcomes: Record<string, MemberOutcome>
  presentationOrders: Record<string, VotePresentationOrder>
  winnerId: string
  totalScore: number
} {
  const winnerId = drafts[0]?.memberId ?? members[0]?.modelId ?? 'mock-model-1'
  const winnerScorecards = [
    [19, 19, 18, 18, 19],
    [18, 19, 19, 18, 18],
  ]
  const challengerScorecards = [
    [16, 15, 15, 16, 15],
    [15, 16, 15, 15, 16],
  ]

  const votes: Vote[] = []
  const voterOutcomes = members.reduce<Record<string, MemberOutcome>>((acc, member) => {
    acc[member.modelId] = 'completed'
    return acc
  }, {})
  const presentationOrders: Record<string, VotePresentationOrder> = {}

  members.forEach((member, memberIndex) => {
    const orderedDrafts = memberIndex % 2 === 0 ? drafts : [...drafts].reverse()
    presentationOrders[member.modelId] = {
      seed: `mock-seed-interview-${memberIndex + 1}`,
      order: orderedDrafts.map((draft) => draft.memberId),
    }

    orderedDrafts.forEach((draft) => {
      const scoreTemplate = draft.memberId === winnerId
        ? winnerScorecards[memberIndex % winnerScorecards.length]!
        : challengerScorecards[memberIndex % challengerScorecards.length]!
      const scores = VOTING_RUBRIC_INTERVIEW.map((criterion, scoreIndex) => ({
        category: criterion.category,
        score: scoreTemplate[scoreIndex] ?? 15,
        justification: draft.memberId === winnerId
          ? `Mock voter ${memberIndex + 1} preferred this draft on ${criterion.category.toLowerCase()}.`
          : `Mock voter ${memberIndex + 1} found this draft weaker on ${criterion.category.toLowerCase()}.`,
      }))
      const totalScore = scores.reduce((sum, score) => sum + score.score, 0)
      votes.push({
        voterId: member.modelId,
        draftId: draft.memberId,
        scores,
        totalScore,
      })
    })
  })

  const totalScore = votes
    .filter((vote) => vote.draftId === winnerId)
    .reduce((sum, vote) => sum + vote.totalScore, 0)

  return { votes, voterOutcomes, presentationOrders, winnerId, totalScore }
}

export function readMockInterviewWinnerId(ticketId: string, fallbackWinnerId: string): string {
  const voteArtifact = getLatestPhaseArtifact(ticketId, 'interview_votes')
  if (!voteArtifact) return fallbackWinnerId

  try {
    const parsed = JSON.parse(voteArtifact.content) as { winnerId?: unknown }
    return typeof parsed.winnerId === 'string' ? parsed.winnerId : fallbackWinnerId
  } catch {
    return fallbackWinnerId
  }
}

export async function handleMockCouncilDeliberate(
  ticketId: string,
  context: TicketContext,
  sendEvent: (event: TicketEvent) => void,
) {
  const { members } = resolveCouncilMembers(context)
  const drafts = buildMockInterviewDrafts(members)
  const memberOutcomes = drafts.reduce<Record<string, MemberOutcome>>((acc, draft) => {
    acc[draft.memberId] = draft.outcome
    return acc
  }, {})
  upsertCouncilDraftArtifact(ticketId, 'COUNCIL_DELIBERATING', 'interview_drafts', drafts, memberOutcomes, true)
  emitPhaseLog(ticketId, context.externalId, 'COUNCIL_DELIBERATING', 'info', 'Mock interview drafting complete.')
  sendEvent({ type: 'QUESTIONS_READY', result: { winnerId: members[0]?.modelId } })
}

export async function handleMockInterviewVote(
  ticketId: string,
  context: TicketContext,
  sendEvent: (event: TicketEvent) => void,
) {
  const { members } = resolveCouncilMembers(context)
  const drafts = buildMockInterviewDrafts(members)
  const voteResult = buildMockInterviewVoteResult(members, drafts)
  upsertCouncilVoteArtifact(
    ticketId,
    'COUNCIL_VOTING_INTERVIEW',
    'interview_votes',
    drafts,
    voteResult.votes,
    voteResult.voterOutcomes,
    undefined,
    voteResult.presentationOrders,
    voteResult.winnerId,
    voteResult.totalScore,
    true,
  )
  emitPhaseLog(ticketId, context.externalId, 'COUNCIL_VOTING_INTERVIEW', 'info', 'Mock interview winner selected.')
  sendEvent({ type: 'WINNER_SELECTED', winner: voteResult.winnerId })
}

export async function handleMockInterviewCompile(
  ticketId: string,
  context: TicketContext,
  sendEvent: (event: TicketEvent) => void,
) {
  const paths = getTicketPaths(ticketId)
  if (!paths) throw new TicketWorkspaceNotInitializedError(`Ticket workspace not initialized: missing ticket paths for ${context.externalId}`)
  const { members } = resolveCouncilMembers(context)
  const winnerId = readMockInterviewWinnerId(ticketId, members[0]?.modelId ?? 'mock-model-1')
  const refinedContent = buildMockInterviewCompiledContent()
  const winnerDraftContent = buildMockInterviewDraftContent(0)
  const compiledArtifact = buildCompiledInterviewArtifact(
    winnerId,
    refinedContent,
    winnerDraftContent,
    buildMockInterviewQuestions().length,
  )
  const uiDiffArtifact = buildInterviewUiRefinementDiffArtifact({
    winnerId,
    winnerDraftContent,
    refinedContent: compiledArtifact.refinedContent,
  })
  insertPhaseArtifact(ticketId, {
    phase: 'COMPILING_INTERVIEW',
    artifactType: 'interview_compiled',
    content: JSON.stringify({
      refinedContent: compiledArtifact.refinedContent,
    }),
  })
  persistUiArtifactCompanionArtifact(ticketId, 'COMPILING_INTERVIEW', 'interview_compiled', {
    winnerId: compiledArtifact.winnerId,
    questions: compiledArtifact.questions,
    questionCount: compiledArtifact.questionCount,
  })
  insertPhaseArtifact(ticketId, {
    phase: 'COMPILING_INTERVIEW',
    artifactType: 'interview_winner',
    content: JSON.stringify({ winnerId }),
  })
  persistUiRefinementDiffArtifact(ticketId, 'COMPILING_INTERVIEW', paths.ticketDir, uiDiffArtifact)
  emitPhaseLog(ticketId, context.externalId, 'COMPILING_INTERVIEW', 'info', 'Mock interview compiled.')
  sendEvent({ type: 'READY' })
}

export async function handleMockInterviewQAStart(
  ticketId: string,
  context: TicketContext,
) {
  const { members } = resolveCouncilMembers(context)
  const winnerId = readMockInterviewWinnerId(ticketId, members[0]?.modelId ?? 'mock-model-1')
  const interviewSettings = resolveInterviewDraftSettings(context)
  const batch: BatchResponse = {
    questions: buildMockInterviewQuestions().map(({ id, question, phase, priority, rationale }) => ({
      id,
      question,
      phase,
      priority,
      rationale,
    })),
    progress: { current: 1, total: 2 },
    isComplete: false,
    isFinalFreeForm: false,
    aiCommentary: 'Mock interview batch ready.',
    batchNumber: 1,
  }

  const snapshot = createInterviewSessionSnapshot({
    winnerId,
    compiledQuestions: buildMockInterviewQuestions().map(({ id, phase, question }) => ({ id, phase, question })),
    maxInitialQuestions: interviewSettings.maxInitialQuestions,
    followUpBudgetPercent: interviewSettings.coverageFollowUpBudgetPercent,
  })
  const persistedBatch = buildPersistedBatch(batch, 'prom4', snapshot)
  const updatedSnapshot = recordPreparedBatch(snapshot, persistedBatch)

  interviewQASessions.set(ticketId, { sessionId: 'mock-session', winnerId })
  insertPhaseArtifact(ticketId, {
    phase: 'WAITING_INTERVIEW_ANSWERS',
    artifactType: INTERVIEW_QA_SESSION_ARTIFACT,
    content: JSON.stringify({ sessionId: 'mock-session', winnerId }),
  })
  persistInterviewSession(ticketId, updatedSnapshot)
  emitPhaseLog(ticketId, context.externalId, 'WAITING_INTERVIEW_ANSWERS', 'info', 'Mock interview questions ready for input.')
  broadcaster.broadcast(ticketId, 'needs_input', {
    ticketId,
    type: 'interview_batch',
    batch: persistedBatch,
  })
}
