import { describe, expect, it } from "vitest";
import { createActor } from "xstate";
import { FINAL_TEST_FAILED } from "@shared/errorCodes";
import {
  getAvailableWorkflowActions,
  isWorkflowPhaseId,
  WORKFLOW_PHASE_IDS,
} from "@shared/workflowMeta";
import { ticketMachine } from "../ticketMachine";
import type { TicketContext, TicketEvent } from "../types";
import { makeTicketContext } from "../../test/factories";

function createRestoredActor(overrides: Partial<TicketContext>) {
  const context = makeTicketContext({
    ticketId: "1:T-1",
    externalId: "T-1",
    lockedMainImplementer: "model-a",
    lockedCouncilMembers: ["model-a", "model-b"],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });
  return createActor(ticketMachine, {
    snapshot: ticketMachine.resolveState({ value: context.status, context }),
    input: {},
  });
}

describe("ticketMachine states", () => {
  it("cleans up a completed ticket without creating a pull request when integration has no changes", () => {
    const actor = createRestoredActor({ status: "INTEGRATING_CHANGES" });
    actor.start();
    actor.send({ type: "INTEGRATION_NO_CHANGES" });
    expect(actor.getSnapshot().value).toBe("CLEANING_ENV");
    actor.send({ type: "CLEANUP_DONE" });
    expect(actor.getSnapshot().value).toBe("COMPLETED");
    actor.stop();
  });

  it.each(["CREATING_PULL_REQUEST", "WAITING_PR_REVIEW"] as const)(
    "returns to Final Testing when an early merge needs a corrective candidate from %s",
    (status) => {
      const actor = createRestoredActor({ status });
      actor.start();
      actor.send({ type: "EARLY_MERGE_CORRECTION_READY" });
      expect(actor.getSnapshot().value).toBe("RUNNING_FINAL_TEST");
      actor.stop();
    },
  );

  it("keeps cleanup running when a late Cancel arrives", () => {
    const initial = createActor(ticketMachine, {
      input: {
        ticketId: "1:T-1",
        projectId: 1,
        externalId: "T-1",
        title: "Cleanup",
      },
    });
    const actor = createActor(ticketMachine, {
      snapshot: ticketMachine.resolveState({
        value: "CLEANING_ENV",
        context: initial.getSnapshot().context,
      }),
      input: {},
    });
    actor.start();
    expect(getAvailableWorkflowActions("CLEANING_ENV")).not.toContain("cancel");
    expect(actor.getSnapshot().can({ type: "CANCEL" })).toBe(false);
    actor.send({ type: "CANCEL" });
    expect(actor.getSnapshot().value).toBe("CLEANING_ENV");
    actor.send({ type: "CLEANUP_DONE" });
    expect(actor.getSnapshot().value).toBe("COMPLETED");
    actor.stop();
  });

  it.each([
    ["SCANNING_RELEVANT_FILES", true, "RELEVANT_FILES_READY", "COMPILING_INTERVIEW"],
    ["SCANNING_RELEVANT_FILES", false, "RELEVANT_FILES_READY", "DRAFTING_BEADS"],
    ["COMPILING_INTERVIEW", true, "INTERVIEW_COMPLETE", "DRAFTING_BEADS"],
    ["WAITING_INTERVIEW_ANSWERS", true, "INTERVIEW_COMPLETE", "DRAFTING_BEADS"],
    ["WAITING_INTERVIEW_ANSWERS", true, "SKIP_ALL_TO_APPROVAL", "DRAFTING_BEADS"],
    ["DRAFTING_BEADS", true, "DRAFTS_READY", "WAITING_BEADS_APPROVAL"],
  ] as const)(
    "shortens the planning flow for Fast Track from %s (interview %s) on %s",
    (status, interview, event, target) => {
      const actor = createRestoredActor({
        status,
        lockedFastTrackEnabled: true,
        lockedFastTrackInterviewEnabled: interview,
      });
      actor.start();
      actor.send({ type: event });
      expect(actor.getSnapshot().value).toBe(target);
      actor.stop();
    },
  );

  it("has one state per declared workflow phase, and no others", () => {
    // The machine's states and the shared phase table describe the same set of
    // statuses. They used to be kept in step by a second status list written out
    // by hand next to the machine; this assertion replaces it, so a state added
    // to one and not the other fails here instead of surfacing as a ticket whose
    // restored snapshot is silently discarded.
    const states = Object.keys(ticketMachine.config.states ?? {});

    expect([...states].sort()).toEqual([...WORKFLOW_PHASE_IDS].sort());
    for (const state of states) {
      expect(
        isWorkflowPhaseId(state),
        `${state} is not a declared workflow phase`,
      ).toBe(true);
    }
  });
});

describe("ticketMachine execution setup flow", () => {
  it.each([
    ["PRE_FLIGHT_CHECK", "CHECKS_FAILED", "PREFLIGHT_FAILED"],
    [
      "PREPARING_EXECUTION_ENV",
      "EXECUTION_SETUP_FAILED",
      "EXECUTION_SETUP_FAILED",
    ],
    ["RUNNING_FINAL_TEST", "TESTS_FAILED", FINAL_TEST_FAILED],
  ] as const)(
    "records the actual %s failure separately from stable codes",
    (status, type, code) => {
      const initial = createActor(ticketMachine, {
        input: { ticketId: "1:T-1" },
      });
      const actor = createActor(ticketMachine, {
        snapshot: ticketMachine.resolveState({
          value: status,
          context: { ...initial.getSnapshot().context, status },
        }),
        input: {},
      });
      const errors = [
        "Command failed (1): install dependencies",
        "   ",
        "Required compiler is unavailable.",
      ];

      actor.start();
      actor.send({ type, errors } as TicketEvent);

      expect(actor.getSnapshot().value).toBe("BLOCKED_ERROR");
      expect(actor.getSnapshot().context.error).toBe(
        "Command failed (1): install dependencies\nRequired compiler is unavailable.",
      );
      expect(actor.getSnapshot().context.errorCodes).toEqual([code]);
      actor.stop();
    },
  );

  it('retains preserved OpenCode diagnostics from execution setup failures', () => {
    const actor = createRestoredActor({ status: 'PREPARING_EXECUTION_ENV' });
    const diagnostics = {
      kind: 'timeout' as const,
      source: 'opencode' as const,
      summary: 'Execution setup timed out.',
      sessionId: 'ses-setup-timeout',
      isRetryable: true,
    };

    actor.start();
    actor.send({
      type: 'EXECUTION_SETUP_FAILED',
      errors: ['Execution setup prompt failed: Timeout'],
      codes: ['OPENCODE_PROVIDER_ERROR'],
      diagnostics,
    });

    expect(actor.getSnapshot().value).toBe('BLOCKED_ERROR');
    expect(actor.getSnapshot().context.errorCodes).toEqual([
      'EXECUTION_SETUP_FAILED',
      'OPENCODE_PROVIDER_ERROR',
    ]);
    expect(actor.getSnapshot().context.errorDiagnostics).toEqual(diagnostics);
    actor.stop();
  });

  it.each([
    {
      stoppingReason:
        "Reached the configured per-bead retry budget at iteration 5.",
      codes: ["BEAD_RETRY_BUDGET_EXHAUSTED"],
    },
    {
      stoppingReason:
        "Could not confirm abort of OpenCode session ses-test; worktree reset withheld.",
      codes: [],
    },
  ])(
    "leads with the final bead stopping reason: $stoppingReason",
    ({ stoppingReason, codes }) => {
      const initial = createActor(ticketMachine, { input: {} });
      const actor = createActor(ticketMachine, {
        snapshot: ticketMachine.resolveState({
          value: "CODING",
          context: { ...initial.getSnapshot().context, status: "CODING" },
        }),
        input: {},
      });
      const errors = [
        "Iteration 1: No completion marker found.",
        "Iteration 2: No completion marker found.",
        "Iteration 3: No completion marker found.",
        "Iteration 4: No completion marker found.",
        "Iteration 5: The provider usage limit has been reached.",
        stoppingReason,
      ];
      const originalErrors = [...errors];

      actor.start();
      actor.send({ type: "BEAD_ERROR", errors, codes });

      const messageLines = actor.getSnapshot().context.error?.split("\n");
      expect(messageLines).toEqual([
        stoppingReason,
        "Iteration 5: The provider usage limit has been reached.",
        "Iteration 4: No completion marker found.",
        "Iteration 3: No completion marker found.",
        "Iteration 2: No completion marker found.",
        "Iteration 1: No completion marker found.",
      ]);
      expect(errors).toEqual(originalErrors);
      expect(actor.getSnapshot().context.errorCodes).toEqual(codes);
      actor.stop();
    },
  );

  it("records a stable cause code when Final Testing fails", () => {
    const actor = createRestoredActor({
      title: "Final test failure",
      status: "RUNNING_FINAL_TEST",
      lockedCouncilMembers: ["model-a"],
      lockedManualQaEnabled: false,
      lockedManualQaSource: "profile",
      previousStatus: "CODING",
      beadProgress: { total: 1, completed: 1, current: null },
    });

    actor.start();
    actor.send({ type: "TESTS_FAILED" });

    expect(actor.getSnapshot().value).toBe("BLOCKED_ERROR");
    expect(actor.getSnapshot().context.errorCodes).toEqual([FINAL_TEST_FAILED]);
    expect(actor.getSnapshot().context.error).toBe("Final test failed");
  });

  it("routes passed final tests through Manual QA only when the started ticket locked it on", () => {
    const makeActor = (enabled: boolean | null) =>
      createRestoredActor({
        title: "Manual QA gate",
        status: "RUNNING_FINAL_TEST",
        lockedCouncilMembers: ["model-a"],
        lockedManualQaEnabled: enabled,
        lockedManualQaSource: enabled === null ? null : "profile",
        previousStatus: "CODING",
        beadProgress: { total: 1, completed: 1, current: null },
      });

    const enabled = makeActor(true);
    enabled.start();
    enabled.send({ type: "TESTS_PASSED" });
    expect(enabled.getSnapshot().value).toBe("GENERATING_QA_CHECKLIST");
    enabled.send({ type: "QA_CHECKLIST_READY" });
    expect(enabled.getSnapshot().value).toBe("WAITING_MANUAL_QA");
    enabled.send({ type: "MANUAL_QA_FIXES_CREATED" });
    expect(enabled.getSnapshot().value).toBe("CODING");

    for (const lockedValue of [false, null] as const) {
      const disabled = makeActor(lockedValue);
      disabled.start();
      disabled.send({ type: "TESTS_PASSED" });
      expect(disabled.getSnapshot().value).toBe("INTEGRATING_CHANGES");
    }
  });

  it("records and clears structured diagnostics for blocked ERROR events", () => {
    const actor = createActor(ticketMachine, {
      input: {
        ticketId: "1:T-1",
        projectId: 1,
        externalId: "T-1",
        title: "Diagnostic blocked error",
        maxIterations: 5,
      },
    });

    actor.start();
    actor.send({
      type: "START",
      lockedMainImplementer: "model-a",
      lockedCouncilMembers: ["model-a"],
    });
    actor.send({
      type: "ERROR",
      message: "Relevant files scan failed",
      codes: ["RELEVANT_FILES_SCAN_FAILED", "OPENCODE_PROVIDER_AUTH_FAILED"],
      diagnostics: {
        kind: "opencode_provider",
        source: "provider",
        summary: "invalid_request_error: token invalidated (HTTP 401)",
        modelId: "model-a",
        sessionId: "ses-auth",
        statusCode: 401,
      },
    });

    expect(actor.getSnapshot().value).toBe("BLOCKED_ERROR");
    expect(actor.getSnapshot().context.errorDiagnostics).toMatchObject({
      kind: "opencode_provider",
      source: "provider",
      statusCode: 401,
    });

    actor.send({ type: "RETRY" });

    expect(actor.getSnapshot().value).toBe("SCANNING_RELEVANT_FILES");
    expect(actor.getSnapshot().context.errorDiagnostics).toBeNull();
  });

  it("records and clears provider diagnostics and cause codes for failed readiness checks", () => {
    const actor = createRestoredActor({ status: "PRE_FLIGHT_CHECK" });
    const diagnostics = {
      kind: "opencode_provider" as const,
      source: "provider" as const,
      summary: "Your authentication token has expired. Please try refreshing it. (HTTP 401)",
      modelId: "openai/gpt-5.4",
      sessionId: "ses-readiness",
      statusCode: 401,
      failedChecks: [{ name: "OpenCode Execution Capability", category: "connectivity", message: "Your authentication token has expired." }],
    };
    actor.start();
    actor.send({
      type: "CHECKS_FAILED",
      errors: ["OpenCode Execution Capability: Your authentication token has expired."],
      codes: ["OPENCODE_PROVIDER_AUTH_FAILED", "PREFLIGHT_FAILED"],
      diagnostics,
    });

    expect(actor.getSnapshot().value).toBe("BLOCKED_ERROR");
    expect(actor.getSnapshot().context.error).toBe("OpenCode Execution Capability: Your authentication token has expired.");
    expect(actor.getSnapshot().context.errorCodes).toEqual(["PREFLIGHT_FAILED", "OPENCODE_PROVIDER_AUTH_FAILED"]);
    expect(actor.getSnapshot().context.errorDiagnostics).toEqual(diagnostics);
    actor.send({ type: "RETRY" });
    expect(actor.getSnapshot().value).toBe("PRE_FLIGHT_CHECK");
    expect(actor.getSnapshot().context.errorDiagnostics).toBeNull();
    actor.stop();
  });

  it("records and clears structured diagnostics for blocked BEAD_ERROR events", () => {
    const actor = createRestoredActor({
      title: "Diagnostic bead error",
      status: "CODING",
      lockedMainImplementer: "openai/gpt-5.2",
      lockedCouncilMembers: ["openai/gpt-5.2"],
      previousStatus: "PREPARING_EXECUTION_ENV",
      beadProgress: { total: 1, completed: 0, current: "bead-1" },
    });

    actor.start();
    actor.send({
      type: "BEAD_ERROR",
      codes: ["BEAD_RETRY_BUDGET_EXHAUSTED", "OPENCODE_PROVIDER_ERROR"],
      diagnostics: {
        kind: "opencode_provider",
        source: "provider",
        summary: "The usage limit has been reached",
        modelId: "openai/gpt-5.2",
        sessionId: "ses-limit",
      },
    });

    expect(actor.getSnapshot().value).toBe("BLOCKED_ERROR");
    expect(actor.getSnapshot().context.errorCodes).toEqual([
      "BEAD_RETRY_BUDGET_EXHAUSTED",
      "OPENCODE_PROVIDER_ERROR",
    ]);
    expect(actor.getSnapshot().context.error).toBe(
      "The usage limit has been reached",
    );
    expect(actor.getSnapshot().context.errorDiagnostics).toMatchObject({
      kind: "opencode_provider",
      source: "provider",
      summary: "The usage limit has been reached",
      sessionId: "ses-limit",
    });

    actor.send({ type: "RETRY" });

    expect(actor.getSnapshot().value).toBe("CODING");
    expect(actor.getSnapshot().context.errorDiagnostics).toBeNull();
  });

  it("routes approval through pre-flight, setup-plan drafting, approval, and execution setup before coding", () => {
    const actor = createActor(ticketMachine, {
      input: {
        ticketId: "1:T-1",
        projectId: 1,
        externalId: "T-1",
        title: "Execution setup flow",
        maxIterations: 5,
        lockedMainImplementer: "model-a",
        lockedCouncilMembers: ["model-a", "model-b"],
      },
    });

    actor.start();
    actor.send({
      type: "START",
      lockedMainImplementer: "model-a",
      lockedCouncilMembers: ["model-a", "model-b"],
    });
    actor.send({ type: "RELEVANT_FILES_READY" });
    actor.send({ type: "QUESTIONS_READY", result: {} });
    actor.send({ type: "WINNER_SELECTED", winner: "model-a" });
    actor.send({ type: "READY" });
    actor.send({ type: "INTERVIEW_COMPLETE" });
    actor.send({ type: "COVERAGE_CLEAN" });
    actor.send({ type: "APPROVE" });
    actor.send({ type: "DRAFTS_READY" });
    actor.send({ type: "WINNER_SELECTED", winner: "model-a" });
    actor.send({ type: "REFINED" });
    actor.send({ type: "COVERAGE_CLEAN" });
    actor.send({ type: "APPROVE" });
    actor.send({ type: "DRAFTS_READY" });
    actor.send({ type: "WINNER_SELECTED", winner: "model-a" });
    actor.send({ type: "REFINED" });
    actor.send({ type: "COVERAGE_CLEAN" });
    actor.send({ type: "EXPANDED" });
    actor.send({ type: "APPROVE" });

    actor.send({ type: "CHECKS_PASSED" });
    expect(actor.getSnapshot().value).toBe("GENERATING_EXECUTION_SETUP_PLAN");

    actor.send({
      type: "EXECUTION_SETUP_PLAN_FAILED",
      errors: ["Invalid generated draft"],
    });
    expect(actor.getSnapshot().value).toBe("WAITING_EXECUTION_SETUP_APPROVAL");
    expect(actor.getSnapshot().context.error).toBeNull();

    actor.send({
      type: "REGENERATE_EXECUTION_SETUP_PLAN",
      requestArtifactId: 41,
    });
    expect(actor.getSnapshot().value).toBe("GENERATING_EXECUTION_SETUP_PLAN");
    expect(
      actor.getSnapshot().context.pendingExecutionSetupPlanRequestArtifactId,
    ).toBe(41);

    actor.send({ type: "EXECUTION_SETUP_PLAN_READY" });
    expect(actor.getSnapshot().value).toBe("WAITING_EXECUTION_SETUP_APPROVAL");
    expect(
      actor.getSnapshot().context.pendingExecutionSetupPlanRequestArtifactId,
    ).toBeNull();

    actor.send({ type: "APPROVE_EXECUTION_SETUP_PLAN" });
    expect(actor.getSnapshot().value).toBe("PREPARING_EXECUTION_ENV");

    actor.send({ type: "EXECUTION_SETUP_EVIDENCE_CHANGED" });
    expect(actor.getSnapshot().value).toBe("WAITING_EXECUTION_SETUP_APPROVAL");

    actor.send({ type: "APPROVE_EXECUTION_SETUP_PLAN" });
    expect(actor.getSnapshot().value).toBe("PREPARING_EXECUTION_ENV");

    actor.send({
      type: "REGENERATE_EXECUTION_SETUP_PLAN",
      requestArtifactId: 42,
    });
    expect(actor.getSnapshot().value).toBe("GENERATING_EXECUTION_SETUP_PLAN");
    expect(
      actor.getSnapshot().context.pendingExecutionSetupPlanRequestArtifactId,
    ).toBe(42);

    actor.send({ type: "EXECUTION_SETUP_PLAN_READY" });
    actor.send({ type: "APPROVE_EXECUTION_SETUP_PLAN" });
    actor.send({ type: "EXECUTION_SETUP_READY" });
    expect(actor.getSnapshot().value).toBe("CODING");
  });

  it("preserves a pending regeneration request through blocked-error retry", () => {
    const actor = createRestoredActor({
      title: "Restart-safe setup-plan regeneration",
      status: "GENERATING_EXECUTION_SETUP_PLAN",
      lockedCouncilMembers: ["model-a"],
      lockedManualQaEnabled: false,
      lockedManualQaSource: "profile",
      pendingExecutionSetupPlanRequestArtifactId: 73,
      previousStatus: "WAITING_EXECUTION_SETUP_APPROVAL",
      beadProgress: { total: 1, completed: 0, current: null },
    });

    actor.start();
    actor.send({
      type: "ERROR",
      message: "Provider interrupted setup-plan drafting",
    });

    expect(actor.getSnapshot().value).toBe("BLOCKED_ERROR");
    expect(actor.getSnapshot().context.previousStatus).toBe(
      "GENERATING_EXECUTION_SETUP_PLAN",
    );
    expect(
      actor.getSnapshot().context.pendingExecutionSetupPlanRequestArtifactId,
    ).toBe(73);

    actor.send({ type: "RETRY" });

    expect(actor.getSnapshot().value).toBe("GENERATING_EXECUTION_SETUP_PLAN");
    expect(
      actor.getSnapshot().context.pendingExecutionSetupPlanRequestArtifactId,
    ).toBe(73);
  });

  it("retries back into PREPARING_EXECUTION_ENV from blocked error", () => {
    const actor = createRestoredActor({
      title: "Execution setup retry",
      status: "BLOCKED_ERROR",
      previousStatus: "PREPARING_EXECUTION_ENV",
      error: "Execution setup failed",
      errorCodes: ["EXECUTION_SETUP_FAILED"],
      beadProgress: { total: 2, completed: 0, current: null },
    });

    actor.start();
    actor.send({ type: "RETRY" });

    expect(actor.getSnapshot().value).toBe("PREPARING_EXECUTION_ENV");
    expect(actor.getSnapshot().context.error).toBeNull();
  });

  it("continues back into PREPARING_EXECUTION_ENV from blocked error", () => {
    const actor = createRestoredActor({
      title: "Execution setup continue",
      status: "BLOCKED_ERROR",
      previousStatus: "PREPARING_EXECUTION_ENV",
      error: "Usage limit reached",
      beadProgress: { total: 2, completed: 0, current: null },
    });

    actor.start();
    actor.send({ type: "CONTINUE" });

    expect(actor.getSnapshot().value).toBe("PREPARING_EXECUTION_ENV");
    expect(actor.getSnapshot().context.error).toBeNull();
    expect(actor.getSnapshot().context.blockedErrorResolution).toBe(
      "CONTINUED",
    );
  });

  it("retries back into setup-plan approval from blocked error", () => {
    const actor = createRestoredActor({
      title: "Execution setup plan retry",
      status: "BLOCKED_ERROR",
      previousStatus: "WAITING_EXECUTION_SETUP_APPROVAL",
      error: "Execution setup plan failed",
      errorCodes: ["EXECUTION_SETUP_PLAN_FAILED"],
      beadProgress: { total: 2, completed: 0, current: null },
    });

    actor.start();
    actor.send({ type: "RETRY" });

    expect(actor.getSnapshot().value).toBe("WAITING_EXECUTION_SETUP_APPROVAL");
    expect(actor.getSnapshot().context.error).toBeNull();
  });

  it("does not retry blocked errors when previousStatus is missing", () => {
    const actor = createRestoredActor({
      title: "Missing retry target",
      status: "BLOCKED_ERROR",
      previousStatus: null,
      error: "Unknown failure",
      errorCodes: ["UNKNOWN"],
      beadProgress: { total: 0, completed: 0, current: null },
    });

    actor.start();
    actor.send({ type: "RETRY" });

    expect(actor.getSnapshot().value).toBe("BLOCKED_ERROR");
    expect(actor.getSnapshot().context.error).toBe("Unknown failure");
  });
});
