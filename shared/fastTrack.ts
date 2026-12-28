/**
 * Fast Track: a short workflow with no council voting and no PRD.
 *
 * The main implementer asks at most a few questions (or none) and writes the bead
 * plan directly. Resolved ticket, then project, then configuration, and frozen at
 * ticket start.
 */
import type { SettingSource } from './aiQuestions'
import { resolveFlagSetting } from './unattended'
import type { WorkflowPhaseId } from './workflowMeta'

export const FAST_TRACK_MAX_INTERVIEW_QUESTIONS = 5

export function resolveFastTrackSetting(
  ticketOverride: boolean | null | undefined,
  projectOverride: boolean | null | undefined,
  globalEnabled: boolean | null | undefined,
): { enabled: boolean; source: SettingSource } {
  return resolveFlagSetting(ticketOverride, projectOverride, globalEnabled, false)
}

/**
 * Whether a Fast Track ticket asks questions before planning. Unattended mode
 * would skip them all and no PRD would fill them in, so it turns them off.
 */
export function resolveFastTrackInterviewSetting(
  ticketOverride: boolean | null | undefined,
  projectOverride: boolean | null | undefined,
  globalEnabled: boolean | null | undefined,
  unattended: { enabled: boolean; source: SettingSource },
): { enabled: boolean; source: SettingSource } {
  if (unattended.enabled) return { enabled: false, source: unattended.source }
  return resolveFlagSetting(ticketOverride, projectOverride, globalEnabled, true)
}

const NEVER_IN_FAST_TRACK: ReadonlySet<string> = new Set<WorkflowPhaseId>([
  'COUNCIL_DELIBERATING',
  'COUNCIL_VOTING_INTERVIEW',
  'VERIFYING_INTERVIEW_COVERAGE',
  'WAITING_INTERVIEW_APPROVAL',
  'DRAFTING_PRD',
  'COUNCIL_VOTING_PRD',
  'REFINING_PRD',
  'VERIFYING_PRD_COVERAGE',
  'WAITING_PRD_APPROVAL',
  'COUNCIL_VOTING_BEADS',
  'REFINING_BEADS',
  'VERIFYING_BEADS_COVERAGE',
  'EXPANDING_BEADS',
  'GENERATING_QA_CHECKLIST',
  'WAITING_MANUAL_QA',
])

const FAST_TRACK_INTERVIEW_PHASES: ReadonlySet<string> = new Set<WorkflowPhaseId>([
  'COMPILING_INTERVIEW',
  'WAITING_INTERVIEW_ANSWERS',
])

/** Whether a ticket's workflow never visits a status, so no screen should list it. */
export function isPhaseSkippedByFastTrack(
  phaseId: string,
  ticket: { effectiveFastTrackEnabled?: boolean; effectiveFastTrackInterviewEnabled?: boolean },
): boolean {
  if (!ticket.effectiveFastTrackEnabled) return false
  return NEVER_IN_FAST_TRACK.has(phaseId)
    || (ticket.effectiveFastTrackInterviewEnabled === false && FAST_TRACK_INTERVIEW_PHASES.has(phaseId))
}
