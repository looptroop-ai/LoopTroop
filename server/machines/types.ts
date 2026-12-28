import type { BlockedErrorDiagnostics } from "@shared/errorDiagnostics";

/** Which level of the profile → project → ticket cascade a locked setting came from. */
export type SettingSource = "profile" | "project" | "ticket";

export type ManualQaConfigurationSource = SettingSource;

/** Source columns are plain text, so anything unrecognised reads as "not locked". */
export function normalizeSettingSource(
  value: string | null | undefined,
): SettingSource | null {
  return value === "profile" || value === "project" || value === "ticket"
    ? value
    : null;
}

export interface TicketContext {
  ticketId: string;
  projectId: number;
  externalId: string;
  title: string;
  status: string;
  lockedMainImplementer: string | null;
  lockedMainImplementerVariant: string | null;
  lockedCouncilMembers: string[] | null;
  lockedCouncilMemberVariants: Record<string, string> | null;
  lockedInterviewQuestions: number | null;
  lockedCoverageFollowUpBudgetPercent: number | null;
  lockedMaxCoveragePasses: number | null;
  lockedMaxPrdCoveragePasses: number | null;
  lockedMaxBeadsCoveragePasses: number | null;
  lockedStructuredRetryCount: number | null;
  lockedManualQaEnabled: boolean | null;
  lockedManualQaSource: ManualQaConfigurationSource | null;
  lockedAiQuestionsEnabled: boolean | null;
  lockedAiQuestionsSource: SettingSource | null;
  lockedAiQuestionWindow: number | null;
  lockedAiQuestionWindowSource: SettingSource | null;
  lockedFastTrackEnabled: boolean | null;
  lockedFastTrackInterviewEnabled: boolean | null;
  pendingExecutionSetupPlanRequestArtifactId: number | null;
  previousStatus: string | null;
  error: string | null;
  errorCodes: string[];
  errorDiagnostics?: BlockedErrorDiagnostics | null;
  blockedErrorResolution: "RETRIED" | "CONTINUED" | null;
  beadProgress: {
    total: number;
    completed: number;
    current: string | null;
  };
  iterationCount: number;
  maxIterations: number;
  councilResults: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Every field of `TicketContext`, as a runtime list.
 *
 * `TicketContext` is assembled in four places, and a required field added to
 * the interface is a compile error in all of them — but an *optional* one is
 * not, so it can be added to the type and quietly omitted by three of the four
 * builders. `errorDiagnostics` is already optional, which is how that gap got
 * here.
 *
 * The `satisfies Record<keyof TicketContext, true>` below is two-sided: a key
 * added to the interface and not to this table is a missing property, and a key
 * here that is not on the interface is an excess one. Both are compile errors.
 * `server/machines/__tests__/ticketContext.test.ts` then uses the list to assert
 * every builder emits exactly these keys.
 */
const TICKET_CONTEXT_KEY_TABLE = {
  ticketId: true,
  projectId: true,
  externalId: true,
  title: true,
  status: true,
  lockedMainImplementer: true,
  lockedMainImplementerVariant: true,
  lockedCouncilMembers: true,
  lockedCouncilMemberVariants: true,
  lockedInterviewQuestions: true,
  lockedCoverageFollowUpBudgetPercent: true,
  lockedMaxCoveragePasses: true,
  lockedMaxPrdCoveragePasses: true,
  lockedMaxBeadsCoveragePasses: true,
  lockedStructuredRetryCount: true,
  lockedManualQaEnabled: true,
  lockedManualQaSource: true,
  lockedAiQuestionsEnabled: true,
  lockedAiQuestionsSource: true,
  lockedAiQuestionWindow: true,
  lockedAiQuestionWindowSource: true,
  lockedFastTrackEnabled: true,
  lockedFastTrackInterviewEnabled: true,
  pendingExecutionSetupPlanRequestArtifactId: true,
  previousStatus: true,
  error: true,
  errorCodes: true,
  errorDiagnostics: true,
  blockedErrorResolution: true,
  beadProgress: true,
  iterationCount: true,
  maxIterations: true,
  councilResults: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Record<keyof TicketContext, true>;

export const TICKET_CONTEXT_KEYS = Object.keys(
  TICKET_CONTEXT_KEY_TABLE,
) as (keyof TicketContext)[];

export type TicketEvent =
  | {
      type: "START";
      lockedMainImplementer?: string | null;
      lockedMainImplementerVariant?: string | null;
      lockedCouncilMembers?: string[] | null;
      lockedCouncilMemberVariants?: Record<string, string> | null;
      lockedInterviewQuestions?: number | null;
      lockedCoverageFollowUpBudgetPercent?: number | null;
      lockedMaxCoveragePasses?: number | null;
      lockedMaxPrdCoveragePasses?: number | null;
      lockedMaxBeadsCoveragePasses?: number | null;
      lockedStructuredRetryCount?: number | null;
      lockedManualQaEnabled?: boolean | null;
      lockedManualQaSource?: ManualQaConfigurationSource | null;
      lockedAiQuestionsEnabled?: boolean | null;
      lockedAiQuestionsSource?: SettingSource | null;
      lockedAiQuestionWindow?: number | null;
      lockedAiQuestionWindowSource?: SettingSource | null;
      lockedFastTrackEnabled?: boolean | null;
      lockedFastTrackInterviewEnabled?: boolean | null;
    }
  | { type: "INIT_FAILED"; message: string; codes?: string[]; diagnostics?: BlockedErrorDiagnostics | null }
  | { type: "QUESTIONS_READY"; result: Record<string, unknown> }
  | { type: "WINNER_SELECTED"; winner: string }
  | { type: "READY" }
  | {
      type: "BATCH_ANSWERED";
      batchAnswers: Record<string, string>;
      selectedOptions?: Record<string, string[]>;
    }
  | { type: "INTERVIEW_COMPLETE" }
  | { type: "SKIP_ALL_TO_APPROVAL" }
  | { type: "COVERAGE_CLEAN" }
  | { type: "GAPS_FOUND" }
  | { type: "COVERAGE_LIMIT_REACHED" }
  | { type: "EXPANDED" }
  | { type: "APPROVE" }
  | { type: "DRAFTS_READY" }
  | { type: "REFINED" }
  | { type: "CHECKS_PASSED" }
  | { type: "EXECUTION_SETUP_PLAN_READY" }
  | { type: "EXECUTION_SETUP_PLAN_FAILED"; errors?: string[] }
  | { type: "REGENERATE_EXECUTION_SETUP_PLAN"; requestArtifactId: number }
  | { type: "APPROVE_EXECUTION_SETUP_PLAN" }
  | { type: "EXECUTION_SETUP_EVIDENCE_CHANGED" }
  | { type: "EXECUTION_SETUP_READY" }
  | {
      type: "EXECUTION_SETUP_FAILED";
      errors?: string[];
      codes?: string[];
      diagnostics?: BlockedErrorDiagnostics | null;
    }
  | {
      type: "CHECKS_FAILED";
      errors: string[];
      codes?: string[];
      diagnostics?: BlockedErrorDiagnostics | null;
    }
  | { type: "BEAD_COMPLETE" }
  | {
      type: "BEAD_ERROR";
      errors?: string[];
      codes?: string[];
      diagnostics?: BlockedErrorDiagnostics | null;
    }
  | { type: "ALL_BEADS_DONE" }
  | { type: "TESTS_PASSED" }
  | { type: "TESTS_FAILED"; errors?: string[] }
  | { type: "QA_CHECKLIST_READY" }
  | { type: "MANUAL_QA_COMPLETE" }
  | { type: "MANUAL_QA_SKIPPED" }
  | { type: "MANUAL_QA_FIXES_CREATED" }
  | { type: "INTEGRATION_DONE" }
  | { type: "INTEGRATION_NO_CHANGES" }
  | { type: "PULL_REQUEST_READY" }
  | { type: "EARLY_MERGE_CORRECTION_READY" }
  | { type: "MERGE_COMPLETE" }
  | { type: "CLOSE_UNMERGED_COMPLETE" }
  | { type: "CLEANUP_DONE" }
  | { type: "RELEVANT_FILES_READY" }
  | { type: "CANCEL" }
  | { type: "RETRY" }
  | { type: "CONTINUE" }
  | {
      type: "ERROR";
      message: string;
      codes?: string[];
      diagnostics?: BlockedErrorDiagnostics | null;
    };
