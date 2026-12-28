import { getExternalTargetFiles } from '../lib/beadTargets'
import { isBeadTargetFile } from '../../shared/beadTargets'
import { TicketWorkspaceNotInitializedError } from '../lib/workflowErrors'
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { lstatSync } from 'node:fs'
import { readFileNoFollowSync } from '../io/readFile'
import { removeFile } from '../io/removal'
import { ContainedPathError } from '../lib/containedPath'
import { containsControlCharacters, logSafe } from '../lib/logSafe'
import { db as appDb } from '../db/index'
import { PROFILE_DEFAULTS } from '../db/defaults'
import { getProjectContextById, getProjectById, listProjects } from './projects'
import { attachedProjects, opencodeSessions, phaseArtifacts, profiles, projects, ticketErrorOccurrences, ticketPhaseAttempts, ticketStatusHistory, tickets } from '../db/schema'
import {
  getTicketAiLogPath,
  getTicketDir,
  getTicketDebugLogPath,
  getTicketExecutionLogPath,
  getTicketExecutionSetupDir,
  getTicketExecutionSetupProfilePath,
  getTicketWorktreePath,
} from './paths'
import { readBeadsFileWithDiagnostics } from '../phases/beads/beadsFile'
import { getAvailableWorkflowActions, isTerminalWorkflowStatus } from '@shared/workflowMeta'
import { getTicketBeadsPath, resolveTicketBaseBranch } from '../ticket/metadata'
import { resolveProjectTicketContainedPath, writeProjectTicketFile } from '../ticket/containedPath'
import type { ArtifactSnapshot } from '../sse/eventTypes'
import { EXECUTION_BAND_STATUSES } from '../workflow/executionBand'
import { normalizeBlockedErrorDiagnostics, type BlockedErrorDiagnostics } from '@shared/errorDiagnostics'
import { isContinuableBlockedError } from '../opencode/sessionContinuation'
import { computeEtaRange, type EtaRange } from '../workflow/eta/computeEta'
import type { BeadNoteEntry } from '../phases/beads/types'
import { bucketForBeadCount, getThroughputSamples, getTicketBeadSamples } from './executionTelemetry'
import {
  ManualQaImprovementOriginSchema,
  type ManualQaImprovementOrigin,
} from '../phases/manualQa/types'
import type { QaOrigin } from '../phases/beads/types'
import { isGitHookPolicy } from '../git/hookPolicy'
import { resolveUnattendedSetting } from '@shared/unattended'
import { resolveFastTrackInterviewSetting, resolveFastTrackSetting } from '@shared/fastTrack'
import type { GitHookPolicy } from '../structuredOutput/types'
import { clampAiQuestionWindowMs } from '@shared/aiQuestions'
import { questionWaitOverlap } from './questionWaits'
import { getPendingQuestionSummary } from '../workflow/questionWindows'
import { getErrorMessage } from '@shared/typeGuards'
import { supportsRetryNote } from '@shared/aiRetry'
import { hasSuccessfulExecutionCheckpointForFinalization } from '../phases/execution/checkpoint'
import {
  buildPrdFullAnswersInputHash,
  isCandidateFileAuditCheckpoint,
  isCoverageRevisionCheckpoint,
  isPrdFullAnswersCheckpoint,
} from '../lib/workflowContinuation'

type LocalTicketRow = typeof tickets.$inferSelect
type LocalProjectRow = typeof projects.$inferSelect

export const DISPLAY_ONLY_MOCK_BRANCH_NAME = '__looptroop_display_only_mock__'

export function isDisplayOnlyMockTicket(ticket: Pick<LocalTicketRow, 'branchName'>): boolean {
  return ticket.branchName === DISPLAY_ONLY_MOCK_BRANCH_NAME
}

function getDisplayOnlyMockTicketActions(status: string): string[] {
  return getAvailableWorkflowActions(status).includes('cancel') ? ['cancel'] : []
}

const TrimmedNonEmptyStringSchema = z.string().trim().min(1)
const LockedCouncilMembersSchema = z.array(TrimmedNonEmptyStringSchema)
const LockedCouncilMemberVariantsSchema = z.record(z.string(), TrimmedNonEmptyStringSchema).superRefine((value, ctx) => {
  for (const key of Object.keys(value)) {
    if (key.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Council member variant keys must be non-empty strings.',
      })
      return
    }
  }
})
const RuntimeQaOriginSchema: z.ZodType<QaOrigin> = z.object({
  schemaVersion: z.literal(1),
  actionId: TrimmedNonEmptyStringSchema,
  sourceTicketId: TrimmedNonEmptyStringSchema,
  sourceTicketExternalId: TrimmedNonEmptyStringSchema,
  version: z.number().int().positive(),
  modelId: TrimmedNonEmptyStringSchema.nullable(),
  modelSupportsImages: z.boolean().nullable(),
  createdFromManualQaAt: z.string().datetime(),
  sourceItems: z.array(z.object({
    itemId: TrimmedNonEmptyStringSchema,
    lineageId: TrimmedNonEmptyStringSchema,
    behavior: TrimmedNonEmptyStringSchema,
    observation: TrimmedNonEmptyStringSchema,
    expectedResult: TrimmedNonEmptyStringSchema,
    evidence: z.array(z.object({
      id: TrimmedNonEmptyStringSchema,
      originalName: TrimmedNonEmptyStringSchema,
      mediaType: TrimmedNonEmptyStringSchema,
      size: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      relativePath: TrimmedNonEmptyStringSchema,
    }).strict()),
    links: z.array(z.object({
      id: TrimmedNonEmptyStringSchema,
      url: z.string().url().refine((value) => {
        const protocol = new URL(value).protocol
        return protocol === 'http:' || protocol === 'https:'
      }, 'Manual QA evidence links must use HTTP or HTTPS.'),
      label: z.string().optional(),
    }).strict()),
  }).strict()).min(1),
  imageDelivery: z.enum(['attached', 'references_only']).optional(),
}).strict()

function truncateLoggedValue(value: string, maxLength = 200): string {
  const trimmed = value.trim()
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 3)}...` : trimmed
}

function warnInvalidDbJson(fieldName: string, raw: string, detail: string): void {
  console.warn(`[tickets] Invalid ${logSafe(fieldName)} JSON in database: ${logSafe(truncateLoggedValue(raw))} (${logSafe(detail)})`)
}

export type TicketErrorResolutionStatus = 'RETRIED' | 'CONTINUED' | 'CANCELED'

/** An individual error occurrence recorded while a ticket was in BLOCKED_ERROR. */
export interface TicketErrorOccurrence {
  id: number
  ticketId: number
  occurrenceNumber: number
  blockedFromStatus: string
  errorMessage: string | null
  errorCodes: string[]
  diagnostics?: BlockedErrorDiagnostics | null
  occurredAt: string
  resolvedAt: string | null
  resolutionStatus: TicketErrorResolutionStatus | null
  resumedToStatus: string | null
}

export interface TicketImplementationTiming {
  /**
   * Total time the ticket spent on originally planned beads; pauses, Manual QA
   * fix beads and time spent waiting on an answer to an AI question are excluded.
   */
  activeDurationMs: number
  /** First time the ticket entered bead execution. */
  startedAt: string | null
  /** Completion time for the final originally planned bead; Manual QA fix beads do not change it. */
  lastPlannedBeadFinishedAt: string | null
  /** Active coding time attributable to Manual QA fix beads. This is separate from activeDurationMs. */
  manualQaFixDurationMs: number
  /** First time a Manual QA fix bead started. */
  manualQaFixStartedAt: string | null
  /** Total time spent preparing the execution workspace. */
  workspacePreparationDurationMs: number
  /** First time workspace preparation began. */
  workspacePreparationStartedAt: string | null
  /** Total time spent in the automated final-test phase. */
  finalTestingDurationMs: number
  /** First time automated final testing began. */
  finalTestingStartedAt: string | null
  /**
   * Time inside the timed phases spent waiting on a person to answer a question.
   *
   * Already removed from the durations above, and reported on its own so a long
   * ticket can say which part of it was the machine and which part was us.
   */
  questionWaitingMs: number
}

/** Full public projection of a ticket row, enriched with runtime data, error history, and available actions. */
export interface PublicTicket extends Omit<LocalTicketRow, 'id' | 'lockedCouncilMembers' | 'lockedCouncilMemberVariants' | 'lockedManualQaSource' | 'lockedGitHookPolicy' | 'lockedGitHookPolicySource'> {
  id: string
  projectId: number
  isDisplayOnlyMock: boolean
  lockedCouncilMembers: string[]
  lockedCouncilMemberVariants: Record<string, string> | null
  lockedManualQaSource: 'ticket' | 'project' | 'profile' | null
  effectiveManualQaEnabled: boolean
  effectiveManualQaSource: 'ticket' | 'project' | 'profile'
  effectiveAiQuestionsEnabled: boolean
  effectiveAiQuestionsSource: 'ticket' | 'project' | 'profile'
  /** Milliseconds the question waits before it refuses itself. */
  effectiveAiQuestionWindow: number
  effectiveAiQuestionWindowSource: 'ticket' | 'project' | 'profile'
  effectiveUnattendedEnabled: boolean
  effectiveUnattendedSource: 'ticket' | 'project' | 'profile'
  effectiveFastTrackEnabled: boolean
  effectiveFastTrackSource: 'ticket' | 'project' | 'profile'
  effectiveFastTrackInterviewEnabled: boolean
  effectiveFastTrackInterviewSource: 'ticket' | 'project' | 'profile'
  lockedGitHookPolicy: GitHookPolicy | null
  lockedGitHookPolicySource: 'project' | 'profile' | null
  effectiveGitHookPolicy: GitHookPolicy
  effectiveGitHookPolicySource: 'project' | 'profile'
  visitedStatuses: string[]
  manualQa: {
    activeVersion: number | null
    completedRoundCount: number
    latestOutcome: 'passed' | 'waived_through' | 'skipped' | 'failed' | 'created_fixes' | null
    artifactAvailability: {
      checklist: boolean
      results: boolean
      coverage: boolean
      summary: boolean
    }
  }
  manualQaOrigin: ManualQaImprovementOrigin | null
  availableActions: string[]
  previousStatus: string | null
  reviewCutoffStatus: string | null
  errorOccurrences: TicketErrorOccurrence[]
  activeErrorOccurrenceId: number | null
  hasPastErrors: boolean
  errorSeenSignature: string | null
  needsInputSeenSignature: string | null
  /**
   * A model waiting on an answer, or null when none is.
   *
   * Both counts are named because they answer different questions and disagree:
   * a council of three asking two things each is 3 requests and 6 questions.
   * One `deadlineAt` rather than an earliest-of, because the countdown belongs
   * to the step and every request in it shares one.
   */
  pendingQuestions: {
    requestCount: number
    questionCount: number
    deadlineAt: string | null
    stoppedAt: string | null
    /**
     * Which requests are open, sorted.
     *
     * The board keys its "new wait" signal on this rather than on the count,
     * because one question being answered and replaced by another leaves the
     * count untouched — and a ticket's `updatedAt` does not move when a question
     * arrives either, since its status never changes.
     */
    requestIds: string[]
  } | null
  implementationTiming: TicketImplementationTiming
  completionDisposition: 'merged' | 'closed_unmerged' | null
  cleanup: {
    status: 'clean' | 'warning' | null
    errorCount: number
    latestReportArtifactId: number | null
    errors: string[]
  }
  runtime: {
    baseBranch: string
    currentBead: number
    completedBeads: number
    totalBeads: number
    percentComplete: number
    iterationCount: number
    maxIterations: number | null
    maxIterationsPerBead: number | null
    perIterationTimeoutMs: number | null
    executionSetupTimeoutMs: number | null
    activeBeadId: string | null
    activeBeadIteration: number | null
    lastFailedBeadId: string | null
    artifactRoot: string
    beadsDiagnostics: {
      malformedLines: number[]
      unrepresentableLines: number[]
      readError?: string
    } | null
    beads: Array<{
      id: string
      title: string
      status: string
      iteration: number
      targetFiles: string[]
      externalTargetFiles: string[]
      failedIterationNotes: BeadNoteEntry[]
      userRetryNotes: BeadNoteEntry[]
      finalizationFailureNotes: BeadNoteEntry[]
      startedAt?: string | null
      updatedAt?: string | null
      completedAt?: string | null
      qaOrigin?: QaOrigin | null
    }>
    candidateCommitSha: string | null
    preSquashHead: string | null
    finalTestStatus: 'passed' | 'failed' | 'pending'
    prNumber: number | null
    prUrl: string | null
    prState: 'draft' | 'open' | 'merged' | 'closed' | null
    prHeadSha: string | null
    eta: EtaRange | null
  }
}

export type PublicPhaseArtifactRow = ArtifactSnapshot

/** Resolved storage and database references for processing a ticket in API routes. */
export interface TicketContext {
  ticketRef: string
  externalId: string
  projectId: number
  projectRoot: string
  localProject: LocalProjectRow
  localTicket: LocalTicketRow
  localTicketId: number
  projectDb: NonNullable<ReturnType<typeof getProjectContextById>>['projectDb']
}

export function buildTicketRef(projectId: number, externalId: string): string {
  return `${projectId}:${externalId}`
}

export function parseTicketRef(ticketRef: string): { projectId: number; externalId: string } | null {
  const separator = ticketRef.indexOf(':')
  if (separator <= 0) return null
  // `Number()` accepts whitespace, signs, decimals, hex and exponent forms.
  // Require digits and then canonicalize, so `01:TICKET` remains a supported
  // alias while a newline or other control character cannot ride along.
  const projectIdText = ticketRef.slice(0, separator)
  if (!/^\d+$/.test(projectIdText)) return null
  const projectId = Number(projectIdText)
  if (!Number.isSafeInteger(projectId) || projectId <= 0) return null
  const externalId = ticketRef.slice(separator + 1)
  if (!externalId || containsControlCharacters(externalId)) return null
  return { projectId, externalId }
}

export function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      : []
  } catch {
    return []
  }
}

export function normalizeModelId(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed.length > 0 ? trimmed : null
}

export function normalizeModelList(values: Array<string | null | undefined>): string[] {
  const unique = new Set<string>()
  const normalized: string[] = []

  for (const value of values) {
    const modelId = normalizeModelId(value)
    if (!modelId || unique.has(modelId)) continue
    unique.add(modelId)
    normalized.push(modelId)
  }

  return normalized
}

export function parseLockedCouncilMembers(raw: string | null | undefined): string[] {
  if (!raw) return []

  try {
    const parsed = JSON.parse(raw) as unknown
    const result = LockedCouncilMembersSchema.safeParse(parsed)
    if (!result.success) {
      warnInvalidDbJson('lockedCouncilMembers', raw, result.error.message)
      return []
    }
    return normalizeModelList(result.data)
  } catch (error) {
    warnInvalidDbJson('lockedCouncilMembers', raw, getErrorMessage(error))
    return []
  }
}

export function parseLockedCouncilMemberVariants(raw: string | null | undefined): Record<string, string> | null {
  if (!raw) return null

  try {
    const parsed = JSON.parse(raw) as unknown
    const result = LockedCouncilMemberVariantsSchema.safeParse(parsed)
    if (!result.success) {
      warnInvalidDbJson('lockedCouncilMemberVariants', raw, result.error.message)
      return null
    }

    return Object.fromEntries(
      Object.entries(result.data).map(([key, value]) => [key.trim(), value]),
    )
  } catch (error) {
    warnInvalidDbJson('lockedCouncilMemberVariants', raw, getErrorMessage(error))
    return null
  }
}

export function isValidResolutionStatus(v: unknown): v is TicketErrorResolutionStatus {
  return v === 'RETRIED' || v === 'CONTINUED' || v === 'CANCELED'
}

function parseJsonObject<T>(raw: string | null | undefined): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function parseManualQaArtifactValue<T>(raw: string | null | undefined): T | null {
  const parsed = parseJsonObject<Record<string, unknown>>(raw)
  if (!parsed) return null
  const nested = parsed.value
  return nested && typeof nested === 'object' && !Array.isArray(nested)
    ? nested as T
    : parsed as T
}

function parseTicketErrorCodes(raw: string | null | undefined): string[] {
  if (!raw) return []
  const parsed = parseJsonObject<unknown>(raw)
  return Array.isArray(parsed)
    ? parsed.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    : []
}

function parseTicketErrorDiagnostics(raw: string | null | undefined): BlockedErrorDiagnostics | null {
  if (!raw) return null
  const parsed = parseJsonObject<unknown>(raw)
  return normalizeBlockedErrorDiagnostics(parsed)
}

function readTicketErrorOccurrences(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>> | null | undefined,
  localTicketId: number,
): TicketErrorOccurrence[] {
  if (!projectContext) return []

  const rows = projectContext.projectDb.select({
    id: ticketErrorOccurrences.id,
    ticketId: ticketErrorOccurrences.ticketId,
    occurrenceNumber: ticketErrorOccurrences.occurrenceNumber,
    blockedFromStatus: ticketErrorOccurrences.blockedFromStatus,
    errorMessage: ticketErrorOccurrences.errorMessage,
    errorCodes: ticketErrorOccurrences.errorCodes,
    diagnosticDetails: ticketErrorOccurrences.diagnosticDetails,
    occurredAt: ticketErrorOccurrences.occurredAt,
    resolvedAt: ticketErrorOccurrences.resolvedAt,
    resolutionStatus: ticketErrorOccurrences.resolutionStatus,
    resumedToStatus: ticketErrorOccurrences.resumedToStatus,
  })
    .from(ticketErrorOccurrences)
    .where(eq(ticketErrorOccurrences.ticketId, localTicketId))
    .orderBy(asc(ticketErrorOccurrences.occurrenceNumber))
    .all()

  return rows.map((row) => ({
    id: row.id,
    ticketId: row.ticketId,
    occurrenceNumber: row.occurrenceNumber,
    blockedFromStatus: row.blockedFromStatus,
    errorMessage: row.errorMessage,
    errorCodes: parseTicketErrorCodes(row.errorCodes),
    diagnostics: parseTicketErrorDiagnostics(row.diagnosticDetails),
    occurredAt: row.occurredAt,
    resolvedAt: row.resolvedAt,
    resolutionStatus: isValidResolutionStatus(row.resolutionStatus) ? row.resolutionStatus : null,
    resumedToStatus: row.resumedToStatus,
  }))
}

function readActiveErrorOccurrenceId(errorOccurrences: TicketErrorOccurrence[]): number | null {
  for (let index = errorOccurrences.length - 1; index >= 0; index -= 1) {
    const occurrence = errorOccurrences[index]
    if (!occurrence) continue
    if (!occurrence.resolvedAt) return occurrence.id
  }
  return null
}

export interface TicketContinuationCandidate {
  ticketId: string
  projectId: number
  localTicketId: number
  previousStatus: string
  sessionId: string
}

function readContinuationArtifact(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>>,
  ticketId: number,
  artifactType: string,
  phase?: string,
  phaseAttempt?: number,
): { found: boolean; value: Record<string, unknown> | null } {
  const conditions = [eq(phaseArtifacts.ticketId, ticketId), eq(phaseArtifacts.artifactType, artifactType)]
  if (phase) conditions.push(eq(phaseArtifacts.phase, phase))
  if (phaseAttempt !== undefined) conditions.push(eq(phaseArtifacts.phaseAttempt, phaseAttempt))
  const artifact = projectContext.projectDb.select({ content: phaseArtifacts.content })
    .from(phaseArtifacts)
    .where(and(...conditions))
    .orderBy(desc(phaseArtifacts.id))
    .get()
  if (!artifact) return { found: false, value: null }
  try {
    const parsed: unknown = JSON.parse(artifact.content)
    return {
      found: true,
      value: parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null,
    }
  } catch {
    return { found: true, value: null }
  }
}

function activePhaseAttemptNumber(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>>,
  ticketId: number,
  phase: string,
): number {
  return projectContext.projectDb.select({ attemptNumber: ticketPhaseAttempts.attemptNumber })
    .from(ticketPhaseAttempts)
    .where(and(
      eq(ticketPhaseAttempts.ticketId, ticketId),
      eq(ticketPhaseAttempts.phase, phase),
      eq(ticketPhaseAttempts.state, 'active'),
    ))
    .get()?.attemptNumber ?? 1
}

function hasContinuationCheckpoint(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>>,
  ticket: LocalTicketRow,
  previousStatus: string,
  activeSession: { phaseAttempt: number; step: string | null; memberId: string | null },
): boolean {
  if (previousStatus === 'VERIFYING_PRD_COVERAGE' || previousStatus === 'VERIFYING_BEADS_COVERAGE') {
    const isPrd = previousStatus === 'VERIFYING_PRD_COVERAGE'
    const primaryWinner = readContinuationArtifact(projectContext, ticket.id, isPrd ? 'prd_winner' : 'beads_winner')
    const winner = primaryWinner.found
      ? primaryWinner.value
      : readContinuationArtifact(projectContext, ticket.id, isPrd ? 'prd_votes' : 'beads_votes').value
    const expectedMember = typeof winner?.winnerId === 'string' ? winner.winnerId.trim() : ''
    if (!expectedMember || activeSession.memberId !== expectedMember
      || (activeSession.step !== 'audit' && activeSession.step !== 'revision')) return false
    if (activeSession.step === 'audit') return true

    const checkpoint = readContinuationArtifact(
      projectContext,
      ticket.id,
      isPrd ? 'prd_coverage_input' : 'beads_coverage_input',
      previousStatus,
      activeSession.phaseAttempt,
    ).value
    return isCoverageRevisionCheckpoint(checkpoint)
  }

  if (previousStatus === 'DRAFTING_PRD' && activeSession.step === 'prd_draft') {
    const memberId = activeSession.memberId?.trim() ?? ''
    if (!memberId) return false
    const ticketRef = buildTicketRef(projectContext.attached.id, ticket.externalId)
    try {
      const interview = readTicketFile(ticketRef, 'interview.yaml')
      if (interview === null) return false
      const inputHash = buildPrdFullAnswersInputHash({
        title: ticket.title,
        description: ticket.description ?? '',
        relevantFiles: readTicketFile(ticketRef, 'relevant-files.yaml') ?? undefined,
        interview,
      })
      const checkpoint = readContinuationArtifact(
        projectContext,
        ticket.id,
        `prd_full_answers_checkpoint:${memberId}`,
        'DRAFTING_PRD',
        activeSession.phaseAttempt,
      ).value
      return isPrdFullAnswersCheckpoint(checkpoint, {
        inputHash,
        memberId,
        phaseAttempt: activeSession.phaseAttempt,
      })
    } catch {
      return false
    }
  }

  if (previousStatus !== 'CREATING_PULL_REQUEST') return true
  if (!ticket.lockedMainImplementer || activeSession.memberId !== ticket.lockedMainImplementer) return false
  if (activeSession.step !== 'pull_request_draft') return true

  const integrationAttempt = activePhaseAttemptNumber(projectContext, ticket.id, 'INTEGRATING_CHANGES')
  const integration = readContinuationArtifact(projectContext, ticket.id, 'integration_report', 'INTEGRATING_CHANGES', integrationAttempt).value
  const baseCommit = typeof integration?.mergeBase === 'string' ? integration.mergeBase.trim() : ''
  const candidateCommitSha = typeof integration?.candidateCommitSha === 'string' ? integration.candidateCommitSha.trim() : ''
  if (!baseCommit || !candidateCommitSha) return false

  const audit = readContinuationArtifact(
    projectContext,
    ticket.id,
    'candidate_file_audit',
    'CREATING_PULL_REQUEST',
    activeSession.phaseAttempt,
  ).value
  return isCandidateFileAuditCheckpoint(audit, { baseCommit, candidateCommitSha })
}

function resolveTicketContinuationCandidateFromRows(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>> | null | undefined,
  projectId: number,
  ticket: LocalTicketRow,
  previousStatus: string | null,
  errorOccurrences: TicketErrorOccurrence[],
  activeErrorOccurrenceId: number | null,
): TicketContinuationCandidate | null {
  if (!projectContext || ticket.status !== 'BLOCKED_ERROR' || !previousStatus || activeErrorOccurrenceId === null) {
    return null
  }

  const occurrence = errorOccurrences.find((candidate) => candidate.id === activeErrorOccurrenceId)
  if (!occurrence || occurrence.resolvedAt !== null) return null
  if (!isContinuableBlockedError({
    diagnostics: occurrence.diagnostics,
    errorCodes: occurrence.errorCodes,
  })) {
    return null
  }

  const sessionId = occurrence.diagnostics?.sessionId?.trim()
  if (!sessionId) return null

  const activeSession = projectContext.projectDb.select({
    phaseAttempt: opencodeSessions.phaseAttempt,
    step: opencodeSessions.step,
    memberId: opencodeSessions.memberId,
  })
    .from(opencodeSessions)
    .where(and(
      eq(opencodeSessions.ticketId, ticket.id),
      eq(opencodeSessions.sessionId, sessionId),
      eq(opencodeSessions.phase, previousStatus),
      eq(opencodeSessions.state, 'active'),
    ))
    .get()
  if (!activeSession) return null
  const phaseAttempt = activePhaseAttemptNumber(projectContext, ticket.id, previousStatus)
  if (activeSession.phaseAttempt !== phaseAttempt) return null
  if (!hasContinuationCheckpoint(projectContext, ticket, previousStatus, {
    ...activeSession, phaseAttempt,
  })) return null

  return {
    ticketId: buildTicketRef(projectId, ticket.externalId),
    projectId,
    localTicketId: ticket.id,
    previousStatus,
    sessionId,
  }
}

/**
 * Injects `'continue'` into a ticket’s available actions when a resumable
 * OpenCode session exists for the current BLOCKED_ERROR. Inserted right after
 * `'retry'` so the UI shows them together.
 */
function addContinueActionWhenAvailable(
  actions: string[],
  candidate: TicketContinuationCandidate | null,
): string[] {
  if (!candidate || actions.includes('continue')) return actions
  const retryIndex = actions.indexOf('retry')
  if (retryIndex === -1) return [...actions, 'continue']
  return [
    ...actions.slice(0, retryIndex + 1),
    'continue',
    ...actions.slice(retryIndex + 1),
  ]
}

function readErrorSeenSignature(projectContext: NonNullable<ReturnType<typeof getProjectContextById>>, localTicketId: number): string | null {
  const artifact = projectContext.projectDb.select().from(phaseArtifacts)
    .where(and(
      eq(phaseArtifacts.ticketId, localTicketId),
      eq(phaseArtifacts.phase, 'UI_STATE'),
      eq(phaseArtifacts.artifactType, 'ui_state:error_attention'),
    ))
    .orderBy(desc(phaseArtifacts.id))
    .get()

  if (!artifact) return null

  const parsed = parseJsonObject<{ data?: { seenSignature?: unknown } }>(artifact.content)
  return typeof parsed?.data?.seenSignature === 'string' ? parsed.data.seenSignature : null
}

function readNeedsInputSeenSignature(projectContext: NonNullable<ReturnType<typeof getProjectContextById>>, localTicketId: number): string | null {
  const artifact = projectContext.projectDb.select().from(phaseArtifacts)
    .where(and(
      eq(phaseArtifacts.ticketId, localTicketId),
      eq(phaseArtifacts.phase, 'UI_STATE'),
      eq(phaseArtifacts.artifactType, 'ui_state:needs_input_attention'),
    ))
    .orderBy(desc(phaseArtifacts.id))
    .get()

  if (!artifact) return null

  const parsed = parseJsonObject<{ data?: { seenSignature?: unknown } }>(artifact.content)
  return typeof parsed?.data?.seenSignature === 'string' ? parsed.data.seenSignature : null
}

function readStatusHistory(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>>,
  localTicketId: number,
) {
  return projectContext.projectDb.select({
    newStatus: ticketStatusHistory.newStatus,
    changedAt: ticketStatusHistory.changedAt,
  })
    .from(ticketStatusHistory)
    .where(eq(ticketStatusHistory.ticketId, localTicketId))
    .orderBy(asc(ticketStatusHistory.id))
    .all()
}

function readVisitedStatuses(ticket: LocalTicketRow, history: ReturnType<typeof readStatusHistory>): string[] {
  const visited = new Set<string>(['DRAFT'])
  for (const row of history) visited.add(row.newStatus)
  visited.add(ticket.status)
  return [...visited]
}

const IMPLEMENTATION_TIMING_STATUSES = {
  coding: 'CODING',
  workspacePreparation: 'PREPARING_EXECUTION_ENV',
  finalTesting: 'RUNNING_FINAL_TEST',
} as const

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : parsed
}

function readImplementationTiming(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>> | null | undefined,
  ticket: LocalTicketRow,
  rows: ReturnType<typeof readStatusHistory>,
  beads: Array<{
    startedAt?: string | null
    updatedAt?: string | null
    completedAt?: string | null
    qaOrigin?: QaOrigin | null
  }>,
): TicketImplementationTiming {
  const empty: TicketImplementationTiming = {
    activeDurationMs: 0,
    startedAt: null,
    lastPlannedBeadFinishedAt: null,
    manualQaFixDurationMs: 0,
    manualQaFixStartedAt: null,
    workspacePreparationDurationMs: 0,
    workspacePreparationStartedAt: null,
    finalTestingDurationMs: 0,
    finalTestingStartedAt: null,
    questionWaitingMs: 0,
  }
  if (!projectContext) return empty

  let activeDurationMs = 0
  let workspacePreparationDurationMs = 0
  let finalTestingDurationMs = 0
  let questionWaitingMs = 0
  let startedAt: string | null = null
  let workspacePreparationStartedAt: string | null = null
  let finalTestingStartedAt: string | null = null
  const codingIntervals: Array<{ startedAt: number; endedAt: number }> = []
  const now = Date.now()

  /**
   * The stretch of this window the ticket spent waiting on a person.
   *
   * A question does not change the ticket's status, so the status walk below
   * counts the whole wait as work. Every timing this function reports is meant
   * to say how long the *machine* took, so the wait comes back out of each of
   * them — and is reported separately, because "it took an hour, forty minutes
   * of which was waiting for you" is the honest version.
   */
  const waitWithin = questionWaitOverlap(projectContext.projectDb, ticket.id)

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!row) continue
    const startedMs = parseTimestamp(row.changedAt)
    if (startedMs === null) continue
    const endedMs = parseTimestamp(rows[index + 1]?.changedAt)
      ?? (ticket.status === row.newStatus ? now : startedMs)
    const durationMs = Math.max(0, endedMs - startedMs)

    if (row.newStatus === IMPLEMENTATION_TIMING_STATUSES.coding) {
      const waited = waitWithin(startedMs, endedMs)
      questionWaitingMs += waited
      activeDurationMs += Math.max(0, durationMs - waited)
      startedAt ??= row.changedAt
      codingIntervals.push({ startedAt: startedMs, endedAt: endedMs })
    } else if (row.newStatus === IMPLEMENTATION_TIMING_STATUSES.workspacePreparation) {
      const waited = waitWithin(startedMs, endedMs)
      questionWaitingMs += waited
      workspacePreparationDurationMs += Math.max(0, durationMs - waited)
      workspacePreparationStartedAt ??= row.changedAt
    } else if (row.newStatus === IMPLEMENTATION_TIMING_STATUSES.finalTesting) {
      const waited = waitWithin(startedMs, endedMs)
      questionWaitingMs += waited
      finalTestingDurationMs += Math.max(0, durationMs - waited)
      finalTestingStartedAt ??= row.changedAt
    }
  }

  const finalPlannedBead = beads.filter((bead) => !bead.qaOrigin).at(-1)
  const lastPlannedBeadFinishedAt = parseTimestamp(finalPlannedBead?.completedAt) !== null
    ? finalPlannedBead!.completedAt!
    : null
  const manualQaFixBeads = beads.filter((bead) => bead.qaOrigin)
  const manualQaFixStartedAt = manualQaFixBeads
    .map((bead) => bead.startedAt ?? null)
    .filter((value): value is string => parseTimestamp(value) !== null)
    .sort((left, right) => parseTimestamp(left)! - parseTimestamp(right)!)[0] ?? null
  const manualQaFixDurationMs = manualQaFixBeads.reduce((total, bead) => {
    const beadStartedAt = parseTimestamp(bead.startedAt)
    if (beadStartedAt === null) return total
    const beadEndedAt = parseTimestamp(bead.completedAt)
      ?? parseTimestamp(bead.updatedAt)
      ?? (ticket.status === IMPLEMENTATION_TIMING_STATUSES.coding ? now : beadStartedAt)
    return total + codingIntervals.reduce((duration, interval) => {
      const from = Math.max(interval.startedAt, beadStartedAt)
      const to = Math.min(interval.endedAt, beadEndedAt)
      // Net of waiting, like `activeDurationMs` above — this is subtracted from
      // it, so counting the wait here but not there would double-remove it.
      return duration + Math.max(0, (to - from) - waitWithin(from, to))
    }, 0)
  }, 0)

  return {
    activeDurationMs: Math.max(0, activeDurationMs - manualQaFixDurationMs),
    startedAt,
    lastPlannedBeadFinishedAt,
    manualQaFixDurationMs,
    manualQaFixStartedAt,
    workspacePreparationDurationMs,
    workspacePreparationStartedAt,
    finalTestingDurationMs,
    finalTestingStartedAt,
    questionWaitingMs,
  }
}

const MANUAL_QA_OUTCOMES = new Set(['passed', 'waived_through', 'skipped', 'failed', 'created_fixes'])

function readManualQaProjection(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>> | null | undefined,
  localTicketId: number,
): PublicTicket['manualQa'] {
  const empty: PublicTicket['manualQa'] = {
    activeVersion: null,
    completedRoundCount: 0,
    latestOutcome: null,
    artifactAvailability: { checklist: false, results: false, coverage: false, summary: false },
  }
  if (!projectContext) return empty

  const artifacts = projectContext.projectDb.select().from(phaseArtifacts)
    // Filter in SQL: loading every artifact's content to keep the few Manual QA
    // rows made each board refresh read the ticket's whole artifact history.
    // GLOB is case-sensitive like startsWith, and NULL never matches.
    .where(and(eq(phaseArtifacts.ticketId, localTicketId), sql`${phaseArtifacts.artifactType} GLOB 'manual_qa_*'`))
    .orderBy(asc(phaseArtifacts.id))
    .all()
  if (artifacts.length === 0) return empty

  let latestOutcome: PublicTicket['manualQa']['latestOutcome'] = null
  const artifactVersions = new Set<number>()
  const completedVersions = new Set<number>()
  const typesByVersion = new Map<number, Set<string>>()

  for (const artifact of artifacts) {
    const parsed = parseManualQaArtifactValue<Record<string, unknown>>(artifact.content)
    const rawVersion = parsed?.version ?? parsed?.checklistVersion ?? parsed?.activeVersion
    const version = typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion > 0
      ? rawVersion
      : null
    if (version !== null) {
      artifactVersions.add(version)
      const versionTypes = typesByVersion.get(version) ?? new Set<string>()
      versionTypes.add(artifact.artifactType!)
      typesByVersion.set(version, versionTypes)
    }

    if (artifact.artifactType === 'manual_qa_summary') {
      const rawOutcome = parsed?.outcome ?? parsed?.status
      if (typeof rawOutcome === 'string' && MANUAL_QA_OUTCOMES.has(rawOutcome)) {
        latestOutcome = rawOutcome as PublicTicket['manualQa']['latestOutcome']
        if (version !== null && rawOutcome !== 'failed') completedVersions.add(version)
      }
    }
  }

  const activeVersion = [...artifactVersions]
    .filter((version) => !completedVersions.has(version))
    .sort((left, right) => right - left)[0] ?? null
  const projectedVersion = activeVersion ?? [...artifactVersions].sort((left, right) => right - left)[0] ?? null
  const types = projectedVersion === null ? new Set<string>() : (typesByVersion.get(projectedVersion) ?? new Set<string>())

  return {
    activeVersion,
    completedRoundCount: completedVersions.size,
    latestOutcome,
    artifactAvailability: {
      checklist: types.has('manual_qa_checklist'),
      results: types.has('manual_qa_results'),
      coverage: types.has('manual_qa_coverage'),
      summary: types.has('manual_qa_summary'),
    },
  }
}

function readManualQaOrigin(projectRoot: string | undefined, externalId: string): PublicTicket['manualQaOrigin'] {
  if (!projectRoot) return null
  try {
    const content = readFileNoFollowSync(resolveProjectTicketContainedPath(projectRoot, externalId, 'meta/manual-qa-origin.json'))
    const parsed = ManualQaImprovementOriginSchema.safeParse(JSON.parse(content) as unknown)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/**
 * Determines the status a reviewer should scroll to when viewing a ticket’s
 * artifact history. For BLOCKED_ERROR it returns the phase that was active when
 * the error occurred; for CANCELED it unwinds through a possible double-error.
 */
export function resolveReviewCutoffStatus(
  ticketStatus: string,
  previousStatus: string | null,
  latestBlockedErrorPreviousStatus: string | null = null,
): string | null {
  if (ticketStatus === 'BLOCKED_ERROR') {
    return previousStatus
  }

  if (ticketStatus !== 'CANCELED') {
    return null
  }

  if (previousStatus !== 'BLOCKED_ERROR') {
    return previousStatus
  }

  return latestBlockedErrorPreviousStatus ?? null
}

function readReviewCutoffStatus(
  ticket: LocalTicketRow,
  previousStatus: string | null,
  errorOccurrences: TicketErrorOccurrence[],
): string | null {
  const latestBlockedErrorPreviousStatus = previousStatus === 'BLOCKED_ERROR'
    ? errorOccurrences.at(-1)?.blockedFromStatus ?? null
    : null

  return resolveReviewCutoffStatus(ticket.status, previousStatus, latestBlockedErrorPreviousStatus)
}

/** What building a public ticket reads per project; a board refresh reads it once per project. */
interface ProjectLookups {
  project: ReturnType<typeof getProjectById>
  profile: typeof profiles.$inferSelect | undefined
  projectContext: ReturnType<typeof getProjectContextById>
}

function readProjectLookups(projectId: number): ProjectLookups {
  return {
    project: getProjectById(projectId),
    profile: appDb.select().from(profiles).get(),
    projectContext: getProjectContextById(projectId),
  }
}

/** Converts a raw database ticket row into a fully enriched public ticket with runtime data, actions, and error history. */
export function toPublicTicket(projectId: number, ticket: LocalTicketRow, lookups: ProjectLookups = readProjectLookups(projectId)): PublicTicket {
  const { project, profile, projectContext } = lookups
  const isMockTicket = isDisplayOnlyMockTicket(ticket)
  let baseBranch = 'unknown'
  let artifactRoot = ''
  if (project) {
    try {
      baseBranch = resolveTicketBaseBranch(project.folderPath, ticket.externalId)
      artifactRoot = getTicketDir(project.folderPath, ticket.externalId)
    } catch (error) {
      // Filesystem enrichment is optional for the board, not for file operations.
      // Keep the DB ticket visible when its workspace is missing or unsafe.
      if (!(error instanceof ContainedPathError) && !(error instanceof Error && 'code' in error)) throw error
    }
  }
  const lockedCouncilMembers = parseLockedCouncilMembers(ticket.lockedCouncilMembers)
  const lockedCouncilMemberVariants = parseLockedCouncilMemberVariants(ticket.lockedCouncilMemberVariants)
  const snapshot = parseJsonObject<{ context?: { previousStatus?: unknown; maxIterations?: unknown } }>(ticket.xstateSnapshot)
  const errorOccurrences = readTicketErrorOccurrences(projectContext, ticket.id)
  const activeErrorOccurrenceId = readActiveErrorOccurrenceId(errorOccurrences)
  const previousStatusFromSnapshot = typeof snapshot?.context?.previousStatus === 'string' ? snapshot.context.previousStatus : null
  const previousStatus = previousStatusFromSnapshot
    ?? (ticket.status === 'BLOCKED_ERROR' ? errorOccurrences.at(-1)?.blockedFromStatus ?? null : null)
  const reviewCutoffStatus = readReviewCutoffStatus(ticket, previousStatus, errorOccurrences)
  const errorSeenSignature = projectContext ? readErrorSeenSignature(projectContext, ticket.id) : null
  const needsInputSeenSignature = projectContext ? readNeedsInputSeenSignature(projectContext, ticket.id) : null
  // Live in-process state, merged in here rather than written to
  // `.ticket/runtime/state.yaml`: that file is read by the agent inside the
  // worktree, and where the operator's attention is owed is none of its business.
  const pendingQuestionSummary = getPendingQuestionSummary(buildTicketRef(projectId, ticket.externalId))
  const continuationCandidate = resolveTicketContinuationCandidateFromRows(
    projectContext,
    projectId,
    ticket,
    previousStatus,
    errorOccurrences,
    activeErrorOccurrenceId,
  )
  const runtime = project ? buildRuntime(lookups, project.folderPath, ticket, snapshot, baseBranch, previousStatus, artifactRoot) : {
    baseBranch,
    currentBead: ticket.currentBead ?? 0,
    completedBeads: 0,
    totalBeads: ticket.totalBeads ?? 0,
    percentComplete: Math.round(ticket.percentComplete ?? 0),
    iterationCount: 0,
    maxIterations: null,
    maxIterationsPerBead: null,
    perIterationTimeoutMs: null,
    executionSetupTimeoutMs: null,
    activeBeadId: null,
    activeBeadIteration: null,
    lastFailedBeadId: null,
    artifactRoot: '',
    beadsDiagnostics: null,
    beads: [],
    candidateCommitSha: null,
    preSquashHead: null,
    finalTestStatus: 'pending' as const,
    prNumber: null,
    prUrl: null,
    prState: null,
    prHeadSha: null,
    eta: null,
  }
  const completionDisposition = readCompletionDisposition(projectContext, ticket.id)
  const cleanup = readCleanupSummary(projectContext, ticket.id)
  const statusHistory = projectContext ? readStatusHistory(projectContext, ticket.id) : []
  const visitedStatuses = readVisitedStatuses(ticket, statusHistory)
  const manualQa = readManualQaProjection(projectContext, ticket.id)
  const manualQaOrigin = readManualQaOrigin(project?.folderPath, ticket.externalId)
  const implementationTiming = readImplementationTiming(projectContext, ticket, statusHistory, runtime.beads ?? [])
  // Like every other run setting, a started ticket reads only what it froze.
  const unattendedResolution: { enabled: boolean; source: 'ticket' | 'project' | 'profile' } = ticket.startedAt !== null
    ? {
        enabled: ticket.lockedUnattendedEnabled === true,
        source: ticket.lockedUnattendedSource === 'ticket' || ticket.lockedUnattendedSource === 'project'
          ? ticket.lockedUnattendedSource
          : 'profile' as const,
      }
    : resolveUnattendedSetting(ticket.unattendedOverride, project?.unattendedOverride, profile?.unattendedEnabled)
  const fastTrackResolution: { enabled: boolean; source: 'ticket' | 'project' | 'profile' } = ticket.startedAt !== null
    ? {
        enabled: ticket.lockedFastTrackEnabled === true,
        source: ticket.lockedFastTrackSource === 'ticket' || ticket.lockedFastTrackSource === 'project'
          ? ticket.lockedFastTrackSource
          : 'profile' as const,
      }
    : resolveFastTrackSetting(ticket.fastTrackOverride, project?.fastTrackOverride, profile?.fastTrackEnabled)
  const fastTrackInterviewResolution: { enabled: boolean; source: 'ticket' | 'project' | 'profile' } = ticket.startedAt !== null
    ? {
        enabled: ticket.lockedFastTrackInterviewEnabled === true,
        source: ticket.lockedFastTrackInterviewSource === 'ticket' || ticket.lockedFastTrackInterviewSource === 'project'
          ? ticket.lockedFastTrackInterviewSource
          : 'profile' as const,
      }
    : resolveFastTrackInterviewSetting(ticket.fastTrackInterviewOverride, project?.fastTrackInterviewOverride, profile?.fastTrackInterviewEnabled, unattendedResolution)
  // A draft previews what start will lock: unattended turns both ways of asking off.
  const unattendedDraftOff = ticket.startedAt === null && unattendedResolution.enabled
    ? { enabled: false, source: unattendedResolution.source }
    : null
  // Fast Track has no Manual QA either, but leaves AI questions as configured.
  const manualQaDraftOff = unattendedDraftOff ?? (ticket.startedAt === null && fastTrackResolution.enabled
    ? { enabled: false, source: fastTrackResolution.source }
    : null)
  const manualQaResolution: { enabled: boolean; source: 'ticket' | 'project' | 'profile' } = manualQaDraftOff ?? (ticket.startedAt !== null
    ? {
        enabled: ticket.lockedManualQaEnabled === true,
        source: ticket.lockedManualQaSource === 'ticket' || ticket.lockedManualQaSource === 'project'
          ? ticket.lockedManualQaSource
          : 'profile',
      }
    : ticket.manualQaOverride !== null
      ? { enabled: ticket.manualQaOverride, source: 'ticket' as const }
      : project?.manualQaOverride !== null && project?.manualQaOverride !== undefined
        ? { enabled: project.manualQaOverride, source: 'project' as const }
        : { enabled: profile?.manualQaEnabled ?? PROFILE_DEFAULTS.manualQaEnabled, source: 'profile' as const })
  // A started ticket reads what it froze. The locked columns are NULL on runs that began
  // before this setting existed, and those resolve to "may not ask": a run already in
  // flight must not silently gain the ability to stop and wait for a person.
  const aiQuestionsResolution: { enabled: boolean; source: 'ticket' | 'project' | 'profile' } = unattendedDraftOff ?? (ticket.startedAt !== null
    ? {
        enabled: ticket.lockedAiQuestionsEnabled === true,
        source: ticket.lockedAiQuestionsSource === 'ticket' || ticket.lockedAiQuestionsSource === 'project'
          ? ticket.lockedAiQuestionsSource
          : 'profile',
      }
    : ticket.aiQuestionsOverride !== null
      ? { enabled: ticket.aiQuestionsOverride, source: 'ticket' as const }
      : project?.aiQuestionsOverride !== null && project?.aiQuestionsOverride !== undefined
        ? { enabled: project.aiQuestionsOverride, source: 'project' as const }
        : { enabled: profile?.aiQuestionsEnabled ?? PROFILE_DEFAULTS.aiQuestionsEnabled, source: 'profile' as const })
  const aiQuestionWindowResolution: { windowMs: number; source: 'ticket' | 'project' | 'profile' } = ticket.startedAt !== null
    ? {
        windowMs: clampAiQuestionWindowMs(ticket.lockedAiQuestionWindow),
        source: ticket.lockedAiQuestionWindowSource === 'ticket' || ticket.lockedAiQuestionWindowSource === 'project'
          ? ticket.lockedAiQuestionWindowSource
          : 'profile',
      }
    : ticket.aiQuestionWindowOverride !== null
      ? { windowMs: clampAiQuestionWindowMs(ticket.aiQuestionWindowOverride), source: 'ticket' as const }
      : project?.aiQuestionWindowOverride !== null && project?.aiQuestionWindowOverride !== undefined
        ? { windowMs: clampAiQuestionWindowMs(project.aiQuestionWindowOverride), source: 'project' as const }
        : { windowMs: clampAiQuestionWindowMs(profile?.aiQuestionWindow ?? PROFILE_DEFAULTS.aiQuestionWindow), source: 'profile' as const }
  const gitHookPolicyResolution: { policy: GitHookPolicy; source: 'project' | 'profile' } = ticket.startedAt !== null
    ? {
        policy: isGitHookPolicy(ticket.lockedGitHookPolicy)
          ? ticket.lockedGitHookPolicy
          : PROFILE_DEFAULTS.gitHookPolicy,
        source: ticket.lockedGitHookPolicySource === 'project'
          ? 'project'
          : 'profile',
      }
    : isGitHookPolicy(project?.gitHookPolicy)
      ? { policy: project.gitHookPolicy, source: 'project' as const }
      : {
          policy: isGitHookPolicy(profile?.gitHookPolicy) ? profile.gitHookPolicy : PROFILE_DEFAULTS.gitHookPolicy,
          source: 'profile' as const,
        }

  const availableActions = isMockTicket
    ? getDisplayOnlyMockTicketActions(ticket.status)
    : addContinueActionWhenAvailable(getAvailableWorkflowActions(ticket.status), continuationCandidate)
  const activeError = errorOccurrences.find(occurrence => occurrence.id === activeErrorOccurrenceId)
  let retryNoteAvailable = supportsRetryNote(previousStatus, activeError?.errorCodes, activeError?.diagnostics)
  if (!isMockTicket && ticket.status === 'BLOCKED_ERROR'
    && (previousStatus === 'DRAFTING_PRD' || previousStatus === 'CREATING_PULL_REQUEST'
      || previousStatus === 'VERIFYING_PRD_COVERAGE'
      || previousStatus === 'VERIFYING_BEADS_COVERAGE')
    && retryNoteAvailable) {
    const failedSessionId = activeError?.diagnostics?.sessionId?.trim()
    const phaseAttempt = projectContext && previousStatus
      ? activePhaseAttemptNumber(projectContext, ticket.id, previousStatus)
      : null
    const failedSession = projectContext && failedSessionId && phaseAttempt !== null
      ? projectContext.projectDb.select({ step: opencodeSessions.step })
        .from(opencodeSessions)
        .where(and(
          eq(opencodeSessions.ticketId, ticket.id),
          eq(opencodeSessions.sessionId, failedSessionId),
          eq(opencodeSessions.phase, previousStatus),
          eq(opencodeSessions.phaseAttempt, phaseAttempt),
        ))
        .get()
      : null
    retryNoteAvailable = typeof failedSession?.step === 'string' && failedSession.step.trim().length > 0
  }
  if (!isMockTicket && ticket.status === 'BLOCKED_ERROR' && previousStatus === 'CODING' && retryNoteAvailable) {
    try {
      retryNoteAvailable = !hasSuccessfulExecutionCheckpointForFinalization(buildTicketRef(projectId, ticket.externalId))
    } catch {
      // An unreadable tracker must not hide the ticket or offer a destructive AI restart.
      retryNoteAvailable = false
    }
  }
  if (!isMockTicket && ticket.status === 'BLOCKED_ERROR' && retryNoteAvailable) {
    availableActions.push('retry_with_note')
  }
  if (!isMockTicket && ticket.status === 'BLOCKED_ERROR' && previousStatus === 'PREPARING_EXECUTION_ENV') {
    availableActions.push('edit_execution_setup_plan')
  }

  return {
    ...ticket,
    id: buildTicketRef(projectId, ticket.externalId),
    projectId,
    isDisplayOnlyMock: isMockTicket,
    lockedCouncilMembers,
    lockedCouncilMemberVariants,
    lockedManualQaSource: ticket.lockedManualQaSource === 'ticket'
      || ticket.lockedManualQaSource === 'project'
      || ticket.lockedManualQaSource === 'profile'
      ? ticket.lockedManualQaSource
      : null,
    effectiveManualQaEnabled: manualQaResolution.enabled,
    effectiveManualQaSource: manualQaResolution.source,
    effectiveAiQuestionsEnabled: aiQuestionsResolution.enabled,
    effectiveAiQuestionsSource: aiQuestionsResolution.source,
    effectiveAiQuestionWindow: aiQuestionWindowResolution.windowMs,
    effectiveAiQuestionWindowSource: aiQuestionWindowResolution.source,
    effectiveUnattendedEnabled: unattendedResolution.enabled,
    effectiveUnattendedSource: unattendedResolution.source,
    effectiveFastTrackEnabled: fastTrackResolution.enabled,
    effectiveFastTrackSource: fastTrackResolution.source,
    effectiveFastTrackInterviewEnabled: fastTrackInterviewResolution.enabled,
    effectiveFastTrackInterviewSource: fastTrackInterviewResolution.source,
    lockedGitHookPolicy: isGitHookPolicy(ticket.lockedGitHookPolicy) ? ticket.lockedGitHookPolicy : null,
    lockedGitHookPolicySource: ticket.lockedGitHookPolicySource === 'project'
      || ticket.lockedGitHookPolicySource === 'profile'
      ? ticket.lockedGitHookPolicySource
      : null,
    effectiveGitHookPolicy: gitHookPolicyResolution.policy,
    effectiveGitHookPolicySource: gitHookPolicyResolution.source,
    visitedStatuses,
    manualQa,
    manualQaOrigin,
    availableActions,
    previousStatus,
    reviewCutoffStatus,
    errorOccurrences,
    activeErrorOccurrenceId,
    hasPastErrors: errorOccurrences.some((occurrence) => occurrence.resolvedAt !== null),
    errorSeenSignature,
    needsInputSeenSignature,
    pendingQuestions: pendingQuestionSummary === null ? null : {
      requestCount: pendingQuestionSummary.requestCount,
      questionCount: pendingQuestionSummary.questionCount,
      deadlineAt: pendingQuestionSummary.deadlineAt,
      stoppedAt: pendingQuestionSummary.stoppedAt,
      requestIds: pendingQuestionSummary.requestIds,
    },
    implementationTiming,
    completionDisposition,
    cleanup,
    runtime,
  }
}

function readCleanupSummary(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>> | null | undefined,
  localTicketId: number,
): PublicTicket['cleanup'] {
  if (!projectContext) {
    return { status: null, errorCount: 0, latestReportArtifactId: null, errors: [] }
  }

  const artifact = projectContext.projectDb.select().from(phaseArtifacts)
    .where(and(
      eq(phaseArtifacts.ticketId, localTicketId),
      eq(phaseArtifacts.artifactType, 'cleanup_report'),
    ))
    .orderBy(desc(phaseArtifacts.id))
    .get()

  if (!artifact?.content) {
    return { status: null, errorCount: 0, latestReportArtifactId: null, errors: [] }
  }

  const parsed = parseJsonObject<{ status?: unknown; errors?: unknown }>(artifact.content)
  const errors = Array.isArray(parsed?.errors)
    ? parsed.errors.filter((entry) => typeof entry === 'string')
    : []
  const status = parsed?.status === 'warning'
    ? 'warning'
    : parsed?.status === 'clean'
      ? 'clean'
      : errors.length > 0 ? 'warning' : 'clean'

  return {
    status,
    errorCount: errors.length,
    latestReportArtifactId: artifact.id,
    errors,
  }
}

function readCompletionDisposition(
  projectContext: NonNullable<ReturnType<typeof getProjectContextById>> | null | undefined,
  localTicketId: number,
): PublicTicket['completionDisposition'] {
  if (!projectContext) return null

  const artifact = projectContext.projectDb.select().from(phaseArtifacts)
    .where(and(
      eq(phaseArtifacts.ticketId, localTicketId),
      eq(phaseArtifacts.artifactType, 'merge_report'),
    ))
    .orderBy(desc(phaseArtifacts.id))
    .get()

  if (!artifact?.content) return null

  const parsed = parseJsonObject<{ disposition?: unknown }>(artifact.content)
  return parsed?.disposition === 'merged' || parsed?.disposition === 'closed_unmerged'
    ? parsed.disposition
    : null
}

function buildRuntime(
  { projectContext, profile }: ProjectLookups,
  projectRoot: string,
  ticket: LocalTicketRow,
  snapshot: { context?: { maxIterations?: unknown } } | null,
  baseBranch: string,
  previousStatus: string | null,
  artifactRoot: string,
): PublicTicket['runtime'] {
  const maxIterations = typeof snapshot?.context?.maxIterations === 'number'
    ? snapshot.context.maxIterations
    : projectContext?.project.maxIterations
      ?? profile?.maxIterations
      ?? PROFILE_DEFAULTS.maxIterations
  const perIterationTimeoutMs = projectContext?.project.perIterationTimeout
    ?? profile?.perIterationTimeout
    ?? PROFILE_DEFAULTS.perIterationTimeout
  const executionSetupTimeoutMs = projectContext?.project.executionSetupTimeout
    ?? profile?.executionSetupTimeout
    ?? PROFILE_DEFAULTS.executionSetupTimeout
  const finalTestArtifact = projectContext?.projectDb.select().from(phaseArtifacts)
    .where(and(
      eq(phaseArtifacts.ticketId, ticket.id),
      eq(phaseArtifacts.artifactType, 'final_test_report'),
    ))
    .orderBy(desc(phaseArtifacts.id))
    .get()
  const latestManualQaSummaryArtifact = projectContext?.projectDb.select().from(phaseArtifacts)
    .where(and(
      eq(phaseArtifacts.ticketId, ticket.id),
      eq(phaseArtifacts.artifactType, 'manual_qa_summary'),
    ))
    .orderBy(desc(phaseArtifacts.id))
    .get()
  const integrationArtifact = projectContext?.projectDb.select().from(phaseArtifacts)
    .where(and(
      eq(phaseArtifacts.ticketId, ticket.id),
      eq(phaseArtifacts.artifactType, 'integration_report'),
    ))
    .orderBy(desc(phaseArtifacts.id))
    .get()
  const pullRequestArtifact = projectContext?.projectDb.select().from(phaseArtifacts)
    .where(and(
      eq(phaseArtifacts.ticketId, ticket.id),
      eq(phaseArtifacts.artifactType, 'pull_request_report'),
    ))
    .orderBy(desc(phaseArtifacts.id))
    .get()
  const finalTestReport = parseJsonObject<{ status?: 'passed' | 'failed'; passed?: boolean }>(finalTestArtifact?.content)
  const latestManualQaSummary = parseManualQaArtifactValue<{ outcome?: unknown; status?: unknown }>(latestManualQaSummaryArtifact?.content)
  const latestManualQaOutcome = latestManualQaSummary?.outcome ?? latestManualQaSummary?.status
  const qaFixesAreNewerThanFinalTest = (
    (latestManualQaOutcome === 'created_fixes' || latestManualQaOutcome === 'failed')
    && Boolean(latestManualQaSummaryArtifact)
    && (!finalTestArtifact || latestManualQaSummaryArtifact!.id > finalTestArtifact.id)
  )
  const integrationReport = parseJsonObject<{ candidateCommitSha?: string | null; preSquashHead?: string | null }>(integrationArtifact?.content)
  const pullRequestReport = parseJsonObject<{
    prNumber?: number | null
    prUrl?: string | null
    prState?: 'draft' | 'open' | 'merged' | 'closed' | null
    prHeadSha?: string | null
  }>(pullRequestArtifact?.content)
  const runtimeBeadRead = readRuntimeBeads(projectRoot, ticket.externalId, baseBranch)
  const beads = runtimeBeadRead.beads
  const inProgressBead = beads.find((bead) => bead.status === 'in_progress') ?? null
  const lastFailedBead = [...beads]
    .filter((bead) => bead.status === 'error')
    .sort((left, right) => {
      const leftUpdatedAt = Date.parse(left.updatedAt ?? '')
      const rightUpdatedAt = Date.parse(right.updatedAt ?? '')

      if (!Number.isNaN(leftUpdatedAt) || !Number.isNaN(rightUpdatedAt)) {
        if (Number.isNaN(leftUpdatedAt)) return 1
        if (Number.isNaN(rightUpdatedAt)) return -1
        return rightUpdatedAt - leftUpdatedAt
      }

      return right.iteration - left.iteration
    })[0] ?? null
  const blockedFromCoding = ticket.status === 'BLOCKED_ERROR' && previousStatus === 'CODING'
  const totalBeads = ticket.totalBeads ?? 0
  const currentBead = ticket.currentBead ?? 0
  const completedBeads = totalBeads === 0
    ? 0
    : currentBead >= totalBeads
      ? totalBeads
      : Math.max(0, currentBead - 1)

  // ETA is only meaningful while beads are actively executing; skip it elsewhere to keep
  // list/kanban fetches cheap. Computed read-time from persisted throughput metrics.
  let eta: EtaRange | null = null
  if (ticket.status === 'CODING' && projectContext && totalBeads > 0) {
    const effortTier = ticket.lockedMainImplementerVariant || 'medium'
    const sizeBucket = bucketForBeadCount(totalBeads)
    eta = computeEtaRange({
      remaining: Math.max(0, totalBeads - completedBeads),
      historySamples: getThroughputSamples(projectContext.projectDb, { effortTier, sizeBucket, excludeTicketId: ticket.id }),
      currentRunSamples: getTicketBeadSamples(projectContext.projectDb, ticket.id),
    })
  }

  return {
    baseBranch,
    currentBead,
    completedBeads,
    totalBeads,
    percentComplete: Math.round(ticket.percentComplete ?? 0),
    iterationCount: 0,
    maxIterations,
    maxIterationsPerBead: maxIterations,
    perIterationTimeoutMs,
    executionSetupTimeoutMs,
    activeBeadId: inProgressBead?.id ?? (blockedFromCoding ? lastFailedBead?.id ?? null : null),
    activeBeadIteration: inProgressBead?.iteration ?? (blockedFromCoding ? lastFailedBead?.iteration ?? null : null),
    lastFailedBeadId: blockedFromCoding ? lastFailedBead?.id ?? null : null,
    artifactRoot,
    beadsDiagnostics: runtimeBeadRead.diagnostics,
    beads: beads.map((bead) => ({
      id: bead.id,
      title: bead.title,
      status: bead.status,
      iteration: bead.iteration,
      targetFiles: bead.targetFiles,
      externalTargetFiles: bead.externalTargetFiles,
      failedIterationNotes: bead.failedIterationNotes,
      userRetryNotes: bead.userRetryNotes,
      finalizationFailureNotes: bead.finalizationFailureNotes,
      startedAt: bead.startedAt,
      updatedAt: bead.updatedAt,
      completedAt: bead.completedAt,
      qaOrigin: bead.qaOrigin,
    })),
    candidateCommitSha: integrationReport?.candidateCommitSha ?? null,
    preSquashHead: integrationReport?.preSquashHead ?? null,
    finalTestStatus: qaFixesAreNewerThanFinalTest
      ? 'pending'
      : finalTestReport?.status ?? (finalTestReport?.passed ? 'passed' : 'pending'),
    prNumber: typeof pullRequestReport?.prNumber === 'number' ? pullRequestReport.prNumber : null,
    prUrl: typeof pullRequestReport?.prUrl === 'string' ? pullRequestReport.prUrl : null,
    prState: pullRequestReport?.prState ?? null,
    prHeadSha: typeof pullRequestReport?.prHeadSha === 'string' ? pullRequestReport.prHeadSha : null,
    eta,
  }
}

const MAX_CACHED_RUNTIME_BEAD_FILES = 500
const runtimeBeadFiles = new Map<string, { version: string; result: ReturnType<typeof readBeadsFileWithDiagnostics> }>()

/**
 * The board's read of a bead file, parsed once per file version. Every refresh
 * used to parse each ticket's bead file again and repeat the same malformed-line
 * warnings. The version is read without following links; anything that is not a
 * plain file goes straight to the reader, which reports it exactly as before.
 */
function readRuntimeBeadsFile(beadsPath: string): ReturnType<typeof readBeadsFileWithDiagnostics> {
  let version: string | null = null
  try {
    const stats = lstatSync(beadsPath)
    if (stats.isFile()) version = `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
  } catch {
    version = null
  }
  const cached = version === null ? undefined : runtimeBeadFiles.get(beadsPath)
  if (cached && cached.version === version) return cached.result
  const result = readBeadsFileWithDiagnostics(beadsPath, { malformedEntries: 'skip' })
  if (version !== null) {
    runtimeBeadFiles.delete(beadsPath)
    if (runtimeBeadFiles.size >= MAX_CACHED_RUNTIME_BEAD_FILES) {
      const oldest = runtimeBeadFiles.keys().next().value
      if (oldest !== undefined) runtimeBeadFiles.delete(oldest)
    }
    runtimeBeadFiles.set(beadsPath, { version, result })
  }
  return result
}

function readRuntimeBeads(projectRoot: string, externalId: string, baseBranch: string) {
  // This is a read-only board projection, so it may keep the valid rows while
  // warning about a damaged tracker. Authoritative execution reads use the
  // default fail-closed policy; this projection must not turn one bad line into
  // a blank board and hide the work an operator needs to repair.
  let beadsPath: string
  try {
    beadsPath = getTicketBeadsPath(projectRoot, externalId, baseBranch)
  } catch (error) {
    // An unsafe ticket workspace is not a malformed tracker. Keep the ticket
    // visible while refusing to follow the path, as the other public runtime
    // fields do for an unsafe workspace.
    if (error instanceof ContainedPathError) {
      console.warn(`[tickets] Refusing runtime beads outside the ticket worktree for ${logSafe(externalId)}.`)
      return {
        beads: [],
        diagnostics: {
          malformedLines: [],
          unrepresentableLines: [],
          readError: getErrorMessage(error),
        },
      }
    }
    throw error
  }
  try {
    const result = readRuntimeBeadsFile(beadsPath)
    let worktreePath: string | null
    try {
      worktreePath = getTicketWorktreePath(projectRoot, externalId)
    } catch (error) {
      if (!(error instanceof ContainedPathError)) throw error
      console.warn(`[tickets] Could not resolve the runtime worktree for ${logSafe(externalId)}; treating bead targets as external.`)
      worktreePath = null
    }
    const realpaths = new Map<string, string>()
    const beads = result.beads.map((bead) => {
      const qaOrigin = RuntimeQaOriginSchema.safeParse(bead.qaOrigin)
      const targetFiles = Array.isArray(bead.targetFiles) ? bead.targetFiles.filter(isBeadTargetFile) : []
      return {
        id: bead.id,
        title: typeof bead.title === 'string' ? bead.title : 'Untitled',
        status: bead.status,
        iteration: typeof bead.iteration === 'number' ? bead.iteration : 0,
        externalTargetFiles: worktreePath ? getExternalTargetFiles(targetFiles, worktreePath, realpaths) : targetFiles,
        targetFiles,
        failedIterationNotes: Array.isArray(bead.failedIterationNotes) ? bead.failedIterationNotes : [],
        userRetryNotes: Array.isArray(bead.userRetryNotes) ? bead.userRetryNotes : [],
        finalizationFailureNotes: Array.isArray(bead.finalizationFailureNotes) ? bead.finalizationFailureNotes : [],
        updatedAt: typeof bead.updatedAt === 'string' ? bead.updatedAt : null,
        startedAt: typeof bead.startedAt === 'string' ? bead.startedAt : null,
        completedAt: typeof bead.completedAt === 'string' ? bead.completedAt : null,
        qaOrigin: qaOrigin.success ? qaOrigin.data : null,
      }
    })
    const diagnostics = result.diagnostics.malformedLines.length > 0 || result.diagnostics.unrepresentableLines.length > 0
      ? result.diagnostics
      : null
    return { beads, diagnostics }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { beads: [], diagnostics: null }
    const readError = getErrorMessage(error)
    console.warn(`[tickets] Failed to read runtime beads for ${logSafe(externalId)}: ${logSafe(readError)}`)
    return {
      beads: [],
      diagnostics: {
        malformedLines: [],
        unrepresentableLines: [],
        readError,
      },
    }
  }
}

export interface ExecutionBandConflict {
  ticketId: string
  externalId: string
  title: string
  status: string
}

/** Per project, the ticket that is on its way back into the execution band; see `reserveProjectExecutionBand`. */
const executionBandReservations = new Map<number, ExecutionBandConflict>()

/**
 * Holds the project's execution slot for a ticket that passed the conflict check but enters the band
 * only after asynchronous work. Call it in the same synchronous step as that check, with the status
 * the ticket resumes at, and always run the returned release.
 */
export function reserveProjectExecutionBand(projectId: number, reservation: ExecutionBandConflict): () => void {
  executionBandReservations.set(projectId, reservation)
  return () => {
    if (executionBandReservations.get(projectId) === reservation) executionBandReservations.delete(projectId)
  }
}

/** Returns any ticket in the project that holds the execution band (coding/testing/integrating) or a reservation for it, excluding `excludeTicketRef`. */
export function findProjectExecutionBandConflict(
  projectId: number,
  excludeTicketRef?: string,
): ExecutionBandConflict | null {
  const project = getProjectContextById(projectId)
  if (!project) return null

  const excludedExternalId = excludeTicketRef ? parseTicketRef(excludeTicketRef)?.externalId ?? null : null
  const executionBandStatusSet = new Set<string>(EXECUTION_BAND_STATUSES)
  const reservation = executionBandReservations.get(projectId)

  const conflict = project.projectDb.select({
    externalId: tickets.externalId,
    title: tickets.title,
    status: tickets.status,
    branchName: tickets.branchName,
  })
    .from(tickets)
    .orderBy(desc(tickets.updatedAt))
    .all()
    .find((candidate) => (
      candidate.externalId !== excludedExternalId
      && !isDisplayOnlyMockTicket(candidate)
      && executionBandStatusSet.has(candidate.status)
    ))

  return conflict
    ? {
        ticketId: buildTicketRef(projectId, conflict.externalId),
        externalId: conflict.externalId,
        title: conflict.title,
        status: conflict.status,
      }
    : reservation && reservation.externalId !== excludedExternalId ? reservation : null
}

/** Lists all tickets across one or all projects, sorted by most recently updated. */
export function listTickets(projectId?: number): PublicTicket[] {
  const projectIds = projectId != null ? [projectId] : listProjects().map(project => project.id)
  const aggregated: PublicTicket[] = []
  for (const id of projectIds) {
    // Opened one at a time: opening more projects than the cache holds closes the first ones.
    const project = getProjectContextById(id)
    if (!project) continue
    const projectTickets = project.projectDb.select().from(tickets).orderBy(desc(tickets.updatedAt)).all()
    const lookups = readProjectLookups(project.attached.id)
    aggregated.push(...projectTickets.map(ticket => toPublicTicket(project.attached.id, ticket, lookups)))
  }
  return aggregated.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
}

/** Lists merge-poll candidates without loading ticket files or public projections. */
export function listWaitingPullRequestTicketRefs(): string[] {
  const refs: string[] = []
  for (const attached of appDb.select({ id: attachedProjects.id }).from(attachedProjects).all()) {
    try {
      const project = getProjectContextById(attached.id)
      if (!project) continue
      const waiting = project.projectDb.select({ externalId: tickets.externalId }).from(tickets).where(and(
        eq(tickets.status, 'WAITING_PR_REVIEW'),
        or(isNull(tickets.branchName), ne(tickets.branchName, DISPLAY_ONLY_MOCK_BRANCH_NAME)),
      )).all()
      refs.push(...waiting.map(ticket => buildTicketRef(attached.id, ticket.externalId)))
    } catch (error) {
      console.warn(`[merge-poller] Could not discover waiting tickets for project ${attached.id}: ${logSafe(getErrorMessage(error))}`)
    }
  }
  return refs
}

// Swept every few seconds, so an unreadable project is reported once rather than each time.
const reportedUnreadableProjects = new Set<number>()

/**
 * Running tickets that sit at a gate the app passes itself: every given one for
 * unattended tickets, and the workspace setup approval for Fast Track ones.
 */
export function listUnattendedTicketsAt(statuses: readonly string[]): { id: string; status: string }[] {
  const found: { id: string; status: string }[] = []
  for (const attached of appDb.select({ id: attachedProjects.id }).from(attachedProjects).all()) {
    try {
      const project = getProjectContextById(attached.id)
      if (!project) continue
      const rows = project.projectDb.select({ externalId: tickets.externalId, status: tickets.status }).from(tickets).where(and(
        inArray(tickets.status, [...statuses]),
        or(
          eq(tickets.lockedUnattendedEnabled, true),
          and(eq(tickets.lockedFastTrackEnabled, true), eq(tickets.status, 'WAITING_EXECUTION_SETUP_APPROVAL')),
        ),
        or(isNull(tickets.branchName), ne(tickets.branchName, DISPLAY_ONLY_MOCK_BRANCH_NAME)),
      )).all()
      found.push(...rows.map(row => ({ id: buildTicketRef(attached.id, row.externalId), status: row.status })))
    } catch (error) {
      if (reportedUnreadableProjects.has(attached.id)) continue
      reportedUnreadableProjects.add(attached.id)
      console.warn(`[unattended] Could not discover tickets for project ${attached.id}: ${logSafe(getErrorMessage(error))}`)
    }
  }
  return found
}

/** Fetches a single ticket by its composite ref (`projectId:externalId`). */
export function getTicketByRef(ticketRef: string): PublicTicket | undefined {
  const context = getTicketContext(ticketRef)
  if (!context) return undefined
  return toPublicTicket(context.projectId, context.localTicket)
}

export function findTicketRefByLocalId(localTicketId: number): string | undefined {
  for (const project of listProjects()) {
    const context = getProjectContextById(project.id)
    if (!context) continue
    const localTicket = context.projectDb.select().from(tickets).where(eq(tickets.id, localTicketId)).get()
    if (localTicket) {
      return buildTicketRef(project.id, localTicket.externalId)
    }
  }
  return undefined
}

/** Resolves full ticket context (database handles, paths, project metadata) from a composite ticket ref. */
export function getTicketContext(ticketRef: string): TicketContext | undefined {
  const parsed = parseTicketRef(ticketRef)
  if (!parsed) return undefined
  const project = getProjectContextById(parsed.projectId)
  if (!project) return undefined
  const localTicket = project.projectDb.select().from(tickets).where(eq(tickets.externalId, parsed.externalId)).get()
  if (!localTicket) return undefined
  return {
    ticketRef,
    externalId: parsed.externalId,
    projectId: parsed.projectId,
    projectRoot: project.projectRoot,
    localProject: project.project,
    localTicket,
    localTicketId: localTicket.id,
    projectDb: project.projectDb,
  }
}

/** `getTicketContext` without loading the ticket row (its workflow snapshot is large), for per-log-line callers. */
export function getTicketIdContext(ticketRef: string): Pick<TicketContext, 'ticketRef' | 'projectRoot' | 'localTicketId' | 'projectDb'> | undefined {
  const parsed = parseTicketRef(ticketRef)
  if (!parsed) return undefined
  const project = getProjectContextById(parsed.projectId)
  if (!project) return undefined
  const localTicket = project.projectDb.select({ id: tickets.id }).from(tickets).where(eq(tickets.externalId, parsed.externalId)).get()
  if (!localTicket) return undefined
  return {
    ticketRef,
    projectRoot: project.projectRoot,
    localTicketId: localTicket.id,
    projectDb: project.projectDb,
  }
}

export function resolveTicketContinuationCandidate(ticketRef: string): TicketContinuationCandidate | null {
  const context = getTicketContext(ticketRef)
  if (!context) return null
  const projectContext = getProjectContextById(context.projectId)
  if (!projectContext) return null
  const snapshot = parseJsonObject<{ context?: { previousStatus?: unknown } }>(context.localTicket.xstateSnapshot)
  const errorOccurrences = readTicketErrorOccurrences(projectContext, context.localTicketId)
  const activeErrorOccurrenceId = readActiveErrorOccurrenceId(errorOccurrences)
  const previousStatusFromSnapshot = typeof snapshot?.context?.previousStatus === 'string' ? snapshot.context.previousStatus : null
  const previousStatus = previousStatusFromSnapshot
    ?? (context.localTicket.status === 'BLOCKED_ERROR' ? errorOccurrences.at(-1)?.blockedFromStatus ?? null : null)

  return resolveTicketContinuationCandidateFromRows(
    projectContext,
    context.projectId,
    context.localTicket,
    previousStatus,
    errorOccurrences,
    activeErrorOccurrenceId,
  )
}

export function getTicketStorageContext(ticketRef: string): { projectId: number; projectRoot: string; externalId: string } | undefined {
  const parsed = parseTicketRef(ticketRef)
  if (!parsed) return undefined
  const project = getProjectById(parsed.projectId)
  if (!project) return undefined
  return {
    projectId: parsed.projectId,
    projectRoot: project.folderPath,
    externalId: parsed.externalId,
  }
}

/**
 * Ticket refs in `listTickets` order without building public projections, which
 * read every ticket's files and artifacts. For callers that only need ids.
 */
function listTicketRefRows(): Array<{ ref: string; status: string; branchName: string | null }> {
  const rows: Array<{ ref: string; status: string; branchName: string | null; updatedAt: string }> = []
  for (const project of listProjects()) {
    const context = getProjectContextById(project.id)
    if (!context) continue
    const projectRows = context.projectDb
      .select({ externalId: tickets.externalId, status: tickets.status, branchName: tickets.branchName, updatedAt: tickets.updatedAt })
      .from(tickets)
      .orderBy(desc(tickets.updatedAt))
      .all()
    for (const row of projectRows) rows.push({ ...row, ref: buildTicketRef(context.attached.id, row.externalId) })
  }
  return rows.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
}

export function listTicketRefs(): string[] {
  return listTicketRefRows().map((row) => row.ref)
}

/** Refs of real tickets the workflow can still act on; see `listTicketRefRows`. */
export function listNonTerminalTicketRefs(): string[] {
  return listTicketRefRows()
    .filter((row) => !isTerminalWorkflowStatus(row.status) && !isDisplayOnlyMockTicket(row))
    .map((row) => row.ref)
}

/** Refs of real tickets that were canceled; see `listTicketRefRows`. */
export function listCanceledTicketRefs(): string[] {
  return listTicketRefRows()
    .filter((row) => row.status === 'CANCELED' && !isDisplayOnlyMockTicket(row))
    .map((row) => row.ref)
}

export function listNonTerminalTickets(): PublicTicket[] {
  return listTickets().filter(ticket => (
    !isTerminalWorkflowStatus(ticket.status)
    && !isDisplayOnlyMockTicket(ticket)
  ))
}

export function resolveTicketContainedPath(ticketRef: string, relativePath: string, kind: 'read' | 'remove' = 'read'): string | undefined {
  const storage = getTicketStorageContext(ticketRef)
  if (!storage) return undefined
  return resolveProjectTicketContainedPath(storage.projectRoot, storage.externalId, relativePath, kind)
}

export function writeTicketFile(ticketRef: string, relativePath: string, content: string): void {
  const storage = getTicketStorageContext(ticketRef)
  if (!storage) throw new TicketWorkspaceNotInitializedError('Ticket workspace not initialized')
  writeProjectTicketFile(storage.projectRoot, storage.externalId, relativePath, content)
}

export function removeTicketFile(ticketRef: string, relativePath: string): boolean {
  const path = resolveTicketContainedPath(ticketRef, relativePath, 'remove')
  if (!path) return false
  removeFile(path)
  return true
}

/** Unknown tickets and absent artifacts are empty; unsafe or unreadable files are errors. */
export function readTicketFile(ticketRef: string, relativePath: string): string | null {
  try {
    const path = resolveTicketContainedPath(ticketRef, relativePath)
    return path ? readFileNoFollowSync(path) : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function getTicketPaths(ticketRef: string): {
  projectRoot: string
  worktreePath: string
  ticketDir: string
  executionLogPath: string
  debugLogPath: string
  aiLogPath: string
  executionSetupDir: string
  executionSetupProfilePath: string
  baseBranch: string
  beadsPath: string
} | undefined {
  const storage = getTicketStorageContext(ticketRef)
  if (!storage) return undefined
  const baseBranch = resolveTicketBaseBranch(storage.projectRoot, storage.externalId)
  return {
    projectRoot: storage.projectRoot,
    worktreePath: getTicketWorktreePath(storage.projectRoot, storage.externalId),
    ticketDir: getTicketDir(storage.projectRoot, storage.externalId),
    executionLogPath: getTicketExecutionLogPath(storage.projectRoot, storage.externalId),
    debugLogPath: getTicketDebugLogPath(storage.projectRoot, storage.externalId),
    aiLogPath: getTicketAiLogPath(storage.projectRoot, storage.externalId),
    executionSetupDir: getTicketExecutionSetupDir(storage.projectRoot, storage.externalId),
    executionSetupProfilePath: getTicketExecutionSetupProfilePath(storage.projectRoot, storage.externalId),
    baseBranch,
    beadsPath: getTicketBeadsPath(storage.projectRoot, storage.externalId, baseBranch),
  }
}
