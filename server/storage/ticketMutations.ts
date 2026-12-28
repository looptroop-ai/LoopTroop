import { and, desc, eq, isNull } from 'drizzle-orm'
import { existsSync, rmSync } from 'fs'
import { resolve } from 'node:path'
import { runGitMutationOrThrow } from '../git/runCommand'
import { queueAssistantSessionCleanup } from '../assistant/sessionCleanup'
import { assertSafeRefName } from '../git/ref'
import { logSafe, logSafeError } from '../lib/logSafe'
import { z } from 'zod'
import { getProjectContextById } from './projects'
import { manualQaImprovementTickets, opencodeSessions, phaseArtifacts, projects, ticketErrorOccurrences, ticketPhaseAttempts, ticketStatusHistory, tickets } from '../db/schema'
import { detectGitBaseBranch, getProjectWorktreesRoot } from './paths'
import { resolveProjectTicketContainedPath, writeProjectTicketFile } from '../ticket/containedPath'
import {
  clearTicketModelSelectionLock,
  councilMembersEqualOrdered,
  prepareTicketModelSelectionLock,
  resolveTicketBaseBranch,
  writeTicketMeta,
} from '../ticket/metadata'
import type {
  PublicTicket,
  TicketErrorOccurrence,
  TicketErrorResolutionStatus,
} from './ticketQueries'
import {
  BLOCKED_ERROR_DIAGNOSTIC_KINDS,
  BLOCKED_ERROR_DIAGNOSTIC_SOURCES,
  normalizeBlockedErrorDiagnostics,
  type BlockedErrorDiagnostics,
} from '@shared/errorDiagnostics'
import { AI_QUESTION_WINDOW_DEFAULT_MS } from '@shared/aiQuestions'
import { DEFAULT_GIT_HOOK_POLICY, type GitHookPolicy } from '@shared/gitHookPolicy'
import { ticketContentFields, ticketOverrideFields } from '../lib/settingSchemas'
import { syncTicketRuntimeProjection } from './ticketRuntimeProjection'
import { assertManagedWorktreesRoot, removeWorktree } from '../git/worktreeRemoval'
import {
  getTicketContext,
  toPublicTicket,
  parseJsonArray,
  parseLockedCouncilMembers,
  parseLockedCouncilMemberVariants,
  normalizeModelId,
  normalizeModelList,
  isValidResolutionStatus,
} from './ticketQueries'
import { getErrorMessage } from '@shared/typeGuards'

type LocalTicketRow = typeof tickets.$inferSelect

const BlockedErrorDiagnosticsSchema = z.object({
  kind: z.enum(BLOCKED_ERROR_DIAGNOSTIC_KINDS).optional(),
  source: z.enum(BLOCKED_ERROR_DIAGNOSTIC_SOURCES).optional(),
  summary: z.string().optional(),
  errorName: z.string().optional(),
  stackTrace: z.string().optional(),
  failedChecks: z.array(z.object({
    name: z.string(),
    category: z.string(),
    message: z.string(),
    details: z.string().optional(),
  })).optional(),
  modelId: z.string().optional(),
  sessionId: z.string().optional(),
  operation: z.string().optional(),
  transportCode: z.string().optional(),
  causeMessage: z.string().optional(),
  statusCode: z.number().finite().optional(),
  requestModel: z.string().optional(),
  isRetryable: z.boolean().optional(),
  providerErrorType: z.string().optional(),
  providerErrorTitle: z.string().optional(),
  providerErrorMessage: z.string().optional(),
  responseBodyPreview: z.string().optional(),
  finishReason: z.string().optional(),
  inputTokens: z.number().finite().optional(),
  outputTokens: z.number().finite().optional(),
  reasoningTokens: z.number().finite().optional(),
  cacheReadTokens: z.number().finite().optional(),
  cacheWriteTokens: z.number().finite().optional(),
}).passthrough()

/**
 * The storage boundary's own check on `createTicket` input.
 *
 * Deliberately duplicated validation, not a leftover: `createTicket` is called
 * from the CLI and from tests as well as from the route, so it cannot rely on
 * the route schema having run. The fields it shares with the route are imported
 * so the two cannot disagree about what they accept.
 */
const CreateTicketInputSchema = z.object({
  projectId: z.number().int().positive(),
  title: z.string().min(1).max(500),
  ...ticketContentFields,
  ...ticketOverrideFields,
}).strict()

function truncateLoggedValue(value: string, maxLength = 200): string {
  const trimmed = value.trim()
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 3)}...` : trimmed
}

function parseErrorCodes(values: string[] | null | undefined): string {
  return JSON.stringify((values ?? []).filter((value) => typeof value === 'string' && value.trim().length > 0))
}

function serializeDiagnostics(value: BlockedErrorDiagnostics | null | undefined): string | null {
  const diagnostics = normalizeBlockedErrorDiagnostics(value)
  return diagnostics ? JSON.stringify(diagnostics) : null
}

function parseDiagnostics(raw: string | null | undefined): BlockedErrorDiagnostics | null {
  if (!raw) return null

  try {
    const parsed = JSON.parse(raw) as unknown
    const result = BlockedErrorDiagnosticsSchema.safeParse(parsed)
    if (!result.success) {
      console.warn(`[tickets] Invalid stored diagnostics JSON: ${logSafe(truncateLoggedValue(raw))} (${logSafe(result.error.message)})`)
      return null
    }

    const diagnostics = normalizeBlockedErrorDiagnostics(result.data)
    if (!diagnostics) {
      console.warn(`[tickets] Invalid stored diagnostics payload: ${logSafe(truncateLoggedValue(raw))}`)
      return null
    }

    return diagnostics
  } catch (error) {
    const detail = getErrorMessage(error)
    console.warn(`[tickets] Failed to parse stored diagnostics JSON: ${logSafe(truncateLoggedValue(raw))} (${logSafe(detail)})`)
    return null
  }
}

function hydrateErrorOccurrence(row: {
  id: number
  ticketId: number
  occurrenceNumber: number
  blockedFromStatus: string
  errorMessage: string | null
  errorCodes: string | null
  diagnosticDetails: string | null
  occurredAt: string
  resolvedAt: string | null
  resolutionStatus: string | null
  resumedToStatus: string | null
}): TicketErrorOccurrence {
  return {
    id: row.id,
    ticketId: row.ticketId,
    occurrenceNumber: row.occurrenceNumber,
    blockedFromStatus: row.blockedFromStatus,
    errorMessage: row.errorMessage,
    errorCodes: parseJsonArray(row.errorCodes),
    diagnostics: parseDiagnostics(row.diagnosticDetails),
    occurredAt: row.occurredAt,
    resolvedAt: row.resolvedAt,
    resolutionStatus: isValidResolutionStatus(row.resolutionStatus) ? row.resolutionStatus : null,
    resumedToStatus: row.resumedToStatus,
  }
}

export function recordTicketErrorOccurrence(
  ticketRef: string,
  input: {
    blockedFromStatus: string
    errorMessage: string | null
    errorCodes?: string[] | null
    diagnostics?: BlockedErrorDiagnostics | null
    occurredAt?: string
  },
): TicketErrorOccurrence | undefined {
  const context = getTicketContext(ticketRef)
  if (!context) return undefined

  const latestOccurrence = context.projectDb.select({
    occurrenceNumber: ticketErrorOccurrences.occurrenceNumber,
  })
    .from(ticketErrorOccurrences)
    .where(eq(ticketErrorOccurrences.ticketId, context.localTicketId))
    .orderBy(desc(ticketErrorOccurrences.occurrenceNumber))
    .get()

  const inserted = context.projectDb.insert(ticketErrorOccurrences)
    .values({
      ticketId: context.localTicketId,
      occurrenceNumber: (latestOccurrence?.occurrenceNumber ?? 0) + 1,
      blockedFromStatus: input.blockedFromStatus,
      errorMessage: input.errorMessage,
      errorCodes: parseErrorCodes(input.errorCodes),
      diagnosticDetails: serializeDiagnostics(input.diagnostics),
      occurredAt: input.occurredAt ?? new Date().toISOString(),
    })
    .returning()
    .get()

  if (!inserted) {
    throw new Error(`Failed to insert ticket error occurrence for ticket: ${ticketRef}`)
  }

  return hydrateErrorOccurrence(inserted)
}

export function resolveLatestTicketErrorOccurrence(
  ticketRef: string,
  input: {
    resolutionStatus: TicketErrorResolutionStatus
    resumedToStatus: string | null
    resolvedAt?: string
  },
): TicketErrorOccurrence | undefined {
  const context = getTicketContext(ticketRef)
  if (!context) return undefined

  const latestOpenOccurrence = context.projectDb.select({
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
    .where(and(
      eq(ticketErrorOccurrences.ticketId, context.localTicketId),
      isNull(ticketErrorOccurrences.resolvedAt),
    ))
    .orderBy(desc(ticketErrorOccurrences.occurrenceNumber))
    .get()

  if (!latestOpenOccurrence) return undefined

  const resolvedAt = input.resolvedAt ?? new Date().toISOString()
  context.projectDb.update(ticketErrorOccurrences)
    .set({
      resolvedAt,
      resolutionStatus: input.resolutionStatus,
      resumedToStatus: input.resumedToStatus,
    })
    .where(eq(ticketErrorOccurrences.id, latestOpenOccurrence.id))
    .run()

  return hydrateErrorOccurrence({
    ...latestOpenOccurrence,
    resolvedAt,
    resolutionStatus: input.resolutionStatus,
    resumedToStatus: input.resumedToStatus,
  })
}

function recordsEqual(left: Record<string, string> | null, right: Record<string, string> | null): boolean {
  if (!left && !right) return true
  if (!left || !right) return false

  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key) => left[key] === right[key])
}

function assertLockedModelConfigurationMutable(
  ticket: LocalTicketRow,
  patch: Partial<Omit<LocalTicketRow, 'id' | 'projectId' | 'externalId' | 'createdAt'>>,
  allowDraftReplacement = false,
) {
  if (allowDraftReplacement && ticket.status === 'DRAFT') return
  const updatesLockedModels = 'lockedMainImplementer' in patch
    || 'lockedCouncilMembers' in patch
    || 'lockedMainImplementerVariant' in patch
    || 'lockedCouncilMemberVariants' in patch
  if (!updatesLockedModels) return

  const currentMainImplementer = normalizeModelId(ticket.lockedMainImplementer)
  const currentMainImplementerVariant = normalizeModelId(ticket.lockedMainImplementerVariant)
  const currentCouncilMembers = parseLockedCouncilMembers(ticket.lockedCouncilMembers)
  const currentCouncilMemberVariants = parseLockedCouncilMemberVariants(ticket.lockedCouncilMemberVariants)
  const hasLockedConfiguration = currentMainImplementer !== null
    || currentMainImplementerVariant !== null
    || currentCouncilMembers.length > 0
    || currentCouncilMemberVariants !== null
  if (!hasLockedConfiguration) return

  const nextMainImplementer = 'lockedMainImplementer' in patch
    ? normalizeModelId(patch.lockedMainImplementer)
    : currentMainImplementer
  const nextMainImplementerVariant = 'lockedMainImplementerVariant' in patch
    ? normalizeModelId(patch.lockedMainImplementerVariant)
    : currentMainImplementerVariant
  const nextCouncilMembers = 'lockedCouncilMembers' in patch
    ? parseLockedCouncilMembers(patch.lockedCouncilMembers)
    : currentCouncilMembers
  const nextCouncilMemberVariants = 'lockedCouncilMemberVariants' in patch
    ? parseLockedCouncilMemberVariants(patch.lockedCouncilMemberVariants)
    : currentCouncilMemberVariants

  if (currentMainImplementer !== nextMainImplementer) {
    throw new Error(`Ticket model configuration is immutable after start: ${ticket.externalId}`)
  }
  if (currentMainImplementerVariant !== nextMainImplementerVariant) {
    throw new Error(`Ticket model configuration is immutable after start: ${ticket.externalId}`)
  }
  if (!councilMembersEqualOrdered(currentCouncilMembers, nextCouncilMembers)) {
    throw new Error(`Ticket model configuration is immutable after start: ${ticket.externalId}`)
  }
  if (!recordsEqual(currentCouncilMemberVariants, nextCouncilMemberVariants)) {
    throw new Error(`Ticket model configuration is immutable after start: ${ticket.externalId}`)
  }
}

type LocalTicketPatch = Partial<Omit<LocalTicketRow, 'id' | 'projectId' | 'externalId' | 'createdAt'>>

const LOCKED_MANUAL_QA_FIELDS = ['lockedManualQaEnabled', 'lockedManualQaSource'] as const
const LOCKED_AI_QUESTION_FIELDS = [
  'lockedAiQuestionsEnabled',
  'lockedAiQuestionsSource',
  'lockedAiQuestionWindow',
  'lockedAiQuestionWindowSource',
] as const
const LOCKED_UNATTENDED_FIELDS = ['lockedUnattendedEnabled', 'lockedUnattendedSource'] as const
const LOCKED_FAST_TRACK_FIELDS = [
  'lockedFastTrackEnabled',
  'lockedFastTrackSource',
  'lockedFastTrackInterviewEnabled',
  'lockedFastTrackInterviewSource',
] as const
const FAST_TRACK_OVERRIDE_FIELDS = ['fastTrackOverride', 'fastTrackInterviewOverride'] as const

// A locked column is the frozen copy of a cascade: whatever the run started with is
// what it keeps, so rewriting one after start is refused rather than silently applied.
function assertLockedConfigurationMutable(
  ticket: LocalTicketRow,
  patch: LocalTicketPatch,
  fields: readonly (keyof LocalTicketPatch)[],
  label: string,
  allowDraftReplacement = false,
) {
  if (allowDraftReplacement && ticket.status === 'DRAFT') return
  if (ticket.startedAt === null || patch.startedAt === null) return

  for (const field of fields) {
    if (!(field in patch)) continue
    if ((patch[field] ?? null) !== (ticket[field] ?? null)) {
      throw new Error(`Ticket ${label} configuration is immutable after start: ${ticket.externalId}`)
    }
  }
}

function assertLockedGitHookConfigurationMutable(
  ticket: LocalTicketRow,
  patch: Partial<Omit<LocalTicketRow, 'id' | 'projectId' | 'externalId' | 'createdAt'>>,
  allowDraftReplacement = false,
) {
  if (allowDraftReplacement && ticket.status === 'DRAFT') return
  const updatesLock = 'lockedGitHookPolicy' in patch || 'lockedGitHookPolicySource' in patch
  if (!updatesLock || ticket.startedAt === null || patch.startedAt === null) return

  const nextPolicy = 'lockedGitHookPolicy' in patch
    ? patch.lockedGitHookPolicy ?? null
    : ticket.lockedGitHookPolicy
  const nextSource = 'lockedGitHookPolicySource' in patch
    ? patch.lockedGitHookPolicySource ?? null
    : ticket.lockedGitHookPolicySource
  if (nextPolicy !== ticket.lockedGitHookPolicy || nextSource !== ticket.lockedGitHookPolicySource) {
    throw new Error(`Ticket Git hook configuration is immutable after start: ${ticket.externalId}`)
  }
}

async function runGit(projectRoot: string, args: string[]): Promise<void> {
  await runGitMutationOrThrow(projectRoot, args)
}

async function removeTicketFilesystem(projectRoot: string, externalId: string, branchName?: string | null): Promise<void> {
  const worktreesRoot = getProjectWorktreesRoot(projectRoot)
  if (!assertManagedWorktreesRoot(projectRoot, worktreesRoot)) return
  // Removal validates the parent and unlinks final aliases, including dangling ones.
  const worktreePath = resolve(worktreesRoot, externalId)
  let baseBranch: string
  try {
    // Fresh: this decides whether `git branch -D` may run.
    baseBranch = resolveTicketBaseBranch(projectRoot, externalId, { fresh: true })
  } catch {
    // Unsafe/missing ticket metadata must not prevent unlinking its worktree entry.
    baseBranch = detectGitBaseBranch(projectRoot)
  }
  const resolvedBranchName = branchName?.trim() || externalId

  await removeWorktree({
    projectRoot,
    worktreesRoot,
    worktreePath,
    runGit: (args) => runGit(projectRoot, args),
  })

  if (resolvedBranchName !== baseBranch) {
    try {
      assertSafeRefName(resolvedBranchName, 'Ticket branch')
      await runGit(projectRoot, ['branch', '-D', resolvedBranchName])
    } catch {
      // Ignore missing/already-removed branches.
    }
  }
}

export function createTicket(input: {
  projectId: number
  title: string
  description?: string
  priority?: number
  manualQaOverride?: boolean | null
  aiQuestionsOverride?: boolean | null
  aiQuestionWindowOverride?: number | null
  unattendedOverride?: boolean | null
  fastTrackOverride?: boolean | null
  fastTrackInterviewOverride?: boolean | null
}): PublicTicket {
  const parsedInput = CreateTicketInputSchema.safeParse(input)
  if (!parsedInput.success) {
    const issues = parsedInput.error.issues
      .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
      .join('; ')
    throw new Error(`Invalid createTicket input: ${issues}`)
  }

  const validatedInput = parsedInput.data
  const project = getProjectContextById(validatedInput.projectId)
  if (!project) throw new Error('Project not found')

  // Advancing the counter and inserting the row are one step or neither.
  // Apart they drift: an external_id collision after the counter moved burns a
  // number, and a crash between them leaves the counter permanently ahead of
  // the tickets that exist. `createManualQaImprovementTicket` below already
  // does it this way; this is the same sequence.
  return project.projectDb.transaction((tx) => {
    const currentProject = tx.select().from(projects).where(eq(projects.id, project.project.id)).get()
    if (!currentProject) throw new Error('Project not found')
    const newCounter = (currentProject.ticketCounter ?? 0) + 1
    const externalId = `${currentProject.shortname}-${newCounter}`

    tx.update(projects)
      .set({ ticketCounter: newCounter, updatedAt: new Date().toISOString() })
      .where(eq(projects.id, currentProject.id))
      .run()

    const inserted = tx.insert(tickets)
      .values({
        externalId,
        projectId: currentProject.id,
        title: validatedInput.title,
        description: validatedInput.description ?? null,
        priority: validatedInput.priority ?? 3,
        manualQaOverride: validatedInput.manualQaOverride ?? null,
        aiQuestionsOverride: validatedInput.aiQuestionsOverride ?? null,
        aiQuestionWindowOverride: validatedInput.aiQuestionWindowOverride ?? null,
        unattendedOverride: validatedInput.unattendedOverride ?? null,
        fastTrackOverride: validatedInput.fastTrackOverride ?? null,
        fastTrackInterviewOverride: validatedInput.fastTrackInterviewOverride ?? null,
        status: 'DRAFT',
      })
      .returning()
      .get()

    if (!inserted) throw new Error(`Failed to create ticket: ${externalId}`)
    // A rejected filesystem destination must not commit a draft or consume its number.
    writeProjectTicketFile(project.projectRoot, externalId, 'meta/ticket.meta.json', JSON.stringify({
      externalId,
      title: validatedInput.title,
      createdAt: inserted.createdAt,
    }, null, 2))
    const publicTicket = toPublicTicket(validatedInput.projectId, inserted)
    syncTicketRuntimeProjection(publicTicket)
    return publicTicket
  })
}

/**
 * Atomically reserves an improvement origin and creates its Draft ticket.
 * The database mapping is the recovery source of truth if the process exits
 * before ticket-owned origin/evidence files are written.
 */
export function createManualQaImprovementTicket(input: {
  projectId: number
  originId: string
  actionId: string
  title: string
  description: string
  priority?: number
  manualQaEnabled: boolean
}): PublicTicket {
  if (!input.originId.trim() || !input.actionId.trim()) {
    throw new Error('Manual QA improvement creation requires origin and action IDs.')
  }
  const parsedInput = CreateTicketInputSchema.safeParse({
    projectId: input.projectId,
    title: input.title,
    description: input.description,
    priority: input.priority ?? 3,
    manualQaOverride: input.manualQaEnabled,
  })
  if (!parsedInput.success) throw new Error(`Invalid Manual QA improvement ticket: ${parsedInput.error.message}`)
  const project = getProjectContextById(input.projectId)
  if (!project) throw new Error('Project not found')

  const materializeTicketFiles = (row: typeof tickets.$inferSelect): PublicTicket => {
    const metaPath = resolveProjectTicketContainedPath(project.projectRoot, row.externalId, 'meta/ticket.meta.json')
    if (!existsSync(metaPath)) {
      writeProjectTicketFile(project.projectRoot, row.externalId, 'meta/ticket.meta.json', JSON.stringify({
        externalId: row.externalId,
        title: row.title,
        createdAt: row.createdAt,
      }, null, 2))
    }
    const publicTicket = toPublicTicket(input.projectId, row)
    syncTicketRuntimeProjection(publicTicket)
    return publicTicket
  }

  const resolveExisting = (): PublicTicket | null => {
    const mapping = project.projectDb.select().from(manualQaImprovementTickets)
      .where(eq(manualQaImprovementTickets.originId, input.originId)).get()
    if (!mapping) return null
    const row = project.projectDb.select().from(tickets).where(eq(tickets.id, mapping.destinationTicketId)).get()
    if (!row) throw new Error(`Manual QA improvement mapping has no destination ticket: ${input.originId}`)
    return materializeTicketFiles(row)
  }
  const existing = resolveExisting()
  if (existing) return existing

  let created: typeof tickets.$inferSelect
  try {
    created = project.projectDb.transaction((tx) => {
      const currentProject = tx.select().from(projects).where(eq(projects.id, project.project.id)).get()
      if (!currentProject) throw new Error('Project not found while creating Manual QA improvement.')
      const newCounter = (currentProject.ticketCounter ?? 0) + 1
      const externalId = `${currentProject.shortname}-${newCounter}`
      tx.update(projects).set({ ticketCounter: newCounter, updatedAt: new Date().toISOString() })
        .where(eq(projects.id, currentProject.id)).run()
      const inserted = tx.insert(tickets).values({
        externalId,
        projectId: currentProject.id,
        title: parsedInput.data.title,
        description: parsedInput.data.description ?? null,
        priority: parsedInput.data.priority ?? 3,
        manualQaOverride: parsedInput.data.manualQaOverride,
        status: 'DRAFT',
      }).returning().get() ?? null
      if (!inserted) throw new Error(`Failed to create Manual QA improvement ticket: ${externalId}`)
      tx.insert(manualQaImprovementTickets).values({
        originId: input.originId,
        destinationTicketId: inserted.id,
        actionId: input.actionId,
      }).run()
      return inserted
    })
  } catch (error) {
    const raced = resolveExisting()
    if (raced) return raced
    throw error
  }
  return materializeTicketFiles(created)
}

export function updateTicket(ticketRef: string, patch: Partial<Pick<LocalTicketRow, 'title' | 'description' | 'priority' | 'manualQaOverride' | 'aiQuestionsOverride' | 'aiQuestionWindowOverride' | 'unattendedOverride' | 'fastTrackOverride' | 'fastTrackInterviewOverride'>>): PublicTicket | undefined {
  const context = getTicketContext(ticketRef)
  if (!context) return undefined
  if ('manualQaOverride' in patch && context.localTicket.status !== 'DRAFT') {
    throw new Error('Manual QA override can only be changed while the ticket is in DRAFT status.')
  }
  if (('aiQuestionsOverride' in patch || 'aiQuestionWindowOverride' in patch) && context.localTicket.status !== 'DRAFT') {
    throw new Error('AI question overrides can only be changed while the ticket is in DRAFT status.')
  }
  if ('unattendedOverride' in patch && context.localTicket.status !== 'DRAFT') {
    throw new Error('Unattended mode can only be changed while the ticket is in DRAFT status.')
  }
  if (FAST_TRACK_OVERRIDE_FIELDS.some((field) => field in patch) && context.localTicket.status !== 'DRAFT') {
    throw new Error('Fast Track can only be changed while the ticket is in DRAFT status.')
  }
  context.projectDb.update(tickets)
    .set({ ...patch, updatedAt: new Date().toISOString() })
    .where(eq(tickets.id, context.localTicketId))
    .run()
  const updated = context.projectDb.select().from(tickets).where(eq(tickets.id, context.localTicketId)).get()
  if (!updated) {
    throw new Error(`Ticket not found after update: ${ticketRef}`)
  }
  const publicTicket = toPublicTicket(context.projectId, updated)
  syncTicketRuntimeProjection(publicTicket)
  return publicTicket
}

export function patchTicket(
  ticketRef: string,
  patch: Partial<Omit<LocalTicketRow, 'id' | 'projectId' | 'externalId' | 'createdAt'>>,
): PublicTicket | undefined {
  const context = getTicketContext(ticketRef)
  if (!context) return undefined

  const previousStatus = context.localTicket.status
  if (
    'manualQaOverride' in patch
    && context.localTicket.status !== 'DRAFT'
    && patch.manualQaOverride !== context.localTicket.manualQaOverride
  ) {
    throw new Error('Manual QA override can only be changed while the ticket is in DRAFT status.')
  }
  if (
    context.localTicket.status !== 'DRAFT'
    && (
      ('aiQuestionsOverride' in patch && patch.aiQuestionsOverride !== context.localTicket.aiQuestionsOverride)
      || ('aiQuestionWindowOverride' in patch && patch.aiQuestionWindowOverride !== context.localTicket.aiQuestionWindowOverride)
    )
  ) {
    throw new Error('AI question overrides can only be changed while the ticket is in DRAFT status.')
  }
  if (
    'unattendedOverride' in patch
    && context.localTicket.status !== 'DRAFT'
    && patch.unattendedOverride !== context.localTicket.unattendedOverride
  ) {
    throw new Error('Unattended mode can only be changed while the ticket is in DRAFT status.')
  }
  if (
    context.localTicket.status !== 'DRAFT'
    && FAST_TRACK_OVERRIDE_FIELDS.some((field) => field in patch && patch[field] !== context.localTicket[field])
  ) {
    throw new Error('Fast Track can only be changed while the ticket is in DRAFT status.')
  }
  assertLockedModelConfigurationMutable(context.localTicket, patch)
  assertLockedConfigurationMutable(context.localTicket, patch, LOCKED_MANUAL_QA_FIELDS, 'Manual QA')
  assertLockedConfigurationMutable(context.localTicket, patch, LOCKED_AI_QUESTION_FIELDS, 'AI question')
  assertLockedConfigurationMutable(context.localTicket, patch, LOCKED_UNATTENDED_FIELDS, 'unattended mode')
  assertLockedConfigurationMutable(context.localTicket, patch, LOCKED_FAST_TRACK_FIELDS, 'Fast Track')
  assertLockedGitHookConfigurationMutable(context.localTicket, patch)
  const statusChanged = typeof patch.status === 'string' && patch.status !== previousStatus

  // One transaction: a status change and its history row land together or not at all.
  // Phase-run boundaries come from that history, so a status without its row misfiles logs.
  const updated = context.projectDb.transaction((tx) => {
    tx.update(tickets)
      .set({
        ...patch,
        workflowRevision: statusChanged
          ? context.localTicket.workflowRevision + 1
          : context.localTicket.workflowRevision,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(tickets.id, context.localTicketId))
      .run()

    const updatedRow = tx.select().from(tickets).where(eq(tickets.id, context.localTicketId)).get()
    if (!updatedRow) {
      throw new Error(`Ticket not found after patch: ${ticketRef}`)
    }

    if (statusChanged) {
      tx.insert(ticketStatusHistory)
        .values({
          ticketId: context.localTicketId,
          previousStatus,
          newStatus: patch.status!,
          reason: typeof patch.errorMessage === 'string' ? patch.errorMessage : null,
        })
        .run()
    }
    return updatedRow
  })

  const publicTicket = toPublicTicket(context.projectId, updated)
  syncTicketRuntimeProjection(publicTicket)
  return publicTicket
}

export function lockTicketStartConfiguration(
  ticketRef: string,
  input: {
    branchName: string | null
    startedAt: string
    lockedMainImplementer: string
    lockedMainImplementerVariant?: string | null
    lockedCouncilMembers: string[]
    lockedCouncilMemberVariants?: Record<string, string> | null
    lockedInterviewQuestions: number
    lockedCoverageFollowUpBudgetPercent: number
    lockedMaxCoveragePasses: number
    lockedMaxPrdCoveragePasses: number
    lockedMaxBeadsCoveragePasses: number
    lockedStructuredRetryCount: number
    lockedManualQaEnabled?: boolean
    lockedManualQaSource?: 'profile' | 'project' | 'ticket'
    lockedAiQuestionsEnabled?: boolean
    lockedAiQuestionsSource?: 'profile' | 'project' | 'ticket'
    lockedAiQuestionWindow?: number
    lockedAiQuestionWindowSource?: 'profile' | 'project' | 'ticket'
    lockedUnattendedEnabled?: boolean
    lockedUnattendedSource?: 'profile' | 'project' | 'ticket'
    lockedFastTrackEnabled?: boolean
    lockedFastTrackSource?: 'profile' | 'project' | 'ticket'
    lockedFastTrackInterviewEnabled?: boolean
    lockedFastTrackInterviewSource?: 'profile' | 'project' | 'ticket'
    lockedGitHookPolicy?: GitHookPolicy
    lockedGitHookPolicySource?: 'profile' | 'project'
  },
): PublicTicket | undefined {
  const context = getTicketContext(ticketRef)
  if (!context) return undefined

  const lockedMainImplementer = normalizeModelId(input.lockedMainImplementer)
  const lockedCouncilMembers = normalizeModelList(input.lockedCouncilMembers)

  if (!lockedMainImplementer) {
    throw new Error('Locked main implementer is required.')
  }
  if (lockedCouncilMembers.length === 0) {
    throw new Error('Locked council members are required.')
  }
  const replaceExisting = context.localTicket.status === 'DRAFT'

  const lockedCouncilMembersRaw = JSON.stringify(lockedCouncilMembers)
  const lockedCouncilMemberVariantsRaw = input.lockedCouncilMemberVariants
    ? JSON.stringify(input.lockedCouncilMemberVariants)
    : null
  assertLockedModelConfigurationMutable(context.localTicket, {
    lockedMainImplementer,
    lockedMainImplementerVariant: input.lockedMainImplementerVariant ?? null,
    lockedCouncilMembers: lockedCouncilMembersRaw,
    lockedCouncilMemberVariants: lockedCouncilMemberVariantsRaw,
  }, replaceExisting)
  assertLockedConfigurationMutable(context.localTicket, {
    lockedManualQaEnabled: input.lockedManualQaEnabled ?? false,
    lockedManualQaSource: input.lockedManualQaSource ?? 'profile',
  }, LOCKED_MANUAL_QA_FIELDS, 'Manual QA', replaceExisting)
  assertLockedConfigurationMutable(context.localTicket, {
    lockedAiQuestionsEnabled: input.lockedAiQuestionsEnabled ?? false,
    lockedAiQuestionsSource: input.lockedAiQuestionsSource ?? 'profile',
    lockedAiQuestionWindow: input.lockedAiQuestionWindow ?? AI_QUESTION_WINDOW_DEFAULT_MS,
    lockedAiQuestionWindowSource: input.lockedAiQuestionWindowSource ?? 'profile',
  }, LOCKED_AI_QUESTION_FIELDS, 'AI question', replaceExisting)
  assertLockedConfigurationMutable(context.localTicket, {
    lockedUnattendedEnabled: input.lockedUnattendedEnabled ?? false,
    lockedUnattendedSource: input.lockedUnattendedSource ?? 'profile',
  }, LOCKED_UNATTENDED_FIELDS, 'unattended mode', replaceExisting)
  assertLockedConfigurationMutable(context.localTicket, {
    lockedFastTrackEnabled: input.lockedFastTrackEnabled ?? false,
    lockedFastTrackSource: input.lockedFastTrackSource ?? 'profile',
    lockedFastTrackInterviewEnabled: input.lockedFastTrackInterviewEnabled ?? false,
    lockedFastTrackInterviewSource: input.lockedFastTrackInterviewSource ?? 'profile',
  }, LOCKED_FAST_TRACK_FIELDS, 'Fast Track', replaceExisting)
  assertLockedGitHookConfigurationMutable(context.localTicket, {
    lockedGitHookPolicy: input.lockedGitHookPolicy ?? DEFAULT_GIT_HOOK_POLICY,
    lockedGitHookPolicySource: input.lockedGitHookPolicySource ?? 'profile',
  }, replaceExisting)

  const existingMainImplementer = normalizeModelId(context.localTicket.lockedMainImplementer)
  const existingCouncilMembers = parseLockedCouncilMembers(context.localTicket.lockedCouncilMembers)
  const sameModelSelection = existingMainImplementer === lockedMainImplementer
    && councilMembersEqualOrdered(existingCouncilMembers, lockedCouncilMembers)
  const startedAt = replaceExisting && sameModelSelection && context.localTicket.startedAt
    ? context.localTicket.startedAt
    : input.startedAt
  const meta = prepareTicketModelSelectionLock(context.projectRoot, context.externalId, {
    startedAt,
    lockedMainImplementer,
    lockedCouncilMembers,
  }, replaceExisting)

  const updated = context.projectDb.transaction((tx) => {
    tx.update(tickets)
      .set({
        branchName: input.branchName,
        lockedMainImplementer,
        lockedMainImplementerVariant: input.lockedMainImplementerVariant ?? null,
        lockedCouncilMembers: lockedCouncilMembersRaw,
        lockedCouncilMemberVariants: lockedCouncilMemberVariantsRaw,
        lockedInterviewQuestions: input.lockedInterviewQuestions,
        lockedCoverageFollowUpBudgetPercent: input.lockedCoverageFollowUpBudgetPercent,
        lockedMaxCoveragePasses: input.lockedMaxCoveragePasses,
        lockedMaxPrdCoveragePasses: input.lockedMaxPrdCoveragePasses,
        lockedMaxBeadsCoveragePasses: input.lockedMaxBeadsCoveragePasses,
        lockedStructuredRetryCount: input.lockedStructuredRetryCount,
        lockedManualQaEnabled: input.lockedManualQaEnabled ?? false,
        lockedManualQaSource: input.lockedManualQaSource ?? 'profile',
        lockedAiQuestionsEnabled: input.lockedAiQuestionsEnabled ?? false,
        lockedAiQuestionsSource: input.lockedAiQuestionsSource ?? 'profile',
        lockedAiQuestionWindow: input.lockedAiQuestionWindow ?? AI_QUESTION_WINDOW_DEFAULT_MS,
        lockedAiQuestionWindowSource: input.lockedAiQuestionWindowSource ?? 'profile',
        lockedUnattendedEnabled: input.lockedUnattendedEnabled ?? false,
        lockedUnattendedSource: input.lockedUnattendedSource ?? 'profile',
        lockedFastTrackEnabled: input.lockedFastTrackEnabled ?? false,
        lockedFastTrackSource: input.lockedFastTrackSource ?? 'profile',
        lockedFastTrackInterviewEnabled: input.lockedFastTrackInterviewEnabled ?? false,
        lockedFastTrackInterviewSource: input.lockedFastTrackInterviewSource ?? 'profile',
        lockedGitHookPolicy: input.lockedGitHookPolicy ?? DEFAULT_GIT_HOOK_POLICY,
        lockedGitHookPolicySource: input.lockedGitHookPolicySource ?? 'profile',
        startedAt: meta.startedAt ?? startedAt,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(tickets.id, context.localTicketId))
      .run()

    const updatedRow = tx.select().from(tickets).where(eq(tickets.id, context.localTicketId)).get()
    if (!updatedRow) {
      throw new Error(`Ticket not found after locking start configuration: ${ticketRef}`)
    }
    return updatedRow
  })

  // The DB is authoritative. A crash after this commit can be replaced on the
  // next start while the ticket is still DRAFT.
  writeTicketMeta(context.projectRoot, context.externalId, meta)
  return toPublicTicket(context.projectId, updated)
}

export function rollbackTicketStartConfiguration(ticketRef: string): PublicTicket | undefined {
  const context = getTicketContext(ticketRef)
  if (!context || context.localTicket.status !== 'DRAFT') return undefined

  const updated = context.projectDb.transaction((tx) => {
    const current = tx.select().from(tickets).where(eq(tickets.id, context.localTicketId)).get()
    if (!current || current.status !== 'DRAFT') return undefined

    tx.update(tickets)
      .set({
        status: 'DRAFT',
        xstateSnapshot: null,
        errorMessage: null,
        branchName: null,
        startedAt: null,
        lockedMainImplementer: null,
        lockedMainImplementerVariant: null,
        lockedCouncilMembers: null,
        lockedCouncilMemberVariants: null,
        lockedInterviewQuestions: null,
        lockedCoverageFollowUpBudgetPercent: null,
        lockedMaxCoveragePasses: null,
        lockedMaxPrdCoveragePasses: null,
        lockedMaxBeadsCoveragePasses: null,
        lockedStructuredRetryCount: null,
        lockedManualQaEnabled: null,
        lockedManualQaSource: null,
        lockedAiQuestionsEnabled: null,
        lockedAiQuestionsSource: null,
        lockedAiQuestionWindow: null,
        lockedAiQuestionWindowSource: null,
        lockedUnattendedEnabled: null,
        lockedUnattendedSource: null,
        lockedFastTrackEnabled: null,
        lockedFastTrackSource: null,
        lockedFastTrackInterviewEnabled: null,
        lockedFastTrackInterviewSource: null,
        lockedGitHookPolicy: null,
        lockedGitHookPolicySource: null,
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(tickets.id, context.localTicketId), eq(tickets.status, 'DRAFT')))
      .run()

    const restored = tx.select().from(tickets).where(eq(tickets.id, context.localTicketId)).get()
    if (!restored || restored.status !== 'DRAFT') {
      throw new Error(`Ticket ${ticketRef} is not in DRAFT status during start rollback`)
    }
    return restored
  })
  if (!updated) return undefined

  // A file write after commit cannot leave SQLite locked when metadata storage fails.
  clearTicketModelSelectionLock(context.projectRoot, context.externalId)

  const publicTicket = toPublicTicket(context.projectId, updated)
  syncTicketRuntimeProjection(publicTicket)
  return publicTicket
}

export async function deleteTicket(ticketRef: string): Promise<boolean> {
  const context = getTicketContext(ticketRef)
  if (!context) return false

  const { localTicketId, projectDb, projectRoot, externalId } = context
  const branchName = context.localTicket.branchName

  projectDb.transaction((tx) => {
    tx.delete(phaseArtifacts).where(eq(phaseArtifacts.ticketId, localTicketId)).run()
    tx.delete(opencodeSessions).where(eq(opencodeSessions.ticketId, localTicketId)).run()
    tx.delete(ticketPhaseAttempts).where(eq(ticketPhaseAttempts.ticketId, localTicketId)).run()
    tx.delete(ticketErrorOccurrences).where(eq(ticketErrorOccurrences.ticketId, localTicketId)).run()
    tx.delete(ticketStatusHistory).where(eq(ticketStatusHistory.ticketId, localTicketId)).run()
    tx.delete(tickets).where(eq(tickets.id, localTicketId)).run()
  })

  queueAssistantSessionCleanup({ ticketId: ticketRef })

  // Filesystem removal happens after DB transaction succeeds.
  // If it fails, the DB is the source of truth and the orphaned
  // filesystem can be cleaned up later.
  try {
    await removeTicketFilesystem(projectRoot, externalId, branchName)
  } catch (err) {
    console.warn(`[ticketMutations] Filesystem cleanup failed for ${logSafe(ticketRef)} after DB deletion:`, logSafeError(err))
  }

  return true
}

export async function cleanupCanceledTicketData(
  ticketRef: string,
  opts: { deleteContent?: boolean; deleteLog?: boolean },
): Promise<boolean> {
  const context = getTicketContext(ticketRef)
  if (!context) return false

  const { localTicketId, projectDb, projectRoot, externalId } = context
  const branchName = context.localTicket.branchName

  if (opts.deleteContent) {
    await removeTicketFilesystem(projectRoot, externalId, branchName)
    projectDb.transaction((tx) => {
      tx.delete(phaseArtifacts).where(eq(phaseArtifacts.ticketId, localTicketId)).run()
      tx.delete(opencodeSessions).where(eq(opencodeSessions.ticketId, localTicketId)).run()
    })
  } else if (opts.deleteLog) {
    for (const relativePath of [
      'runtime/execution-log.jsonl',
      'runtime/execution-log.debug.jsonl',
      'runtime/execution-log.ai.jsonl',
    ]) {
      const logPath = resolveProjectTicketContainedPath(projectRoot, externalId, relativePath, 'remove')
      rmSync(logPath, { force: true })
    }
  }
  if (opts.deleteContent || opts.deleteLog) queueAssistantSessionCleanup({ ticketId: ticketRef })

  return true
}
