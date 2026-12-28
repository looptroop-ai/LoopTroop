import { sql } from 'drizzle-orm'
import { sqliteTable, text, integer, real, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { PROFILE_DEFAULTS } from './defaults'

export const profiles = sqliteTable('profiles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  mainImplementer: text('main_implementer'),
  mainImplementerVariant: text('main_implementer_variant'),
  chatModel: text('chat_model'),
  chatModelVariant: text('chat_model_variant'),
  saveChatSessions: integer('save_chat_sessions', { mode: 'boolean' }).notNull().default(PROFILE_DEFAULTS.saveChatSessions),
  councilMembers: text('council_members'), // JSON array of model IDs
  councilMemberVariants: text('council_member_variants'), // JSON map: { "provider/model": "variant" }
  manualQaEnabled: integer('manual_qa_enabled', { mode: 'boolean' }).notNull().default(PROFILE_DEFAULTS.manualQaEnabled),
  aiQuestionsEnabled: integer('ai_questions_enabled', { mode: 'boolean' }).notNull().default(PROFILE_DEFAULTS.aiQuestionsEnabled),
  aiQuestionWindow: integer('ai_question_window').default(PROFILE_DEFAULTS.aiQuestionWindow),
  unattendedEnabled: integer('unattended_enabled', { mode: 'boolean' }).notNull().default(PROFILE_DEFAULTS.unattendedEnabled),
  fastTrackEnabled: integer('fast_track_enabled', { mode: 'boolean' }).notNull().default(PROFILE_DEFAULTS.fastTrackEnabled),
  fastTrackInterviewEnabled: integer('fast_track_interview_enabled', { mode: 'boolean' }).notNull().default(PROFILE_DEFAULTS.fastTrackInterviewEnabled),
  gitHookPolicy: text('git_hook_policy').notNull().default(PROFILE_DEFAULTS.gitHookPolicy),
  ignoreMode: text('ignore_mode').notNull().default(PROFILE_DEFAULTS.ignoreMode),
  minCouncilQuorum: integer('min_council_quorum').default(PROFILE_DEFAULTS.minCouncilQuorum),
  perIterationTimeout: integer('per_iteration_timeout').default(PROFILE_DEFAULTS.perIterationTimeout),
  executionSetupTimeout: integer('execution_setup_timeout').default(PROFILE_DEFAULTS.executionSetupTimeout),
  councilResponseTimeout: integer('council_response_timeout').default(PROFILE_DEFAULTS.councilResponseTimeout),
  interviewQuestions: integer('interview_questions').default(PROFILE_DEFAULTS.interviewQuestions),
  coverageFollowUpBudgetPercent: integer('coverage_follow_up_budget_percent').default(PROFILE_DEFAULTS.coverageFollowUpBudgetPercent),
  maxCoveragePasses: integer('max_coverage_passes').default(PROFILE_DEFAULTS.maxCoveragePasses),
  maxPrdCoveragePasses: integer('max_prd_coverage_passes').default(PROFILE_DEFAULTS.maxPrdCoveragePasses),
  maxBeadsCoveragePasses: integer('max_beads_coverage_passes').default(PROFILE_DEFAULTS.maxBeadsCoveragePasses),
  structuredRetryCount: integer('structured_retry_count').default(PROFILE_DEFAULTS.structuredRetryCount),
  maxIterations: integer('max_iterations').default(PROFILE_DEFAULTS.maxIterations),
  opencodeRetryLimit: integer('opencode_retry_limit').default(PROFILE_DEFAULTS.opencodeRetryLimit),
  opencodeRetryDelay: integer('opencode_retry_delay').default(PROFILE_DEFAULTS.opencodeRetryDelay),
  opencodeSteps: integer('opencode_steps').default(PROFILE_DEFAULTS.opencodeSteps),
  toolInputMaxChars: integer('tool_input_max_chars').default(PROFILE_DEFAULTS.toolInputMaxChars),
  toolOutputMaxChars: integer('tool_output_max_chars').default(PROFILE_DEFAULTS.toolOutputMaxChars),
  toolErrorMaxChars: integer('tool_error_max_chars').default(PROFILE_DEFAULTS.toolErrorMaxChars),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const appMeta = sqliteTable('app_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const attachedProjects = sqliteTable('attached_projects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  folderPath: text('folder_path').notNull().unique(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const projects = sqliteTable('projects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  shortname: text('shortname').notNull(),
  icon: text('icon').default('📁'),
  color: text('color').default('#3b82f6'),
  folderPath: text('folder_path').notNull(),
  profileId: integer('profile_id'),
  councilMembers: text('council_members'), // JSON array, nullable override
  manualQaOverride: integer('manual_qa_override', { mode: 'boolean' }),
  aiQuestionsOverride: integer('ai_questions_override', { mode: 'boolean' }),
  aiQuestionWindowOverride: integer('ai_question_window_override'),
  unattendedOverride: integer('unattended_override', { mode: 'boolean' }),
  fastTrackOverride: integer('fast_track_override', { mode: 'boolean' }),
  fastTrackInterviewOverride: integer('fast_track_interview_override', { mode: 'boolean' }),
  gitHookPolicy: text('git_hook_policy'),
  maxIterations: integer('max_iterations'),
  perIterationTimeout: integer('per_iteration_timeout'),
  executionSetupTimeout: integer('execution_setup_timeout'),
  councilResponseTimeout: integer('council_response_timeout'),
  minCouncilQuorum: integer('min_council_quorum'),
  interviewQuestions: integer('interview_questions'),
  ignoreMode: text('ignore_mode'),
  ticketCounter: integer('ticket_counter').default(0),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const tickets = sqliteTable('tickets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  externalId: text('external_id').notNull().unique(),
  projectId: integer('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description'),
  priority: integer('priority').default(3),
  status: text('status').notNull().default('DRAFT'),
  xstateSnapshot: text('xstate_snapshot'), // JSON serialized XState snapshot
  branchName: text('branch_name'),
  currentBead: integer('current_bead'),
  totalBeads: integer('total_beads'),
  percentComplete: real('percent_complete'),
  errorMessage: text('error_message'),
  // Why the operator canceled. A ticket-row column rather than a phase artifact
  // on purpose: `cleanupCanceledTicketData({ deleteContent: true })` deletes every
  // phase artifact for the ticket, so the one surface this feature exists for is
  // exactly the one that would wipe its own reason.
  cancelReason: text('cancel_reason'),
  manualQaOverride: integer('manual_qa_override', { mode: 'boolean' }),
  aiQuestionsOverride: integer('ai_questions_override', { mode: 'boolean' }),
  aiQuestionWindowOverride: integer('ai_question_window_override'),
  unattendedOverride: integer('unattended_override', { mode: 'boolean' }),
  fastTrackOverride: integer('fast_track_override', { mode: 'boolean' }),
  fastTrackInterviewOverride: integer('fast_track_interview_override', { mode: 'boolean' }),
  lockedMainImplementer: text('locked_main_implementer'),
  lockedMainImplementerVariant: text('locked_main_implementer_variant'),
  lockedCouncilMembers: text('locked_council_members'), // JSON array of model IDs, frozen at start
  lockedCouncilMemberVariants: text('locked_council_member_variants'), // JSON map frozen at start
  lockedInterviewQuestions: integer('locked_interview_questions'),
  lockedCoverageFollowUpBudgetPercent: integer('locked_coverage_follow_up_budget_percent'),
  lockedMaxCoveragePasses: integer('locked_max_coverage_passes'),
  lockedMaxPrdCoveragePasses: integer('locked_max_prd_coverage_passes'),
  lockedMaxBeadsCoveragePasses: integer('locked_max_beads_coverage_passes'),
  lockedStructuredRetryCount: integer('locked_structured_retry_count'),
  lockedManualQaEnabled: integer('locked_manual_qa_enabled', { mode: 'boolean' }),
  lockedManualQaSource: text('locked_manual_qa_source'),
  lockedAiQuestionsEnabled: integer('locked_ai_questions_enabled', { mode: 'boolean' }),
  lockedAiQuestionsSource: text('locked_ai_questions_source'),
  lockedAiQuestionWindow: integer('locked_ai_question_window'),
  lockedAiQuestionWindowSource: text('locked_ai_question_window_source'),
  lockedUnattendedEnabled: integer('locked_unattended_enabled', { mode: 'boolean' }),
  lockedUnattendedSource: text('locked_unattended_source'),
  lockedFastTrackEnabled: integer('locked_fast_track_enabled', { mode: 'boolean' }),
  lockedFastTrackSource: text('locked_fast_track_source'),
  lockedFastTrackInterviewEnabled: integer('locked_fast_track_interview_enabled', { mode: 'boolean' }),
  lockedFastTrackInterviewSource: text('locked_fast_track_interview_source'),
  lockedGitHookPolicy: text('locked_git_hook_policy'),
  lockedGitHookPolicySource: text('locked_git_hook_policy_source'),
  workflowRevision: integer('workflow_revision').notNull().default(0),
  startedAt: text('started_at'),
  plannedDate: text('planned_date'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const phaseArtifacts = sqliteTable('phase_artifacts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticketId: integer('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  phase: text('phase').notNull(),
  phaseAttempt: integer('phase_attempt').notNull().default(1),
  artifactType: text('artifact_type'),
  content: text('content').notNull(), // JSON stringified artifact
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  uniqueIndex('idx_phase_artifacts_ticket_skip_receipt')
    .on(table.ticketId, sql`CASE WHEN json_valid(${table.content}) THEN json_extract(${table.content}, '$.receipt_id') END`)
    .where(sql`${table.artifactType} GLOB 'skip_receipt:*'`),
])

export const manualQaOperations = sqliteTable('manual_qa_operations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticketId: integer('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  actionId: text('action_id').notNull(),
  version: integer('version').notNull(),
  checklistHash: text('checklist_hash').notNull(),
  draftRevision: integer('draft_revision').notNull(),
  state: text('state').notNull().default('staged'),
  payload: text('payload').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const manualQaImprovementTickets = sqliteTable('manual_qa_improvement_tickets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  originId: text('origin_id').notNull().unique(),
  destinationTicketId: integer('destination_ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  actionId: text('action_id').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const ticketPhaseAttempts = sqliteTable('ticket_phase_attempts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticketId: integer('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  phase: text('phase').notNull(),
  attemptNumber: integer('attempt_number').notNull(),
  state: text('state').notNull().default('active'),
  archivedReason: text('archived_reason'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  archivedAt: text('archived_at'),
})

export const opencodeSessions = sqliteTable('opencode_sessions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: text('session_id').notNull(),
  ticketId: integer('ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
  phase: text('phase').notNull(),
  phaseAttempt: integer('phase_attempt').default(1),
  memberId: text('member_id'), // council member model ID
  beadId: text('bead_id'),
  iteration: integer('iteration'),
  step: text('step'), // optional sub-step when a phase owns multiple sessions
  state: text('state').notNull().default('active'), // active, completed, abandoned
  lastEventId: text('last_event_id'),
  lastEventAt: text('last_event_at'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const ticketStatusHistory = sqliteTable('ticket_status_history', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticketId: integer('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  previousStatus: text('previous_status'),
  newStatus: text('new_status').notNull(),
  reason: text('reason'),
  changedAt: text('changed_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const ticketErrorOccurrences = sqliteTable('ticket_error_occurrences', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticketId: integer('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  occurrenceNumber: integer('occurrence_number').notNull(),
  blockedFromStatus: text('blocked_from_status').notNull(),
  errorMessage: text('error_message'),
  errorCodes: text('error_codes'),
  diagnosticDetails: text('diagnostic_details'),
  occurredAt: text('occurred_at').notNull().$defaultFn(() => new Date().toISOString()),
  resolvedAt: text('resolved_at'),
  resolutionStatus: text('resolution_status'),
  resumedToStatus: text('resumed_to_status'),
})

/**
 * The one ticket-scoped claim that says an interview answer batch is being
 * processed right now.
 *
 * In the project database rather than in daemon memory because the point is to
 * exclude a *second process*: two daemons opened on one project share nothing
 * but these files, and an in-memory `Set` let both accept the same batch. The
 * ticket id is the primary key, so the exclusion is the table's own constraint
 * rather than something the reader has to get right.
 *
 * `token` identifies the acquisition, not the ticket: a claim that expired and
 * was taken by someone else must not be released by whoever held it before —
 * the same rule `server/io/fileLock.ts` follows, for the same reason.
 *
 * `expires_at` is what makes a crash recoverable. A daemon that dies holding a
 * claim leaves the row behind, and nothing would ever release it; a claim past
 * its expiry is available again, so the ticket recovers on its own rather than
 * needing the row deleted by hand.
 */
export const interviewBatchClaims = sqliteTable('interview_batch_claims', {
  ticketId: integer('ticket_id').primaryKey().references(() => tickets.id, { onDelete: 'cascade' }),
  token: text('token').notNull(),
  claimedAt: text('claimed_at').notNull(),
  expiresAt: text('expires_at').notNull(),
})

/**
 * One row per stretch a ticket spent waiting on a person to answer a question.
 *
 * A question stops the model mid-status, so nothing in `ticket_status_history`
 * records it — the ticket sits in CODING the whole time. Without these rows a
 * five-minute wait is billed as five minutes of coding, which inflates the
 * ticket's active duration and, worse, poisons the bead samples the ETA is
 * trained on. Opened when the first question on a ticket arrives and closed when
 * the last one is resolved, so overlapping waits are one interval, not two.
 */
export const questionWaits = sqliteTable('question_waits', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticketId: integer('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  startedAt: text('started_at').notNull(),
  /**
   * Null while the ticket is still waiting.
   *
   * The row is written when the wait *starts* rather than assembled once it
   * ends. That is what makes a wait in progress count as waiting — otherwise a
   * question open right now reads as coding time until somebody answers it —
   * and what lets one survive a daemon restart, which previously dropped
   * everything before the restart on the floor. Null reads as "up to now".
   */
  endedAt: text('ended_at'),
})

// One row per completed bead. Powers deterministic throughput/ETA forecasting and is the
// forward-compatible foundation for the future Cost Management feature (token/cost columns are
// reserved but intentionally left unset by the ETA feature).
export const beadExecutionMetrics = sqliteTable('bead_execution_metrics', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticketId: integer('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  beadId: text('bead_id').notNull(),
  sizeBucket: text('size_bucket').notNull(), // 'S' | 'M' | 'L' by total bead count
  effortTier: text('effort_tier').notNull(), // implementer reasoning variant (e.g. 'medium')
  iterations: integer('iterations').notNull().default(1), // attempts including retries
  activeDurationMs: integer('active_duration_ms').notNull(), // bead completion time, excluding non-CODING waits
  wallClockMs: integer('wall_clock_ms'), // completedAt - startedAt (diagnostic)
  completedAt: text('completed_at').notNull(),
  schemaVersion: integer('schema_version').notNull().default(1),
  // Reserved for Cost Management (not populated by the ETA feature):
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  costUsd: real('cost_usd'),
})

// One idempotent row per completed OpenCode assistant message. These rows are
// intentionally forward-only: prompt completion records new activity, but
// project initialization never backfills historical OpenCode sessions.
export const ticketAiTurnMetrics = sqliteTable('ticket_ai_turn_metrics', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ticketId: integer('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  phase: text('phase').notNull(),
  phaseAttempt: integer('phase_attempt').notNull().default(1),
  sessionId: text('session_id').notNull(),
  assistantMessageId: text('assistant_message_id').notNull(),
  modelId: text('model_id').notNull(),
  variant: text('variant'),
  agent: text('agent'),
  finishReason: text('finish_reason'),
  startedAt: text('started_at'),
  completedAt: text('completed_at'),
  durationMs: integer('duration_ms'),
  costUsd: real('cost_usd'),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  reasoningTokens: integer('reasoning_tokens'),
  cacheReadTokens: integer('cache_read_tokens'),
  cacheWriteTokens: integer('cache_write_tokens'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString()),
  schemaVersion: integer('schema_version').notNull().default(1),
})
