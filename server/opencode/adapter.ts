import type {
  HealthStatus,
  Message,
  OpenCodeQuestionAnswer,
  OpenCodeQuestionRequest,
  OpenCodeSessionCreateOptions,
  PromptPart,
  PromptSessionOptions,
  SessionErrorStreamEvent,
  Session,
  StreamEvent,
  ToolMessagePart,
} from "./types";
import type {
  OpenCodeEventSubscription,
  OpenCodeInboxItem,
  OpenCodePendingInbox,
  OpenCodePromptRequest,
  OpenCodeShellCompletion,
  OpenCodeTransport,
  OpenCodeTransportEvent,
  OpenCodeTransportEventEnvelope,
  OpenCodeSessionLog,
  PermissionReplyReceipt,
  PromptDispatch,
} from "./transport";
import {
  OPEN_CODE_V2_EVENT_SYNC_TIMEOUT_MS,
  OpenCodePromptReceiptUnavailableError,
  isPromptNotSent,
} from "./transport";
import { OpenCodeV1Transport, type OpenCodeV1Client } from "./v1Transport";
import { parseModelRef } from "./types";
import { isPermissionDeniedByRules } from "./toolPolicy";
import { getPermissionGuardRejection } from "./permissionGuard";
import type { TicketState } from "./contextBuilder";
import { resolve } from "path";
import { relative } from "path";
import { ContainedPathError, resolveContainedPath } from "../lib/containedPath";
import { readFileNoFollowSync } from "../io/readFile";
import { pathToFileURL } from "url";
import { setTimeout as delay } from "node:timers/promises";
import { logIfVerbose, warnIfVerbose } from "../runtime";
import { getOpenCodeBaseUrl } from "./runtimeConfig";
import type { Bead } from "../phases/beads/types";
import { readBeadsFile } from "../phases/beads/beadsFile";
import { parseExecutionSetupPlanNotes } from "../phases/executionSetupPlan/types";
import { parseExecutionSetupRetryNotes } from "../phases/executionSetup/types";
import { renderCommandSpec } from "@shared/commandSpec";
import { looksLikePromptEcho } from "../lib/promptEcho";
import {
  ADAPTER_RETRY_DELAY_MS,
  SDK_OPERATION_TIMEOUT_MS,
} from "../lib/constants";
import { analyzeAssistantMessages } from "./assistantMessageAnalysis";
import { extractModelErrorInfo, summarizeModelErrorForLog } from "./errorDetails";
import {
  attachOpenCodeBlockedErrorDiagnostics,
  buildOpenCodeBlockedErrorDiagnostics,
} from "./blockedErrorDiagnostics";
import { enrichGenericOpenCodeProviderError } from "./logDiagnostics";
import { getErrorMessage } from "@shared/typeGuards";
import { isAbortError } from "../lib/abort";
import { OpenCodeConnectionError } from "./connection";
import { waitForOpenCodePromptActivity } from "./providerCatalogReload";

export interface OpenCodeAdapter {
  createSession(
    projectPath: string,
    signal?: AbortSignal,
    options?: OpenCodeSessionCreateOptions,
  ): Promise<Session>;
  promptSession(
    sessionId: string,
    parts: PromptPart[],
    signal?: AbortSignal,
    options?: PromptSessionOptions,
  ): Promise<string>;
  getSession(sessionId: string, signal?: AbortSignal): Promise<Session | null>;
  listSessions(signal?: AbortSignal): Promise<Session[]>;
  /** Every session id in every project, or null when the transport cannot prove that complete. */
  listAllSessionIds?(signal?: AbortSignal): Promise<ReadonlySet<string> | null>;
  getSessionMessages(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Message[]>;
  deleteSession?(sessionId: string, signal?: AbortSignal): Promise<void>;
  subscribeToEvents(
    sessionId: string,
    signal?: AbortSignal,
    stepFinishSafetyMs?: number,
  ): AsyncGenerator<StreamEvent>;
  listPendingQuestions(
    projectPath?: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<OpenCodeQuestionRequest[]>;
  replyQuestion(
    requestId: string,
    answers: OpenCodeQuestionAnswer[],
    projectPath?: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<void>;
  rejectQuestion(
    requestId: string,
    projectPath?: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<void>;
  abortSession(
    sessionId: string,
    options?: { retire?: boolean },
  ): Promise<boolean>;
  /** Drops local directory state after the owning DB row reaches a terminal state. */
  forgetSessionDirectory?(sessionId: string): void;
  assembleBeadContext(ticketId: string, beadId: string): Promise<PromptPart[]>;
  assembleCouncilContext(
    ticketId: string,
    phase: string,
  ): Promise<PromptPart[]>;
  /**
   * Pass the ticket's signal even when racing the returned promise: racing
   * abandons the wait, the signal abandons the request. Without it a cancelled
   * ticket left probes running against an unreachable server for their whole
   * timeout.
   */
  checkHealth(signal?: AbortSignal): Promise<HealthStatus>;
}

export type OpenCodeTransportResolver = (
  baseUrl: string,
  signal?: AbortSignal,
) => Promise<OpenCodeTransport>;

type AcceptedPromptTerminal = Extract<
  OpenCodeTransportEvent,
  { type: "execution_terminal" }
>;
type AcceptedPromptLifecycleResult =
  | { kind: "complete"; terminal: AcceptedPromptTerminal }
  | { kind: "conflict"; error: string };

function hasCompleteV2LogCoverage(
  after: number,
  log: OpenCodeSessionLog,
): boolean {
  if (
    log.coverageComplete === false ||
    log.hasUnmappedEvents === true ||
    !Number.isSafeInteger(log.cursor) ||
    log.cursor! < after
  )
    return false;
  let previous = after;
  for (const envelope of log.events) {
    if (
      envelope.coverageGap ||
      !Number.isSafeInteger(envelope.cursor) ||
      envelope.cursor! <= previous ||
      envelope.cursor! > log.cursor! ||
      (envelope.cursor !== previous + 1 && log.hasRetainedHistory !== true)
    )
      return false;
    previous = envelope.cursor!;
  }
  // Reserved/internal omissions are accounted for only by a completed retained
  // log. A watermark-only response without that evidence cannot certify recovery.
  return previous === log.cursor || log.hasRetainedHistory === true;
}

function hasSafeV2LogWatermark(
  after: number,
  log: OpenCodeSessionLog,
): boolean {
  return (
    log.hasUnmappedEvents !== true &&
    Number.isSafeInteger(log.cursor) &&
    log.cursor! >= after &&
    !log.events.some((envelope) => envelope.coverageGap)
  );
}

function formatContextGuidance(guidance: Bead["contextGuidance"]): string {
  const lines: string[] = [];
  if (guidance.patterns.length > 0) {
    lines.push("Patterns:");
    for (const pattern of guidance.patterns) lines.push(`- ${pattern}`);
  }
  if (guidance.anti_patterns.length > 0) {
    lines.push("Anti-patterns:");
    for (const antiPattern of guidance.anti_patterns)
      lines.push(`- ${antiPattern}`);
  }
  return lines.length > 0
    ? lines.join("\n")
    : "No additional guidance provided.";
}

function formatBeadContext(bead: Bead): string {
  const blockedBy = bead.dependencies.blocked_by;
  const manualQa = bead.qaOrigin
    ? [
        "",
        "## Manual QA Fix Origin",
        `Round: v${bead.qaOrigin.version}`,
        ...bead.qaOrigin.sourceItems.flatMap((item) => [
          `- Item ${item.itemId}: ${item.behavior}`,
          `  Observation: ${item.observation}`,
          `  Expected: ${item.expectedResult}`,
          ...(item.evidence.length > 0
            ? item.evidence.map(
                (evidence) =>
                  `  Evidence: ${evidence.originalName} (${evidence.mediaType}, sha256 ${evidence.sha256}, ${evidence.relativePath})`,
              )
            : ["  Evidence: none"]),
          ...item.links.map(
            (link) =>
              `  Evidence link: ${link.label ? `${link.label}: ` : ""}${link.url}`,
          ),
        ]),
        "Retry notes are separate from this Manual QA origin.",
      ]
    : [];
  return [
    `# Active Bead`,
    `ID: ${bead.id}`,
    `Title: ${bead.title}`,
    "",
    `## Description`,
    bead.description,
    "",
    `## Context Guidance`,
    formatContextGuidance(bead.contextGuidance),
    "",
    `## Acceptance Criteria`,
    ...bead.acceptanceCriteria.map((item) => `- ${item}`),
    "",
    `## Target Files`,
    ...(bead.targetFiles.length > 0
      ? bead.targetFiles.map((item) => `- ${item}`)
      : ["- No target files listed."]),
    "",
    `## Required Tests`,
    ...bead.tests.map((item) => `- ${item}`),
    "",
    `## Test Commands`,
    ...bead.testCommands.map((item) => `- ${renderCommandSpec(item)}`),
    "",
    `## Dependencies (blocked by)`,
    ...(blockedBy.length > 0
      ? blockedBy.map((item) => `- ${item}`)
      : ["- None"]),
    ...manualQa,
  ].join("\n");
}

/** Pause before repeating a prompt whose preparation failed, so a busy OpenCode can catch up. */
export const PROMPT_PREFLIGHT_RETRY_DELAY_MS = 2_000;

/** OpenCode timed out or the connection failed, as opposed to refusing on purpose. */
function isOpenCodeConnectionFailure(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current instanceof Object && depth < 8; depth++) {
    if ((current as { name?: unknown }).name === "TimeoutError") return true;
    if (current instanceof TypeError && current.message === "fetch failed") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export class OpenCodeSDKAdapter implements OpenCodeAdapter {
  private readonly baseUrl: string;
  private readonly injectedV1Client?: OpenCodeV1Client;
  private readonly transportResolver?: OpenCodeTransportResolver;
  private transport?: OpenCodeTransport;
  private transportInitialization?: Promise<OpenCodeTransport>;
  private transportGeneration = 0;
  private sessionDirectories = new Map<string, string>();
  private questionDirectories = new Map<string, string>();
  private questionSessions = new Map<string, string>();
  private activePromptSessions = new Set<string>();

  constructor(
    baseUrlOrPort: string | number = getOpenCodeBaseUrl(),
    client?: OpenCodeV1Client,
    transportResolver?: OpenCodeTransportResolver,
  ) {
    this.baseUrl =
      typeof baseUrlOrPort === "number"
        ? `http://localhost:${baseUrlOrPort}`
        : baseUrlOrPort;
    this.injectedV1Client = client;
    this.transportResolver = transportResolver;
  }

  private async getTransport(signal?: AbortSignal): Promise<OpenCodeTransport> {
    if (this.transport) return this.transport;
    if (!this.transportInitialization) {
      const generation = this.transportGeneration;
      const initialization = this.createTransport();
      this.transportInitialization = initialization;
      void initialization.then(
        (transport) => {
          if (
            generation === this.transportGeneration &&
            this.transportInitialization === initialization
          ) {
            this.transport = transport;
          }
        },
        () => {
          if (this.transportInitialization === initialization)
            this.transportInitialization = undefined;
        },
      );
    }
    return await this.raceWithSignal(this.transportInitialization, signal);
  }

  /** Re-resolve the protocol for future calls after an owned server restart. */
  resetTransportForFutureOperations(): void {
    this.transportGeneration += 1;
    this.transport = undefined;
    this.transportInitialization = undefined;
  }

  private async createTransport(): Promise<OpenCodeTransport> {
    if (this.injectedV1Client)
      return new OpenCodeV1Transport(this.baseUrl, this.injectedV1Client);
    if (this.transportResolver) return this.transportResolver(this.baseUrl);
    const { getOpenCodeConnection } = await import("./connection");
    const connection = await getOpenCodeConnection(this.baseUrl);
    if (connection.protocol === "v2") {
      const { V2OpenCodeTransport } = await import("./v2Transport");
      return new V2OpenCodeTransport(this.baseUrl, {
        headers: connection.headers,
      });
    }
    return new OpenCodeV1Transport(this.baseUrl, undefined, connection.headers);
  }

  async createSession(
    projectPath: string,
    signal?: AbortSignal,
    options?: OpenCodeSessionCreateOptions,
  ): Promise<Session> {
    try {
      const session = await (
        await this.getTransport(signal)
      ).createSession(projectPath, options, signal);
      this.sessionDirectories.set(
        session.id,
        session.directory ?? session.projectPath ?? projectPath,
      );
      return session;
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === "AbortError" || signal?.aborted)
      )
        throw err;
      const errorMessage = getErrorMessage(err);
      const error = new Error(
        options?.permission
          ? `Failed to create OpenCode session with requested permissions: ${errorMessage}. ` +
            "Custom permissions require an OpenCode server that supports session-scoped permissions. " +
            "Upgrade OpenCode, then restart LoopTroop (`looptroop restart`) or the OpenCode server it uses."
          : `Failed to create OpenCode session: ${errorMessage}`,
        { cause: err },
      );
      Object.assign(error, { openCodeOperation: "creating an OpenCode session", openCodeErrorSource: "opencode_server" });
      throw attachOpenCodeBlockedErrorDiagnostics(
        error,
        buildOpenCodeBlockedErrorDiagnostics({ error }),
      );
    }
  }

  async promptSession(
    sessionId: string,
    parts: PromptPart[],
    signal?: AbortSignal,
    options?: PromptSessionOptions,
  ): Promise<string> {
    if (this.activePromptSessions.has(sessionId)) {
      throw new Error(
        `OpenCode session ${sessionId} already has a prompt in progress`,
      );
    }
    const promptSignal = options?.signal ?? signal;
    const firstAttempt = { dispatchStarted: false };
    try {
      return await this.promptSessionOnce(sessionId, parts, signal, options, firstAttempt);
    } catch (error) {
      // Before dispatch, reconnecting cannot resend this prompt. An existing
      // owned continuation may already have advanced through an idempotent
      // permission reply, without admitting another prompt. Deliberate refusals,
      // such as another prompt still running in the session, are not repeated.
      if (
        (firstAttempt.dispatchStarted && !isPromptNotSent(error)) ||
        promptSignal?.aborted ||
        isAbortError(error) ||
        !isOpenCodeConnectionFailure(error)
      ) throw error;
      const reason = getErrorMessage(error);
      console.warn(`[opencode] Prompt for session ${sessionId} failed before it was sent; trying once more: ${reason}`);
      options?.onEvent?.({
        type: "debug_event",
        sessionId,
        eventName: "prompt.preflight.retry",
        summary: `OpenCode failed before the prompt was sent; trying once more: ${reason}`,
        details: { error: reason },
      });
      await delay(PROMPT_PREFLIGHT_RETRY_DELAY_MS, undefined, promptSignal ? { signal: promptSignal } : undefined);
      return await this.promptSessionOnce(sessionId, parts, signal, options, { dispatchStarted: false });
    }
  }

  private async promptSessionOnce(
    sessionId: string,
    parts: PromptPart[],
    signal: AbortSignal | undefined,
    options: PromptSessionOptions | undefined,
    attempt: { dispatchStarted: boolean },
  ): Promise<string> {
    if (this.activePromptSessions.has(sessionId)) {
      throw new Error(
        `OpenCode session ${sessionId} already has a prompt in progress`,
      );
    }
    const promptSignal = options?.signal ?? signal;
    // SDK_OPERATION_TIMEOUT_MS bounds individual API calls, not a whole model
    // generation. The caller owns the workflow deadline for this prompt.
    const operationSignal = promptSignal;
    const promptOptions = { ...options, signal: operationSignal };
    let model = promptOptions.model;
    let permissionReplyFailure: Error | null = null;
    let permissionReplyPending: Promise<void> | undefined;
    let endPromptActivity: (() => void) | undefined;
    let streamAbortController: AbortController | undefined;
    let streamDrain: Promise<{ ended: boolean; error?: unknown }> | undefined;
    let streamDrainWaited = false;
    let operation = "preparing the prompt";
    let serverOperation = true;
    this.activePromptSessions.add(sessionId);

    try {
      endPromptActivity = await waitForOpenCodePromptActivity(operationSignal);
      model ??= parseModelRef(promptOptions.modelRef);
      const activeStreamAbortController = new AbortController();
      streamAbortController = activeStreamAbortController;
      const dispatchAbortController = new AbortController();
      const streamSignal = operationSignal
        ? AbortSignal.any([operationSignal, activeStreamAbortController.signal])
        : activeStreamAbortController.signal;
      const dispatchSignal = operationSignal
        ? AbortSignal.any([operationSignal, dispatchAbortController.signal])
        : dispatchAbortController.signal;

      operation = "connecting to OpenCode";
      const transport = await this.getTransport(operationSignal);
      operation = "checking the OpenCode session";
      const directory = await this.resolveSessionDirectory(
        sessionId,
        operationSignal,
        transport,
      );
      const knownBackgroundShellIDs = new Set<string>();
      const rememberShellID = (value: unknown) => {
        if (
          typeof value === "string" &&
          value.length > 0 &&
          !knownBackgroundShellIDs.has(value)
        ) {
          knownBackgroundShellIDs.add(value);
        }
      };
      const rememberShellIDsFromMessages = (messages: Message[]) => {
        for (const message of messages) {
          if (message.role !== "assistant" || message.info?.sessionID !== sessionId) continue;
          for (const part of message.parts ?? []) {
            if (
              part.type === "tool" &&
              part.sessionID === sessionId &&
              (part as ToolMessagePart).tool !== undefined &&
              ((part as ToolMessagePart).tool === "shell" ||
                (part as ToolMessagePart).tool === "bash") &&
              typeof (part as ToolMessagePart).state.metadata?.shellID === "string"
            )
              rememberShellID((part as ToolMessagePart).state.metadata?.shellID);
          }
        }
      };
      const potentialShellCompletionFor = (
        item?: OpenCodeInboxItem,
      ): OpenCodeShellCompletion | undefined => {
        const completion = item?.shellCompletion;
        return item?.type === "synthetic" &&
          item.delivery === "steer" &&
          completion !== undefined &&
          completion.shellID.length > 0 &&
          completion.shellID === completion.jobID
          ? completion
          : undefined;
      };
      const shellCompletionFor = (item?: OpenCodeInboxItem) => {
        const completion = potentialShellCompletionFor(item);
        return completion && knownBackgroundShellIDs.has(completion.shellID)
          ? completion
          : undefined;
      };
      let failLifecyclePermissionReply: ((error: Error) => void) | undefined;
      const preflightPermissionFailure = new Promise<Error>(resolve => {
        failLifecyclePermissionReply = resolve;
      });
      const waitForPreflightIdle = () => {
        const handlesPermissions = transport.protocol === "v2" && promptOptions.autoApprovePermissions;
        // Keep the transport's timeout when no caller signal was supplied.
        const idleSignal = handlesPermissions && operationSignal ? dispatchSignal : operationSignal;
        const idle = transport.waitForIdle(sessionId, directory, idleSignal);
        return handlesPermissions ? Promise.race([
          idle, preflightPermissionFailure.then(error => { throw error; }),
        ]) : idle;
      };
      const handledPermissionIds = new Set<string>();
      const successfullyRejectedPermissionSessions = new Set<string>();
      const permissionObservedAt = new Map<string, number>();
      const replyToPermission = async (streamEvent: StreamEvent) => {
        const startedAt = Date.now();
        const permissionSessionId = streamEvent.sessionId;
        const permissionKey = streamEvent.type === "permission"
          ? `${permissionSessionId}\u0000${streamEvent.permissionId}`
          : "";
        if (
          streamEvent.type !== "permission" ||
          !streamEvent.permissionId ||
          handledPermissionIds.has(permissionKey)
        )
          return;
        handledPermissionIds.add(permissionKey);
        const permissionDirectory = streamEvent.permissionDirectory ??
          (permissionSessionId === sessionId ? directory : undefined);
        const deniedByPolicy = isPermissionDeniedByRules(
          promptOptions.permission,
          streamEvent.permission,
          streamEvent.patterns,
          permissionDirectory,
        );
        const guardRejection = promptOptions.permissionGuard
          ? getPermissionGuardRejection({
              permission: streamEvent.permission,
              patterns: streamEvent.patterns,
              details: streamEvent.details,
              ...(promptOptions.permissionGuard === true ? {} : { context: promptOptions.permissionGuard }),
              directory: permissionDirectory,
              unverifiedDirectory: streamEvent.permissionDirectoryUnverified,
            })
          : null;
        const rejectionMessage = guardRejection ?? (deniedByPolicy
          ? `LoopTroop denied the ${streamEvent.permission ?? "tool"} request because this workflow's tool policy does not allow it.`
          : undefined);
        const decision = rejectionMessage ? "reject" : "once";
        const observedAt = permissionObservedAt.get(permissionKey) ?? startedAt;
        permissionObservedAt.delete(permissionKey);
        const sentAt = Date.now();
        const reportReplyTiming = (outcome: string, error?: unknown, receipt?: PermissionReplyReceipt) => {
          const settledAt = Date.now();
          promptOptions.onEvent?.({
            type: "debug_event",
            sessionId: permissionSessionId,
            eventName: "permission.reply.timing",
            summary: `Permission ${decision} reply ${outcome} after ${settledAt - observedAt} ms`,
            details: {
              permissionId: streamEvent.permissionId,
              permission: streamEvent.permission,
              decision,
              outcome,
              heldMs: startedAt - observedAt,
              checkMs: sentAt - startedAt,
              replyMs: settledAt - sentAt,
              totalMs: settledAt - observedAt,
              ...(receipt ? { attempts: receipt.attempts, confirmedBy: receipt.confirmedBy } : {}),
              ...(error === undefined ? {} : { error: getErrorMessage(error) }),
            },
          });
        };
        const permissionReply = rejectionMessage
          ? transport.replyPermission(
              permissionSessionId,
              streamEvent.permissionId,
              "reject",
              permissionDirectory,
              operationSignal,
              rejectionMessage,
            )
          : transport.replyPermission(
              permissionSessionId,
              streamEvent.permissionId,
              "once",
              permissionDirectory,
              operationSignal,
            );
        permissionReplyPending = permissionReply
          .then((receipt) => {
            reportReplyTiming("confirmed", undefined, receipt ?? undefined);
            if (rejectionMessage)
              successfullyRejectedPermissionSessions.add(permissionSessionId);
          })
          .catch(async (error) => {
            if (
              this.isConfirmedPermissionNotFoundError(error) &&
              Boolean(rejectionMessage) &&
              successfullyRejectedPermissionSessions.has(permissionSessionId)
            ) {
              reportReplyTiming("already_closed", error);
              return;
            }
            reportReplyTiming("failed", error);
            permissionReplyFailure = new Error(
              `Failed to ${rejectionMessage ? "reject" : "auto-approve"} OpenCode permission ${streamEvent.permission ?? streamEvent.permissionId}: ${getErrorMessage(error)}`,
              { cause: error },
            );
            Object.assign(permissionReplyFailure, { openCodeOperation: "replying to an OpenCode permission request" });
            failLifecyclePermissionReply?.(permissionReplyFailure);
            dispatchAbortController.abort();
            await transport
              .interruptSession(sessionId, directory)
              .catch(() => false);
            throw permissionReplyFailure;
          });
        await permissionReplyPending;
      };
      let bootstrapCursor: number | undefined;
      let bootstrapHistory: OpenCodeSessionLog | undefined;
      let preWaitLog: OpenCodeSessionLog | undefined;
      let idleLog: OpenCodeSessionLog | undefined;
      let pendingBeforeIdle: readonly OpenCodePendingInbox[] = [];
      let pendingAfterIdle: readonly OpenCodePendingInbox[] = [];
      let subscription!: OpenCodeEventSubscription;
      let preflightCoverageGap = false;
      let preflightCursor: number | undefined;
      let preflightLifecycleActive = false;
      let v2StreamEnded = false;
      let idleBoundaryEstablished = false;
      const preIdlePermissionIDs = new Set<string>();
      let preflightPermissionObserver:
        | ((envelope: OpenCodeTransportEventEnvelope) => void | Promise<void>)
        | undefined;
      const lifecycleChangeWaiters = new Set<() => void>();
      const wakeLifecycleWaiters = () => {
        for (const wake of [...lifecycleChangeWaiters]) wake();
      };
      const preflightEnvelopes: OpenCodeTransportEventEnvelope[] = [];
      let initialSubscriptionEnvelopes =
        new Set<OpenCodeTransportEventEnvelope>();
      let wakePreflightWaiter: (() => void) | undefined;
      let liveSubscriptionObserver:
        | ((envelope: OpenCodeTransportEventEnvelope) => void | Promise<void>)
        | undefined;
      const observeSubscriptionEnvelope: (
        envelope: OpenCodeTransportEventEnvelope,
      ) => void | Promise<void> = (envelope) => {
        if (initialSubscriptionEnvelopes.has(envelope)) return;
        const forwarded = envelope;
        if (transport.protocol === "v2" && !idleBoundaryEstablished && envelope.event?.type === "permission" && envelope.event.action === "asked")
          preIdlePermissionIDs.add(`${envelope.event.sessionId}\u0000${envelope.event.permissionId}`);
        if (envelope.coverageGap) preflightCoverageGap = true;
        if (typeof envelope.cursor === "number") {
          if (
            preflightCursor !== undefined &&
            envelope.cursor <= preflightCursor
          ) {
            if (!envelope.coverageGap) return;
          } else {
            // The transport certifies legal public/replay omissions. Attribution
            // ordering is checked against the public cursor in observeEnvelope;
            // this separate watermark tracker must not reject an accounted tail.
            preflightCursor = Math.max(
              preflightCursor ?? -Infinity,
              envelope.cursor,
            );
          }
        }
        if (liveSubscriptionObserver) {
          const result = liveSubscriptionObserver(forwarded);
          if (result && typeof (result as Promise<void>).then === "function") {
            return (result as Promise<void>).finally(() =>
              wakePreflightWaiter?.(),
            );
          }
          wakePreflightWaiter?.();
          return;
        }
        preflightEnvelopes.push(forwarded);
        const preflightResult = preflightPermissionObserver?.(forwarded);
        if (preflightResult && typeof (preflightResult as Promise<void>).then === "function") {
          return (preflightResult as Promise<void>).finally(() =>
            wakePreflightWaiter?.(),
          );
        }
        wakePreflightWaiter?.();
      };
      const waitForV2StreamCoverage = async (
        target: number,
        purpose: string,
      ) => {
        const deadline = Date.now() + OPEN_CODE_V2_EVENT_SYNC_TIMEOUT_MS;
        while (
          preflightCursor === undefined ||
          preflightCursor < target ||
          (preflightLifecycleActive &&
            (lastCursor === undefined || lastCursor < target))
        ) {
          if (preflightCoverageGap) {
            throw new Error(
              `OpenCode v2 event stream lost sequence coverage ${purpose}; refusing to dispatch without certifiable event coverage`,
            );
          }
          if (v2StreamEnded)
            throw new Error(
              `OpenCode v2 event stream ended before sequence coverage ${purpose}`,
            );
          if (operationSignal?.aborted) throw operationSignal.reason;
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error(
              `OpenCode v2 event stream did not cover the session watermark ${purpose}; refusing to dispatch without certifiable event coverage`,
            );
          }
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            const finish = (callback: () => void) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              operationSignal?.removeEventListener("abort", onAbort);
              if (wakePreflightWaiter === wake) wakePreflightWaiter = undefined;
              callback();
            };
            const timer = setTimeout(
              () =>
                finish(() =>
                  reject(
                    new Error(
                      `OpenCode v2 event stream did not cover the session watermark ${purpose}`,
                    ),
                  ),
                ),
              remaining,
            );
            const onAbort = () => finish(() => reject(operationSignal?.reason));
            const wake = () => finish(resolve);
            wakePreflightWaiter = wake;
            if (operationSignal?.aborted) onAbort();
            else
              operationSignal?.addEventListener("abort", onAbort, {
                once: true,
              });
          });
        }
        if (preflightCoverageGap) {
          throw new Error(
            `OpenCode v2 event stream lost sequence coverage ${purpose}; refusing to dispatch without certifiable event coverage`,
          );
        }
      };
      if (transport.protocol === "v2") {
        operation = "checking session history before sending the prompt";
        if (typeof transport.listPendingInboxes !== "function") {
          throw new Error(
            "OpenCode v2 pending inbox state is unavailable; refusing to dispatch without a verified inbox boundary",
          );
        }
        try {
          bootstrapHistory = await transport.readSessionLog(
            sessionId,
            undefined,
            operationSignal,
          );
        } catch (error) {
          if (operationSignal?.aborted || isAbortError(error)) throw error;
          throw new Error(
            `OpenCode v2 history is unavailable; cannot establish a safe cursor before waiting for the session: ${getErrorMessage(error)}`,
            { cause: error },
          );
        }
        const bootstrapCursorIsValid =
          Number.isSafeInteger(bootstrapHistory.cursor) &&
          bootstrapHistory.cursor! >= 0;
        const bootstrapHasCompleteHistory =
          bootstrapHistory.coverageComplete === true &&
          !bootstrapHistory.events.some((envelope) => envelope.coverageGap);
        const bootstrapIsBoundaryOnly =
          bootstrapHistory.coverageComplete === false &&
          bootstrapHistory.hasUnmappedEvents !== true;
        if (
          !bootstrapCursorIsValid ||
          bootstrapHistory.hasUnmappedEvents === true ||
          (!bootstrapHasCompleteHistory && !bootstrapIsBoundaryOnly)
        ) {
          throw new Error(
            "OpenCode v2 history is unavailable or incomplete; cannot establish a trusted boundary before waiting for the session",
          );
        }
        const sessionBootstrapCursor = bootstrapHistory.cursor!;
        bootstrapCursor = sessionBootstrapCursor;

        // Establish and start consuming durable coverage before waiting. The
        // cursor remains the one captured above; the post-wait log below adds
        // evidence instead of moving the subscription past it.
        subscription = await transport.subscribeToEvents(
          sessionId,
          directory,
          streamSignal,
          promptOptions.stepFinishSafetyMs,
          sessionBootstrapCursor,
        );
        if (
          typeof subscription.cursor !== "number" ||
          !Number.isSafeInteger(subscription.cursor) ||
          subscription.cursor < bootstrapCursor ||
          subscription.coverageComplete !== true
        ) {
          await subscription.close?.();
          throw new Error(
            "OpenCode v2 history is unavailable or incomplete; refusing to dispatch without a certifiable event cursor",
          );
        }
        const certifiedSubscriptionCursor = subscription.cursor!;
        preflightCursor = subscription.cursor;
        const initialEvents = subscription.initialEvents ?? [];
        initialSubscriptionEnvelopes = new Set(initialEvents);
        preflightEnvelopes.push(...initialEvents);
        streamDrain = this.consumeTransportEvents(
          subscription,
          (envelope) => observeSubscriptionEnvelope(envelope),
          streamSignal,
          transport.protocol,
          sessionId,
        );
        if (transport.protocol === "v2") {
          void streamDrain.then(() => {
            v2StreamEnded = true;
            wakePreflightWaiter?.();
            wakeLifecycleWaiters();
          });
        }

        try {
          preWaitLog = await transport.readSessionLog(
            sessionId,
            sessionBootstrapCursor,
            operationSignal,
          );
        } catch (error) {
          if (operationSignal?.aborted || isAbortError(error)) throw error;
          throw new Error(
            `OpenCode v2 history is unavailable before waiting for the session: ${getErrorMessage(error)}`,
            { cause: error },
          );
        }
        if (
          !hasSafeV2LogWatermark(sessionBootstrapCursor, preWaitLog) ||
          preWaitLog.cursor! < certifiedSubscriptionCursor
        ) {
          throw new Error(
            "OpenCode v2 history watermark is unavailable before waiting for the session; refusing to dispatch without certifiable event coverage",
          );
        }
        await waitForV2StreamCoverage(
          preWaitLog.cursor!,
          "before waiting for the session",
        );
        pendingBeforeIdle = await transport.listPendingInboxes(
          sessionId,
          directory,
          operationSignal,
        );
        if (promptOptions.autoApprovePermissions) {
          try {
            rememberShellIDsFromMessages(
              await transport.getSessionMessages(
                sessionId,
                directory,
                operationSignal,
              ),
            );
          } catch (error) {
            if (operationSignal?.aborted || isAbortError(error)) throw error;
            warnIfVerbose(
              "[adapter] Could not capture shell ownership before the idle wait; preflight permission replies will remain held",
              error,
            );
          }
        }

        if (promptOptions.autoApprovePermissions) {
          const pending = new Map<string, {
            item?: OpenCodeInboxItem;
            seeded?: boolean;
            enqueued?: number;
            delivered?: number;
            completed?: boolean;
          }>();
          let preflightUnsafe = false;
          for (const inbox of pendingBeforeIdle) {
            if (inbox.sessionID !== sessionId) preflightUnsafe = true;
            pending.set(inbox.id, { item: inbox.item, seeded: true });
          }
          let activeExecutionOrder: number | undefined;
          let lastPreflightOrder = 0;
          const seenCursors = new Set<number>();
          const permissions = new Map<string, { event: StreamEvent; order: number }>();
          const observePreflightPermission = async (
            envelope: OpenCodeTransportEventEnvelope,
          ) => {
            if (preflightCoverageGap || envelope.coverageGap) return;
            if (envelope.cursor !== undefined) {
              if (seenCursors.has(envelope.cursor)) return;
              seenCursors.add(envelope.cursor);
            }
            const order = envelope.cursor ?? lastPreflightOrder + 1;
            lastPreflightOrder = Math.max(lastPreflightOrder, order);
            const event = envelope.event;
            if (!event) return;
            if (event.type === "tool" && event.sessionId === sessionId &&
                event.messageId && event.callId &&
                (event.tool === "shell" || event.tool === "bash"))
              rememberShellID(event.metadata?.shellID);
            if (event.type === "inbox_enqueued") {
              const inbox = pending.get(event.inboxID) ?? {};
              if (inbox.item && event.item && (
                inbox.item.type !== event.item.type || inbox.item.delivery !== event.item.delivery ||
                inbox.item.shellCompletion?.shellID !== event.item.shellCompletion?.shellID ||
                inbox.item.shellCompletion?.jobID !== event.item.shellCompletion?.jobID ||
                inbox.item.shellCompletion?.state !== event.item.shellCompletion?.state))
                preflightUnsafe = true;
              pending.set(event.inboxID, { ...inbox, item: event.item ?? inbox.item, enqueued: order });
            } else if (event.type === "inbox_delivered") {
              const inbox = pending.get(event.inboxID);
              if (!inbox || (inbox.enqueued === undefined && !inbox.seeded))
                preflightUnsafe = true;
              else inbox.delivered = order;
            } else if (event.type === "inbox_cancelled" || event.type === "inbox_delivery_changed") {
              const inbox = pending.get(event.inboxID);
              if (shellCompletionFor(inbox?.item)) preflightUnsafe = true;
              if (event.type === "inbox_cancelled") pending.delete(event.inboxID);
            } else if (event.type === "execution_started") {
              if (activeExecutionOrder !== undefined && activeExecutionOrder > sessionBootstrapCursor)
                preflightUnsafe = true;
              activeExecutionOrder = order;
            } else if (event.type === "execution_terminal") {
              activeExecutionOrder = undefined;
              permissions.clear();
              for (const inbox of pending.values())
                if (inbox.delivered !== undefined && inbox.delivered < order) inbox.completed = true;
            } else if (event.type === "permission" && event.action === "asked" && event.permissionId) {
              permissions.set(`${event.sessionId}\u0000${event.permissionId}`, { event, order });
            }
            const unresolved = [...pending.values()].filter((inbox) => !inbox.completed);
            const ownedJobs = [...pending.values()].flatMap((inbox) => {
              const completion = shellCompletionFor(inbox.item);
              return completion ? [completion.shellID] : [];
            });
            if (new Set(ownedJobs).size !== ownedJobs.length) preflightUnsafe = true;
            const ownedDeliveries = unresolved.flatMap((inbox) =>
              shellCompletionFor(inbox.item) && inbox.delivered !== undefined ? [inbox.delivered] : [],
            );
            if (preflightUnsafe || activeExecutionOrder === undefined || ownedDeliveries.length === 0 ||
                unresolved.some((inbox) => !shellCompletionFor(inbox.item))) return;
            for (const [key, permission] of permissions) {
              if (permission.order <= Math.min(...ownedDeliveries)) continue;
              permissions.delete(key);
              if (!permissionObservedAt.has(key)) permissionObservedAt.set(key, Date.now());
              await replyToPermission(permission.event);
            }
          };
          let replaying = true;
          let observerChain = Promise.resolve();
          preflightPermissionObserver = (envelope) => {
            if (replaying) return;
            const current = observerChain.then(() => observePreflightPermission(envelope));
            observerChain = current.catch(() => undefined);
            return current;
          };
          if (bootstrapHistory.coverageComplete)
            for (const envelope of [...bootstrapHistory.events].sort((left, right) =>
              (left.cursor ?? -Infinity) - (right.cursor ?? -Infinity)))
              await observePreflightPermission(envelope);
          let replayed = 0;
          while (replayed < preflightEnvelopes.length) {
            const batch = preflightEnvelopes.slice(replayed);
            replayed += batch.length;
            for (const envelope of batch) await observePreflightPermission(envelope);
          }
          replaying = false;
          if (transport.getPendingPermissions)
            for (const envelope of await transport.getPendingPermissions(sessionId, directory, operationSignal))
              await observeSubscriptionEnvelope(envelope);
        }
      }
      operation = "waiting for the session to become idle before sending the prompt";
      await waitForPreflightIdle();
      if (transport.protocol === "v2") {
        operation = "checking session history after the idle wait";
        try {
          idleLog = await transport.readSessionLog(
            sessionId,
            bootstrapCursor,
            operationSignal,
          );
        } catch (error) {
          if (operationSignal?.aborted || isAbortError(error)) throw error;
          throw new Error(
            `OpenCode v2 history is unavailable after waiting for the session: ${getErrorMessage(error)}`,
            { cause: error },
          );
        }
        if (
          !hasSafeV2LogWatermark(bootstrapCursor!, idleLog) ||
          idleLog.cursor! < preWaitLog!.cursor!
        ) {
          throw new Error(
            "OpenCode v2 history watermark is unavailable after waiting for the session; refusing to dispatch without certifiable event coverage",
          );
        }
        await waitForV2StreamCoverage(
          idleLog.cursor!,
          "after waiting for the session",
        );
        operation = "waiting for the session to become idle before sending the prompt";
        await waitForPreflightIdle();
        idleBoundaryEstablished = true;
        operation = "checking pending session work before sending the prompt";
        pendingAfterIdle = await transport.listPendingInboxes!(
          sessionId,
          directory,
          operationSignal,
        );
      }
      if (promptOptions.permission && transport.protocol === "v1") {
        operation = "applying OpenCode session permissions";
        try {
          await transport.updateSession(
            sessionId,
            directory,
            { permission: promptOptions.permission },
            operationSignal,
          );
        } catch (error) {
          if (isAbortError(error) || operationSignal?.aborted) throw error;
          throw new Error(
            `Failed to apply OpenCode session permissions: ${getErrorMessage(error)}. ` +
              "Session permission updates require a current OpenCode server; upgrade OpenCode, then restart LoopTroop (`looptroop restart`) or the OpenCode server it uses.",
            { cause: error },
          );
        }
      }

      if (transport.protocol === "v1") {
        operation = "opening the OpenCode response stream";
        subscription = await transport.subscribeToEvents(
          sessionId,
          directory,
          streamSignal,
          promptOptions.stepFinishSafetyMs,
        );
      }
      const idleCursor =
        transport.protocol === "v2" ? idleLog!.cursor! : undefined;
      const safeBaselineCursor = idleCursor;
      let baselineMessages: Message[] = [];
      let snapshotBaselineIds: Set<string> | undefined;
      try {
        operation = "reading session messages before sending the prompt";
        baselineMessages = await transport.getSessionMessages(
          sessionId,
          directory,
          operationSignal,
        );
        snapshotBaselineIds = new Set(
          baselineMessages.map((message) => message.id).filter(Boolean),
        );
      } catch (error) {
        if (
          transport.protocol === "v2" ||
          operationSignal?.aborted ||
          isAbortError(error)
        )
          throw error;
        warnIfVerbose(
          "[adapter] Could not capture a v1 assistant-message baseline; echo recovery will use streamed text only",
          error,
        );
      }
      const baselineMessageIds = new Set(
        baselineMessages.map((message) => message.id).filter(Boolean),
      );
      const consumedShellNotificationIDs = new Map<string, string>();
      const duplicateConsumedShellIDs = new Set<string>();
      rememberShellIDsFromMessages(baselineMessages);
      for (const message of baselineMessages) {
        if (message.info?.sessionID !== sessionId) continue;
        const syntheticMetadata = this.getRecord(message.info.metadata);
        if (
          syntheticMetadata?.source === "shell" &&
          typeof syntheticMetadata.shellID === "string" &&
          syntheticMetadata.shellID.length > 0 &&
          syntheticMetadata.jobID === syntheticMetadata.shellID &&
          (syntheticMetadata.state === "completed" ||
            syntheticMetadata.state === "error" ||
            syntheticMetadata.state === "cancelled")
        ) {
          const previousID = consumedShellNotificationIDs.get(
            syntheticMetadata.shellID,
          );
          if (previousID && previousID !== message.id)
            duplicateConsumedShellIDs.add(syntheticMetadata.shellID);
          else
            consumedShellNotificationIDs.set(
              syntheticMetadata.shellID,
              message.id,
            );
        }
      }
      let lastCursor =
        transport.protocol === "v2" ? bootstrapCursor : undefined;
      const streamedTextByMessage = new Map<string, Map<string, string>>();
      const streamedTextMessageUpdateOrder: string[] = [];
      const streamedTextPartIndex = new Map<string, string>();
      const markStreamedTextMessageUpdated = (messageId: string) => {
        const orderIndex =
          streamedTextMessageUpdateOrder.lastIndexOf(messageId);
        if (orderIndex >= 0)
          streamedTextMessageUpdateOrder.splice(orderIndex, 1);
        streamedTextMessageUpdateOrder.push(messageId);
      };
      let latestSessionErrorEvent: SessionErrorStreamEvent | undefined;
      const rememberStreamText = (event: StreamEvent) => {
        if (event.type === "session_error") {
          latestSessionErrorEvent = event;
          return;
        }
        if (event.type === "text") {
          const messageId = event.messageId ?? "__stream__";
          if (transport.protocol === "v2" && baselineMessageIds.has(messageId))
            return;
          const partId = event.partId ?? `${messageId}:text`;
          let messageParts = streamedTextByMessage.get(messageId);
          if (!messageParts) {
            messageParts = new Map<string, string>();
            streamedTextByMessage.set(messageId, messageParts);
          }
          messageParts.set(partId, event.text);
          markStreamedTextMessageUpdated(messageId);
          streamedTextPartIndex.set(partId, messageId);
          return;
        }
        if (event.type === "part_removed" && event.partId) {
          const messageId = streamedTextPartIndex.get(event.partId);
          if (!messageId) return;
          const messageParts = streamedTextByMessage.get(messageId);
          if (!messageParts) return;
          messageParts.delete(event.partId);
          streamedTextPartIndex.delete(event.partId);
          if (messageParts.size > 0) {
            markStreamedTextMessageUpdated(messageId);
            return;
          }
          streamedTextByMessage.delete(messageId);
          const orderIndex =
            streamedTextMessageUpdateOrder.lastIndexOf(messageId);
          if (orderIndex >= 0)
            streamedTextMessageUpdateOrder.splice(orderIndex, 1);
        }
      };
      const buildStreamedTextResponse = (): string => {
        const messageId =
          streamedTextMessageUpdateOrder[
            streamedTextMessageUpdateOrder.length - 1
          ];
        if (!messageId) return "";
        const messageParts = streamedTextByMessage.get(messageId);
        return messageParts
          ? Array.from(messageParts.values()).join("").trim()
          : "";
      };
      let streamDoneObserved = false;
      let resolveStreamDoneResponse:
        | ((value: string | null) => void)
        | undefined;
      const streamDoneResponse = new Promise<string | null>((resolve) => {
        resolveStreamDoneResponse = resolve;
      });
      let v2DispatchStarted = false;
      const checkedUnclassifiedShellInboxIDs = new Set<string>();

      type InboxLifecycle = {
        item?: OpenCodeInboxItem;
        ownedShellCompletion?: OpenCodeShellCompletion;
        seededPending?: boolean;
        enqueuedOrder?: number;
        deliveredOrder?: number;
        changedOrder?: number;
        cancelledOrder?: number;
        completedOrder?: number;
        terminal?: Extract<
          OpenCodeTransportEvent,
          { type: "execution_terminal" }
        >;
        lastOrder?: number;
      };
      const lifecycle = {
        inboxes: new Map<string, InboxLifecycle>(),
        executions: [] as Array<{
          order: number;
          terminal: Extract<
            OpenCodeTransportEvent,
            { type: "execution_terminal" }
          >;
          inboxIDs: string[];
        }>,
        eventOrder: 0,
        startedOrder: undefined as number | undefined,
        pendingTerminal: undefined as
          | {
              order: number;
              terminal: Extract<
                OpenCodeTransportEvent,
                { type: "execution_terminal" }
              >;
              startedOrder?: number;
            }
          | undefined,
        unsafeEvidence: undefined as string | undefined,
        receiptID: undefined as string | undefined,
        failure: undefined as string | undefined,
        resolve: undefined as
          | ((
              value:
                | {
                    kind: "complete";
                    terminal: Extract<
                      OpenCodeTransportEvent,
                      { type: "execution_terminal" }
                    >;
                  }
                | { kind: "conflict"; error: string },
            ) => void)
          | undefined,
        settled: false,
      };
      const lifecycleResult = new Promise<
        | {
            kind: "complete";
            terminal: Extract<
              OpenCodeTransportEvent,
              { type: "execution_terminal" }
            >;
          }
        | { kind: "conflict"; error: string }
      >((resolve) => {
        lifecycle.resolve = resolve;
      });
      const finishLifecycle = (
        result:
          | {
              kind: "complete";
              terminal: Extract<
                OpenCodeTransportEvent,
                { type: "execution_terminal" }
              >;
            }
          | { kind: "conflict"; error: string },
      ) => {
        if (lifecycle.settled) return;
        lifecycle.settled = true;
        lifecycle.resolve?.(result);
        wakeLifecycleWaiters();
      };
      failLifecyclePermissionReply = (error) => {
        lifecycle.failure = error.message;
        finishLifecycle({ kind: "conflict", error: error.message });
      };
      const inboxFor = (inboxID: string) => {
        let inbox = lifecycle.inboxes.get(inboxID);
        if (!inbox) {
          inbox = {};
          lifecycle.inboxes.set(inboxID, inbox);
        }
        return inbox;
      };
      const sameShellCompletion = (
        left?: OpenCodeShellCompletion,
        right?: OpenCodeShellCompletion,
      ) =>
        left?.shellID === right?.shellID &&
        left?.jobID === right?.jobID &&
        left?.state === right?.state;
      const sameInboxItem = (
        left?: OpenCodeInboxItem,
        right?: OpenCodeInboxItem,
      ) =>
        left?.type === right?.type &&
        left?.delivery === right?.delivery &&
        sameShellCompletion(left?.shellCompletion, right?.shellCompletion);
      const setInboxItem = (inboxID: string, item?: OpenCodeInboxItem) => {
        const inbox = inboxFor(inboxID);
        const completion = shellCompletionFor(item);
        if (
          inbox.item &&
          item &&
          !sameInboxItem(inbox.item, item)
        )
          lifecycle.unsafeEvidence ??=
            "OpenCode v2 changed the contents of an inbox across durable events; refusing to attribute work across the event boundary.";
        if (
          inbox.ownedShellCompletion &&
          item &&
          !sameShellCompletion(inbox.ownedShellCompletion, completion)
        )
          lifecycle.unsafeEvidence ??=
            "OpenCode v2 changed the metadata of an owned shell notification; refusing to attribute work across the event boundary.";
        inbox.item = item ?? inbox.item;
        if (completion) {
          if (inbox.cancelledOrder !== undefined)
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 cancelled an owned shell notification before its completion could be attributed; refusing to return a potentially stale response.";
          const consumedID = consumedShellNotificationIDs.get(
            completion.shellID,
          );
          if (duplicateConsumedShellIDs.has(completion.shellID))
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 has multiple consumed notifications for one background shell job; refusing to attribute work across the event boundary.";
          if (consumedID && consumedID !== inboxID)
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 reused a background shell job for another completion inbox; refusing to attribute work across the event boundary.";
          if (inbox.deliveredOrder !== undefined) {
            const previousDeliveredID = consumedShellNotificationIDs.get(
              completion.shellID,
            );
            if (previousDeliveredID && previousDeliveredID !== inboxID)
              lifecycle.unsafeEvidence ??=
                "OpenCode v2 delivered more than one completion inbox for a background shell job; refusing to attribute work across the event boundary.";
            else
              consumedShellNotificationIDs.set(completion.shellID, inboxID);
          }
          const duplicate = [...lifecycle.inboxes.entries()].some(
            ([otherID, other]) =>
              otherID !== inboxID &&
              other.ownedShellCompletion?.shellID === completion.shellID,
          );
          if (duplicate)
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 reused a background shell completion for more than one inbox; refusing to attribute work across the event boundary.";
          else if (!inbox.ownedShellCompletion)
            inbox.ownedShellCompletion = completion;
        }
      };
      const unclassifiedShellInboxIDs = () =>
        [...lifecycle.inboxes.entries()]
          .filter(
            ([inboxID, inbox]) =>
              inbox.ownedShellCompletion === undefined &&
              !checkedUnclassifiedShellInboxIDs.has(inboxID) &&
              potentialShellCompletionFor(inbox.item) !== undefined,
          )
          .map(([inboxID]) => inboxID);
      const completeExecutionTerminal = (
        order: number,
        terminal: Extract<
          OpenCodeTransportEvent,
          { type: "execution_terminal" }
        >,
        startedOrder?: number,
      ) => {
        if (
          (safeBaselineCursor === undefined || order > safeBaselineCursor) &&
          unclassifiedShellInboxIDs().length > 0
        ) {
          lifecycle.pendingTerminal = { order, terminal, startedOrder };
          return;
        }
        let candidates = startedOrder === undefined
          ? []
          : [...lifecycle.inboxes.entries()]
              .filter(([, inbox]) => {
                if (
                  inbox.completedOrder !== undefined ||
                  inbox.cancelledOrder !== undefined ||
                  inbox.deliveredOrder === undefined ||
                  inbox.deliveredOrder >= order
                )
                  return false;
                const enqueuedOrder = inbox.enqueuedOrder;
                const enqueuedDuringOrBeforeExecution =
                  enqueuedOrder !== undefined &&
                  enqueuedOrder < order &&
                  inbox.deliveredOrder > enqueuedOrder;
                const validOldLifecycle =
                  enqueuedDuringOrBeforeExecution &&
                  enqueuedOrder < startedOrder &&
                  (safeBaselineCursor === undefined ||
                    order <= safeBaselineCursor ||
                    enqueuedOrder > safeBaselineCursor);
                const validOwnedContinuation =
                  inbox.ownedShellCompletion !== undefined &&
                  enqueuedDuringOrBeforeExecution;
                const validSeededPending =
                  inbox.seededPending &&
                  inbox.deliveredOrder > (bootstrapCursor ?? -Infinity);
                return (
                  validOldLifecycle ||
                  validOwnedContinuation ||
                  validSeededPending
                );
              })
              .map(([inboxID, inbox]) => ({ inboxID, inbox }));
        const ownsShellContinuation = candidates.some(
          ({ inbox }) => inbox.ownedShellCompletion !== undefined,
        );
        // A prompt receipt can arrive after its steer was processed. Foreign
        // inboxes still fail the competitor check once the receipt is known.
        if (ownsShellContinuation && startedOrder !== undefined)
          candidates = [...candidates, ...[...lifecycle.inboxes.entries()]
            .filter(([id, inbox]) =>
              !candidates.some((candidate) => candidate.inboxID === id) &&
              inbox.completedOrder === undefined &&
              inbox.cancelledOrder === undefined &&
              inbox.enqueuedOrder !== undefined &&
              inbox.enqueuedOrder > startedOrder &&
              inbox.deliveredOrder !== undefined &&
              inbox.deliveredOrder > inbox.enqueuedOrder &&
              inbox.deliveredOrder < order,
            ).map(([inboxID, inbox]) => ({ inboxID, inbox }))];
        if (candidates.length > 0) {
          const inboxIDs = candidates.map(({ inboxID }) => inboxID);
          for (const { inbox } of candidates) {
            inbox.completedOrder = order;
            inbox.terminal = terminal;
          }
          lifecycle.executions.push({ order, terminal, inboxIDs });
        } else if (safeBaselineCursor === undefined || order > safeBaselineCursor) {
          lifecycle.unsafeEvidence ??=
            "OpenCode v2 observed an execution terminal without its inbox lifecycle; refusing to attribute work across the event boundary.";
        }
      };
      const recoverablePending = new Map(pendingBeforeIdle
        .filter((pending) => pending.sessionID === sessionId && shellCompletionFor(pending.item))
        .map((pending) => [pending.id, pending]));
      for (const pending of pendingAfterIdle) recoverablePending.set(pending.id, pending);
      for (const pending of recoverablePending.values()) {
        const completion = shellCompletionFor(pending.item);
        if (
          pending.sessionID !== sessionId ||
          !completion
        )
          throw new Error(
            "OpenCode v2 still has pending inbox work after the idle boundary; refusing to dispatch into a session with competing work",
          );
        const inbox = inboxFor(pending.id);
        inbox.seededPending = true;
        setInboxItem(pending.id, pending.item);
      }
      const recordLifecycleEvent = (
        event: OpenCodeTransportEvent,
        cursor?: number,
      ) => {
        const order =
          typeof cursor === "number" ? cursor : lifecycle.eventOrder + 1;
        lifecycle.eventOrder = Math.max(lifecycle.eventOrder + 1, order);
        if (event.type === "inbox_enqueued") {
          const inbox = inboxFor(event.inboxID);
          inbox.enqueuedOrder ??= order;
          inbox.lastOrder = order;
          setInboxItem(event.inboxID, event.item);
        } else if (event.type === "inbox_delivered") {
          const inbox = inboxFor(event.inboxID);
          inbox.deliveredOrder ??= order;
          inbox.lastOrder = order;
          if (inbox.ownedShellCompletion) {
            const previousID = consumedShellNotificationIDs.get(
              inbox.ownedShellCompletion.shellID,
            );
            if (previousID && previousID !== event.inboxID)
              lifecycle.unsafeEvidence ??=
                "OpenCode v2 delivered more than one completion inbox for a background shell job; refusing to attribute work across the event boundary.";
            else
              consumedShellNotificationIDs.set(
                inbox.ownedShellCompletion.shellID,
                event.inboxID,
              );
          }
          if (
            inbox.enqueuedOrder === undefined &&
            !inbox.seededPending
          )
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 observed an inbox delivery without its enqueue event; refusing to attribute work across the event boundary.";
        } else if (event.type === "inbox_cancelled") {
          const inbox = inboxFor(event.inboxID);
          inbox.cancelledOrder ??= order;
          inbox.lastOrder = order;
          if (inbox.ownedShellCompletion || inbox.seededPending)
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 cancelled an owned shell notification before its completion could be attributed; refusing to return a potentially stale response.";
          if (
            inbox.enqueuedOrder === undefined &&
            !inbox.seededPending
          )
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 observed an inbox cancellation without its enqueue event; refusing to attribute work across the event boundary.";
        } else if (event.type === "inbox_delivery_changed") {
          const inbox = inboxFor(event.inboxID);
          inbox.changedOrder = order;
          inbox.lastOrder = order;
          if (inbox.ownedShellCompletion || inbox.seededPending)
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 changed the delivery mode of an owned shell notification; refusing to attribute work across the event boundary.";
          if (
            inbox.enqueuedOrder === undefined &&
            !inbox.seededPending
          )
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 observed an inbox change without its enqueue event; refusing to attribute work across the event boundary.";
        } else if (event.type === "execution_started") {
          if (
            lifecycle.startedOrder !== undefined &&
            (safeBaselineCursor === undefined ||
              (lifecycle.startedOrder > safeBaselineCursor &&
                order > safeBaselineCursor))
          ) {
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 started a second execution before the first reached a terminal event; refusing to attribute work across the event boundary.";
          }
          lifecycle.startedOrder = order;
          const hasEnqueuedWork = [...lifecycle.inboxes.values()].some(
            (inbox) =>
              inbox.cancelledOrder === undefined &&
              inbox.completedOrder === undefined &&
              ((inbox.enqueuedOrder !== undefined &&
                inbox.enqueuedOrder < order &&
                (safeBaselineCursor === undefined ||
                  order <= safeBaselineCursor ||
                  inbox.enqueuedOrder > safeBaselineCursor)) ||
                inbox.seededPending === true),
          );
          if (
            !hasEnqueuedWork &&
            (safeBaselineCursor === undefined || order > safeBaselineCursor)
          )
            lifecycle.unsafeEvidence ??=
              "OpenCode v2 observed execution without a certified inbox enqueue; refusing to attribute work across the event boundary.";
        } else if (event.type === "execution_terminal") {
          const startedOrder = lifecycle.startedOrder;
          completeExecutionTerminal(order, event, startedOrder);
          lifecycle.startedOrder = undefined;
        }
      };
      const reconcilePendingTerminal = () => {
        const pending = lifecycle.pendingTerminal;
        if (!pending) return;
        lifecycle.pendingTerminal = undefined;
        completeExecutionTerminal(pending.order, pending.terminal, pending.startedOrder);
      };
      const hasUnsafeCompetingInbox = (beforeOrder?: number) =>
        [...lifecycle.inboxes.entries()].some(([inboxID, inbox]) => {
          if (inboxID === lifecycle.receiptID) return false;
          if (inbox.ownedShellCompletion) return false;
          const appearedOrder = Math.min(
            inbox.enqueuedOrder ?? Infinity,
            inbox.deliveredOrder ?? Infinity,
            inbox.changedOrder ?? Infinity,
          );
          if (!Number.isFinite(appearedOrder)) return false;
          const resolvedOrder = Math.min(
            inbox.completedOrder ?? Infinity,
            inbox.cancelledOrder ?? Infinity,
          );
          const baseline = beforeOrder ?? -Infinity;
          return (
            appearedOrder > baseline ||
            (Number.isFinite(resolvedOrder) && resolvedOrder > baseline) ||
            (inbox.lastOrder ?? appearedOrder) > baseline
          );
        });
      const checkLifecycle = () => {
        if (lifecycle.unsafeEvidence) {
          lifecycle.failure = lifecycle.unsafeEvidence;
          finishLifecycle({ kind: "conflict", error: lifecycle.failure });
          return;
        }
        if (
          lifecycle.pendingTerminal ||
          unclassifiedShellInboxIDs().length > 0
        )
          return;
        if (lifecycle.receiptID) {
          if (hasUnsafeCompetingInbox(safeBaselineCursor)) {
            lifecycle.failure =
              "Another prompt entered the OpenCode session during result attribution; the response cannot be attributed safely.";
            finishLifecycle({ kind: "conflict", error: lifecycle.failure });
            return;
          }
          const ownInbox = lifecycle.inboxes.get(lifecycle.receiptID);
          if (ownInbox?.completedOrder !== undefined && ownInbox.terminal) {
            finishLifecycle({ kind: "complete", terminal: ownInbox.terminal });
          }
        }
      };
      const reconcileUnclassifiedShellNotifications = async () => {
        const inboxIDs = unclassifiedShellInboxIDs();
        if (inboxIDs.length === 0) return;
        try {
          const messages = await transport.getSessionMessages(
            sessionId,
            directory,
            operationSignal,
          );
          rememberShellIDsFromMessages(messages);
          for (const [inboxID, inbox] of lifecycle.inboxes)
            if (inbox.item) setInboxItem(inboxID, inbox.item);
        } catch (error) {
          if (operationSignal?.aborted || isAbortError(error)) throw error;
          warnIfVerbose(
            "[adapter] Could not reconcile shell ownership from the terminal message snapshot",
            error,
          );
        }
        for (const inboxID of inboxIDs) {
          if (unclassifiedShellInboxIDs().includes(inboxID))
            checkedUnclassifiedShellInboxIDs.add(inboxID);
        }
        reconcilePendingTerminal();
        checkLifecycle();
      };
      const pendingPermissionEvents = new Map<
        string,
        { event: StreamEvent; order: number }
      >();
      const ownedContinuationPermissionBoundary = () => {
        if (lifecycle.startedOrder === undefined) return undefined;
        const deliveredOrders = [...lifecycle.inboxes.values()]
          .filter(
            (inbox) =>
              inbox.ownedShellCompletion !== undefined &&
              inbox.completedOrder === undefined &&
              inbox.cancelledOrder === undefined &&
              inbox.deliveredOrder !== undefined,
          )
          .flatMap((inbox) => inbox.deliveredOrder === undefined ? [] : [inbox.deliveredOrder]);
        return deliveredOrders.length > 0
          ? Math.min(...deliveredOrders)
          : undefined;
      };
      const reconcilePendingPermissionEvents = async () => {
        if (
          transport.protocol !== "v2" ||
          lifecycle.failure ||
          unclassifiedShellInboxIDs().length > 0
        )
          return;
        checkLifecycle();
        if (lifecycle.failure || hasUnsafeCompetingInbox(safeBaselineCursor)) return;
        const receiptBoundary = !lifecycle.settled && lifecycle.receiptID
          ? lifecycle.inboxes.get(lifecycle.receiptID)?.enqueuedOrder
          : undefined;
        const boundaries = [receiptBoundary, ownedContinuationPermissionBoundary()]
          .filter((value): value is number => value !== undefined);
        if (boundaries.length === 0) return;
        const permissionBoundary = Math.min(...boundaries);
        for (const [permissionId, pending] of pendingPermissionEvents) {
          if (lifecycle.failure) return;
          if (pending.order > permissionBoundary) {
            pendingPermissionEvents.delete(permissionId);
            await replyToPermission(pending.event);
          }
        }
      };
      const observeEnvelope = async (
        envelope: OpenCodeTransportEventEnvelope,
      ) => {
        if (transport.protocol === "v2" && envelope.coverageGap) {
          lifecycle.failure =
            "OpenCode v2 event history has an unaccounted durable sequence gap; the response cannot be attributed safely.";
          finishLifecycle({ kind: "conflict", error: lifecycle.failure });
          wakeLifecycleWaiters();
          return;
        }
        if (
          transport.protocol === "v2" &&
          typeof envelope.cursor === "number"
        ) {
          if (lastCursor !== undefined && envelope.cursor <= lastCursor) return;
          if (
            lastCursor !== undefined &&
            envelope.cursor !== lastCursor + 1 &&
            envelope.observedAfter !== lastCursor
          ) {
            lifecycle.failure =
              "OpenCode v2 event history has an unaccounted durable sequence gap; the response cannot be attributed safely.";
            finishLifecycle({ kind: "conflict", error: lifecycle.failure });
            wakeLifecycleWaiters();
            return;
          }
          lastCursor = envelope.cursor;
        } else if (
          typeof envelope.cursor === "number" &&
          (lastCursor === undefined || envelope.cursor > lastCursor)
        ) {
          lastCursor = envelope.cursor;
        }
        if (!envelope.event) return;
        const event = envelope.event;
        const eventOrder =
          typeof envelope.cursor === "number"
            ? envelope.cursor
            : lifecycle.eventOrder + 1;
        if (this.isTransportLifecycleEvent(event)) {
          recordLifecycleEvent(event, envelope.cursor);
        } else {
          lifecycle.eventOrder = Math.max(lifecycle.eventOrder + 1, eventOrder);
          const streamEvent = event as StreamEvent;
          if (
            streamEvent.type === "tool" &&
            streamEvent.sessionId === sessionId &&
            streamEvent.messageId &&
            streamEvent.callId &&
            (streamEvent.tool === "shell" || streamEvent.tool === "bash") &&
            typeof streamEvent.metadata?.shellID === "string" &&
            streamEvent.metadata.shellID.length > 0
          ) {
            rememberShellID(streamEvent.metadata.shellID);
            for (const [inboxID, inbox] of lifecycle.inboxes) {
              if (inbox.item) setInboxItem(inboxID, inbox.item);
            }
            reconcilePendingTerminal();
          }
          const beforeV2Dispatch =
            transport.protocol === "v2" && !v2DispatchStarted;
          if (!beforeV2Dispatch) {
            rememberStreamText(streamEvent);
            promptOptions.onEvent?.(streamEvent);
            if (
              transport.protocol === "v1" &&
              streamEvent.type === "done" &&
              !streamDoneObserved
            ) {
              streamDoneObserved = true;
              if (snapshotBaselineIds) {
                void this.readAssistantSnapshotWithRetry(
                  sessionId,
                  undefined,
                  4,
                  75,
                  operationSignal,
                  snapshotBaselineIds,
                  directory,
                  transport,
                )
                  .then((snapshot) =>
                    resolveStreamDoneResponse?.(
                      snapshot.responseText ||
                        buildStreamedTextResponse() ||
                        null,
                    ),
                  )
                  .catch((error) => {
                    if (isAbortError(error)) {
                      resolveStreamDoneResponse?.(null);
                      return;
                    }
                    warnIfVerbose(
                      "[adapter] Snapshot retry failed after stream done, falling back to streamed text",
                      error,
                    );
                    resolveStreamDoneResponse?.(
                      buildStreamedTextResponse() || null,
                    );
                  });
              } else {
                resolveStreamDoneResponse?.(
                  buildStreamedTextResponse() || null,
                );
              }
            }
          }
          if (
            streamEvent.type === "permission" &&
            streamEvent.action === "asked" &&
            promptOptions.autoApprovePermissions &&
            streamEvent.permissionId &&
            !preIdlePermissionIDs.has(`${streamEvent.sessionId}\u0000${streamEvent.permissionId}`) &&
            !handledPermissionIds.has(`${streamEvent.sessionId}\u0000${streamEvent.permissionId}`)
          ) {
            const observedKey = `${streamEvent.sessionId}\u0000${streamEvent.permissionId}`;
            if (!permissionObservedAt.has(observedKey)) permissionObservedAt.set(observedKey, Date.now());
            if (transport.protocol === "v2" || beforeV2Dispatch) {
              pendingPermissionEvents.set(`${streamEvent.sessionId}\u0000${streamEvent.permissionId}`, {
                event: streamEvent,
                order: eventOrder,
              });
            } else {
              await replyToPermission(streamEvent);
            }
          }
        }
        if (
          event.type === "execution_terminal" &&
          unclassifiedShellInboxIDs().length > 0
        )
          await reconcileUnclassifiedShellNotifications();
        checkLifecycle();
        await reconcilePendingPermissionEvents();
        wakeLifecycleWaiters();
      };
      let bootstrapLifecycleRecorded = false;
      const activateV2SubscriptionObserver = async () => {
        if (transport.protocol !== "v2") return;
        if (
          !bootstrapLifecycleRecorded &&
          bootstrapHistory?.coverageComplete === true
        ) {
          const historicalLifecycle = [...bootstrapHistory.events].sort(
            (left, right) =>
              (left.cursor ?? -Infinity) - (right.cursor ?? -Infinity),
          );
          for (const envelope of historicalLifecycle) {
            if (envelope.coverageGap)
              throw new Error(
                "OpenCode v2 event history has an unaccounted durable sequence gap; the response cannot be attributed safely.",
              );
            if (
              envelope.event &&
              this.isTransportLifecycleEvent(envelope.event)
            ) {
              recordLifecycleEvent(envelope.event, envelope.cursor);
            }
          }
          bootstrapLifecycleRecorded = true;
          checkLifecycle();
        }
        preflightLifecycleActive = true;
        while (true) {
          const queued = preflightEnvelopes
            .splice(0)
            .sort(
              (left, right) =>
                (left.cursor ?? -Infinity) - (right.cursor ?? -Infinity),
            );
          if (queued.length === 0) {
            liveSubscriptionObserver = observeEnvelope;
            break;
          }
          for (const envelope of queued) await observeEnvelope(envelope);
        }
        if (preflightCoverageGap) {
          throw new Error(
            "OpenCode v2 event history has an unaccounted durable sequence gap; the response cannot be attributed safely.",
          );
        }
      };

      const readCertifiedV2Log = async (
        after: number,
        purpose: string,
      ): Promise<OpenCodeSessionLog> => {
        let log: OpenCodeSessionLog | undefined;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            log = await transport.readSessionLog(sessionId, after, operationSignal);
            break;
          } catch (error) {
            if (operationSignal?.aborted || isAbortError(error)) throw error;
            if (attempt === 3) throw new Error(
              `OpenCode v2 history is unavailable ${purpose}: ${getErrorMessage(error)}`,
              { cause: error },
            );
            await this.raceWithSignal(delay(75), operationSignal);
          }
        }
        if (
          !log ||
          !hasSafeV2LogWatermark(after, log) ||
          (log.coverageComplete === true &&
            !hasCompleteV2LogCoverage(after, log))
        ) {
          throw new Error(
            `OpenCode v2 history watermark is unavailable ${purpose}; durable event sequences cannot certify the prompt`,
          );
        }
        return log;
      };
      const syncV2LifecycleLog = async (after: number, purpose: string) => {
        const log = await readCertifiedV2Log(after, purpose);
        if (
          !preflightCoverageGap &&
          lastCursor !== undefined &&
          lastCursor >= log.cursor!
        ) {
          preflightCursor = Math.max(preflightCursor ?? -Infinity, lastCursor);
        }
        if ((lastCursor ?? -Infinity) < log.cursor!) {
          try {
            await waitForV2StreamCoverage(log.cursor!, purpose);
          } catch (error) {
            if (operationSignal?.aborted || isAbortError(error)) throw error;
            if (preflightCoverageGap || !hasCompleteV2LogCoverage(after, log)) {
              throw new Error(
                `OpenCode v2 history and live event stream are incomplete ${purpose}; durable event sequences cannot certify the prompt`,
              );
            }
            for (const envelope of log.events) await observeEnvelope(envelope);
            if (typeof log.cursor === "number") {
              preflightCursor = Math.max(
                preflightCursor ?? -Infinity,
                log.cursor,
              );
              lastCursor = Math.max(lastCursor ?? -Infinity, log.cursor);
            }
          }
        }
        return log;
      };

      const waitForLifecycleChange = async () => {
        if (v2StreamEnded) {
          await this.raceWithSignal(delay(200), operationSignal);
          return;
        }
        let wake = () => {};
        const changed = new Promise<void>((resolve) => {
          wake = () => {
            lifecycleChangeWaiters.delete(wake);
            resolve();
          };
          lifecycleChangeWaiters.add(wake);
          if (v2StreamEnded) wake();
        });
        try {
          await this.raceWithSignal(changed, operationSignal);
        } finally {
          lifecycleChangeWaiters.delete(wake);
        }
      };

      const findOwnedExecutionAfter = (order: number) =>
        lifecycle.executions.find(
          (execution) =>
            execution.order > order &&
            execution.inboxIDs.some((inboxID) =>
              Boolean(lifecycle.inboxes.get(inboxID)?.ownedShellCompletion),
            ),
        );

      const hasUnresolvedOwnedShellNotification = () =>
        [...lifecycle.inboxes.values()].some(
          (inbox) =>
            inbox.ownedShellCompletion !== undefined &&
            inbox.completedOrder === undefined &&
            inbox.cancelledOrder === undefined &&
            (inbox.enqueuedOrder !== undefined ||
              inbox.deliveredOrder !== undefined ||
              inbox.seededPending === true),
        );

      const waitForOwnedContinuationAfter = async (order: number) => {
        while (true) {
          if (lifecycle.failure) throw new Error(lifecycle.failure);
          const completed = findOwnedExecutionAfter(order);
          if (completed) return completed;
          if (!hasUnresolvedOwnedShellNotification()) return undefined;

          if (v2StreamEnded) {
            const cursor = lastCursor;
            if (cursor === undefined) {
              throw new Error(
                "OpenCode v2 history is unavailable; an owned shell continuation cannot be attributed without a durable event cursor",
              );
            }
            await syncV2LifecycleLog(
              cursor,
              "while following an owned shell completion",
            );
            if (transport.getPendingPermissions)
              for (const envelope of await transport.getPendingPermissions(sessionId, directory, operationSignal))
                await observeEnvelope(envelope);
            if (
              !lifecycle.failure &&
              !findOwnedExecutionAfter(order) &&
              hasUnresolvedOwnedShellNotification()
            )
              await waitForLifecycleChange();
          } else {
            await waitForLifecycleChange();
          }
        }
      };

      const throwForExecutionFailure = (
        terminal: Extract<
          OpenCodeTransportEvent,
          { type: "execution_terminal" }
        >,
      ) => {
        if (terminal.outcome === "interrupted") {
          const error = new Error(
            "OpenCode interrupted the accepted prompt before it completed",
          );
          error.name = "OpenCodeSessionInterrupted";
          throw error;
        }
        if (terminal.outcome === "failed") {
          const summary = summarizeModelErrorForLog(
            terminal.error,
            getErrorMessage(terminal.error),
          );
          const error = new Error(
            summary.message || "OpenCode execution failed",
            { cause: terminal.error },
          );
          Object.assign(error, {
            details: terminal.error,
            sessionError: terminal.error,
            modelErrorDetails: summary.details,
          });
          error.name = "OpenCodeSessionError";
          throw error;
        }
      };

      if (transport.protocol === "v2") {
        await activateV2SubscriptionObserver();
        await syncV2LifecycleLog(
          lastCursor ?? safeBaselineCursor!,
          "while capturing the post-idle message baseline",
        );
        if (preflightCoverageGap) {
          throw new Error(
            "OpenCode v2 event history has an unaccounted durable sequence gap; the response cannot be attributed safely.",
          );
        }
        checkLifecycle();
        if (lifecycle.failure) throw new Error(lifecycle.failure);
        if (hasUnsafeCompetingInbox(safeBaselineCursor)) {
          throw new Error(
            "Another OpenCode inbox remains uncompleted after the prior turn; refusing to dispatch into a session with competing work.",
          );
        }
      }
      if (transport.protocol === "v1") {
        liveSubscriptionObserver = observeEnvelope;
        streamDrain = this.consumeTransportEvents(
          subscription,
          (envelope) => observeSubscriptionEnvelope(envelope),
          streamSignal,
          transport.protocol,
          sessionId,
        );
      }

      const reconcileAcceptedPromptAfterSnapshot = async () => {
        if (transport.protocol !== "v2" || !lifecycle.receiptID) return;
        if (lifecycle.failure) throw new Error(lifecycle.failure);
        const cursor = lastCursor;
        if (cursor === undefined) {
          throw new Error(
            "OpenCode v2 history is unavailable; the accepted prompt snapshot cannot be attributed without a durable event cursor",
          );
        }

        await syncV2LifecycleLog(
          cursor,
          "while certifying the accepted prompt snapshot",
        );
        if (lifecycle.failure) throw new Error(lifecycle.failure);
      };

      if (promptOptions.permission && transport.protocol === "v2") {
        operation = "applying OpenCode session permissions";
        try {
          await transport.updateSession(
            sessionId,
            directory,
            { permission: promptOptions.permission },
            operationSignal,
          );
        } catch (error) {
          if (isAbortError(error) || operationSignal?.aborted) throw error;
          throw new Error(
            `Failed to apply OpenCode session permissions: ${getErrorMessage(error)}. ` +
              "Session permission updates require a current OpenCode server; upgrade OpenCode, then restart LoopTroop (`looptroop restart`) or the OpenCode server it uses.",
            { cause: error },
          );
        }
      }
      if (transport.protocol === "v2") {
        operation = "checking session history before sending the prompt";
        if (lastCursor === undefined) {
          throw new Error(
            "OpenCode v2 history is unavailable; refusing to dispatch without a durable event cursor",
          );
        }
        await syncV2LifecycleLog(lastCursor, "before dispatch");
        if (preflightCoverageGap) {
          throw new Error(
            "OpenCode v2 event history has an unaccounted durable sequence gap; the response cannot be attributed safely.",
          );
        }
        if (hasUnsafeCompetingInbox(safeBaselineCursor)) {
          throw new Error(
            "Another prompt entered the OpenCode session before dispatch; the response cannot be attributed safely.",
          );
        }
      }
      if (permissionReplyFailure) throw permissionReplyFailure;
      if (lifecycle.failure) throw new Error(lifecycle.failure);

      const dispatchRequest: OpenCodePromptRequest = {
        sessionId,
        directory,
        parts,
        ...(model ? { model } : {}),
        ...(promptOptions.agent ? { agent: promptOptions.agent } : {}),
        ...(promptOptions.variant ? { variant: promptOptions.variant } : {}),
        ...(promptOptions.system ? { system: promptOptions.system } : {}),
        ...(typeof promptOptions.noReply === "boolean"
          ? { noReply: promptOptions.noReply }
          : {}),
        ...("tools" in promptOptions && promptOptions.tools
          ? { tools: promptOptions.tools as Record<string, boolean> }
          : {}),
      };
      attempt.dispatchStarted = true;
      if (transport.protocol === "v2") v2DispatchStarted = true;
      operation = transport.protocol === "v1"
        ? "sending the prompt or waiting for its response"
        : "sending the prompt and confirming its receipt";
      serverOperation = false;
      const dispatchPromise = transport.dispatchPrompt(
        dispatchRequest,
        dispatchSignal,
      );
      let dispatched: PromptDispatch | undefined;
      let responseText = "";
      let acceptedResponseTerminalOrder: number | undefined;
      if (transport.protocol === "v1") {
        const firstResult = await Promise.race([
          this.raceWithSignal(dispatchPromise, dispatchSignal).then(
            (value) => ({ kind: "dispatched" as const, value }),
          ),
          streamDoneResponse.then((value) => ({
            kind: "stream" as const,
            value,
          })),
        ]);
        if (firstResult.kind === "stream" && firstResult.value) {
          responseText = firstResult.value;
          dispatchAbortController.abort();
          void dispatchPromise.catch(() => undefined);
        } else if (firstResult.kind === "dispatched") {
          dispatched = firstResult.value;
        } else {
          dispatched = await this.raceWithSignal(
            dispatchPromise,
            dispatchSignal,
          );
        }
      } else {
        // The v2 transport marks a failed prompt POST as receipt-unknown. Let
        // its bounded, signal-aware request settle so that ambiguity cannot be
        // mistaken for a definite cancellation and retried blindly.
        dispatched = await dispatchPromise;
      }
      if (permissionReplyPending) await permissionReplyPending;
      if (permissionReplyFailure) throw permissionReplyFailure;
      if (transport.protocol === "v1") {
        await this.waitForStreamDrain(streamDrain);
        streamDrainWaited = true;
        if (permissionReplyFailure) throw permissionReplyFailure;
      }
      if (dispatched?.kind === "accepted") {
        if (promptOptions.noReply === true) return "";
        operation = "waiting for the accepted prompt to finish";
        lifecycle.receiptID = dispatched.receipt.inboxID;
        checkLifecycle();
        await reconcilePendingPermissionEvents();
        const terminal = await this.waitForAcceptedPrompt(
          transport,
          sessionId,
          dispatched,
          lifecycleResult,
          streamDrain!,
          observeEnvelope,
          () => lastCursor,
          directory,
          operationSignal,
        );
        throwForExecutionFailure(terminal);
        operation = "collecting the completed response";
        const acceptedInbox = lifecycle.inboxes.get(
          dispatched.receipt.inboxID,
        );
        const acceptedTerminalOrder = acceptedInbox?.completedOrder;
        if (acceptedTerminalOrder === undefined) {
          throw new Error(
            "OpenCode v2 completed the accepted prompt without a certified terminal cursor",
          );
        }
        let terminalOrder: number = acceptedTerminalOrder;
        while (true) {
          const snapshot = await this.readAssistantSnapshotWithRetry(
            sessionId,
            undefined,
            4,
            75,
            operationSignal,
            snapshotBaselineIds,
            directory,
            transport,
          );
          // Reconcile durable events after the snapshot too: a dropped SSE stream
          // can hide another inbox while the newest assistant message changes.
          await reconcileAcceptedPromptAfterSnapshot();
          const ownedContinuation = transport.protocol === "v2"
            ? await waitForOwnedContinuationAfter(terminalOrder)
            : undefined;
          if (ownedContinuation) {
            throwForExecutionFailure(ownedContinuation.terminal);
            terminalOrder = ownedContinuation.order;
            continue;
          }
          if (snapshot.responseMeta.latestAssistantWasStale) {
            throw new Error(
              "OpenCode completed the accepted prompt but the newest assistant snapshot is stale",
            );
          }
          if (snapshot.responseMeta.latestAssistantHasError) {
            const error = new Error(
              snapshot.responseMeta.latestAssistantError ??
                "OpenCode assistant response failed",
            );
            Object.assign(error, {
              details: snapshot.responseMeta.latestAssistantErrorInfo,
            });
            error.name = "OpenCodeSessionError";
            throw error;
          }
          responseText = snapshot.responseText;
          acceptedResponseTerminalOrder = terminalOrder;
          break;
        }
      } else if (dispatched) {
        operation = "collecting the completed response";
        const completedMessage = dispatched.message;
        if (
          !completedMessage.id ||
          !baselineMessageIds.has(completedMessage.id)
        ) {
          responseText = completedMessage.content?.trim() ?? "";
        }
        if (!responseText) {
          if (snapshotBaselineIds) {
            try {
              const snapshot = await this.readAssistantSnapshotWithRetry(
                sessionId,
                completedMessage.id || undefined,
                4,
                75,
                operationSignal,
                snapshotBaselineIds,
                directory,
                transport,
              );
              responseText = snapshot.responseText;
            } catch (error) {
              if (isAbortError(error)) throw error;
              warnIfVerbose(
                "[adapter] Snapshot read failed after prompt, falling back to streamed text",
                error,
              );
              responseText = buildStreamedTextResponse();
            }
          } else {
            responseText = buildStreamedTextResponse();
          }
        }
        if (!responseText) responseText = buildStreamedTextResponse();
      }

      if (!responseText && latestSessionErrorEvent) {
        const summary = summarizeModelErrorForLog(
          latestSessionErrorEvent.details ?? latestSessionErrorEvent.error,
          latestSessionErrorEvent.error,
        );
        const error = new Error(summary.message);
        Object.assign(error, {
          details: latestSessionErrorEvent.details,
          sessionError: latestSessionErrorEvent.error,
          modelErrorDetails: summary.details,
        });
        error.name = "OpenCodeSessionError";
        throw error;
      }
      if (responseText && looksLikePromptEcho(responseText)) {
        if (transport.protocol === "v1" && !snapshotBaselineIds) {
          const streamedResponse = buildStreamedTextResponse();
          responseText =
            streamedResponse && !looksLikePromptEcho(streamedResponse)
              ? streamedResponse
              : "";
        } else if (transport.protocol === "v1" && !streamDoneObserved) {
          const streamClose = await this.raceWithSignal(
            Promise.race([
              streamDoneResponse.then((value) => ({
                kind: "done" as const,
                value,
              })),
              streamDrain!.then(() => ({ kind: "closed" as const })),
            ]),
            operationSignal,
          );
          const terminalText =
            streamClose.kind === "done"
              ? streamClose.value
              : streamDoneObserved
                ? await this.raceWithSignal(streamDoneResponse, operationSignal)
                : await this.readAssistantSnapshotWithRetry(
                    sessionId,
                    undefined,
                    2,
                    75,
                    operationSignal,
                    snapshotBaselineIds,
                    directory,
                    transport,
                  )
                    .then(
                      (snapshot) =>
                        snapshot.responseText ||
                        buildStreamedTextResponse() ||
                        null,
                    )
                    .catch((error) => {
                      if (operationSignal?.aborted || isAbortError(error))
                        throw error;
                      warnIfVerbose(
                        "[adapter] Snapshot retry failed during v1 echo recovery, falling back to streamed text",
                        error,
                      );
                      return buildStreamedTextResponse() || null;
                    });
          if (terminalText) responseText = terminalText;
        } else {
          while (true) {
            const snapshot = await this.readAssistantSnapshotWithRetry(
              sessionId,
              undefined,
              2,
              75,
              operationSignal,
              snapshotBaselineIds,
              directory,
              transport,
            );
            await reconcileAcceptedPromptAfterSnapshot();
            const ownedContinuation = transport.protocol === "v2" &&
              acceptedResponseTerminalOrder !== undefined
              ? await waitForOwnedContinuationAfter(
                  acceptedResponseTerminalOrder,
                )
              : undefined;
            if (ownedContinuation) {
              throwForExecutionFailure(ownedContinuation.terminal);
              acceptedResponseTerminalOrder = ownedContinuation.order;
              continue;
            }
            if (snapshot.responseMeta.latestAssistantWasStale) {
              throw new Error(
                "OpenCode completed the accepted prompt but the newest assistant snapshot is stale",
              );
            }
            if (snapshot.responseMeta.latestAssistantHasError) {
              const error = new Error(
                snapshot.responseMeta.latestAssistantError ??
                  "OpenCode assistant response failed",
              );
              Object.assign(error, {
                details: snapshot.responseMeta.latestAssistantErrorInfo,
              });
              error.name = "OpenCodeSessionError";
              throw error;
            }
            if (snapshot.responseText) responseText = snapshot.responseText;
            break;
          }
        }
      }
      if (!responseText)
        warnIfVerbose(
          `[adapter] promptSession: OpenCode returned empty response for session=${sessionId}`,
        );
      return responseText;
    } catch (err) {
      const attachPromptDiagnostics = (error: Error) => {
        Object.assign(error, { openCodeOperation: (error as Error & { openCodeOperation?: string }).openCodeOperation ?? operation });
        return attachOpenCodeBlockedErrorDiagnostics(error, buildOpenCodeBlockedErrorDiagnostics({
          error,
          ...(serverOperation ? { errorSource: "opencode_server" as const } : {}),
          modelId: model ? `${model.providerID}/${model.modelID}` : undefined,
          sessionId,
        }));
      };
      if (permissionReplyFailure) throw attachPromptDiagnostics(permissionReplyFailure);
      if (err instanceof OpenCodePromptReceiptUnavailableError) {
        const causeDetails = extractModelErrorInfo(err);
        const error = operationSignal?.aborted
          ? operationSignal.reason instanceof Error
            ? operationSignal.reason
            : new DOMException("The operation was aborted", "AbortError")
          : new Error(`Failed to prompt OpenCode session: ${err.message}`, {
              cause: err,
            });
        Object.assign(error, {
          ...(!operationSignal?.aborted ? { name: err.name } : {}),
          openCodePromptReceiptUnavailable: true,
          blockedErrorDiagnostics: {
            kind: "runtime" as const,
            source: "opencode" as const,
            summary: err.message,
            operation,
            transportCode: causeDetails?.transportCode,
            causeMessage: causeDetails?.causeMessage,
            ...(model
              ? { modelId: `${model.providerID}/${model.modelID}` }
              : {}),
            sessionId,
          },
          blockedErrorCodes: [],
          details: err.cause ?? err,
        });
        throw error;
      }
      if (isAbortError(err)) throw err;
      if (
        err instanceof Error &&
        (err.name === "OpenCodeSessionError" ||
          err.name === "OpenCodeSessionInterrupted")
      )
        throw Object.assign(err, { openCodeOperation: operation });
      const enriched = enrichGenericOpenCodeProviderError(err, sessionId);
      if (enriched) {
        const error = new Error(
          `Failed to prompt OpenCode session: ${enriched.message}`,
          { cause: err },
        );
        Object.assign(error, {
          details: enriched.details,
          modelErrorDetails: enriched.details,
        });
        throw attachPromptDiagnostics(error);
      }
      if (promptSignal?.aborted) throw err;
      if (operationSignal?.aborted && operationSignal.reason instanceof Error)
        throw operationSignal.reason;
      throw attachPromptDiagnostics(new Error(
        `Failed to prompt OpenCode session: ${getErrorMessage(err)}`,
        { cause: err },
      ));
    } finally {
      streamAbortController?.abort();
      if (permissionReplyFailure && permissionReplyPending)
        await permissionReplyPending.catch(() => undefined);
      if (streamDrain !== undefined && !streamDrainWaited)
        await this.waitForStreamDrain(streamDrain);
      this.activePromptSessions.delete(sessionId);
      endPromptActivity?.();
    }
  }

  async listSessions(signal?: AbortSignal): Promise<Session[]> {
    return await (await this.getTransport(signal)).listSessions(signal);
  }

  async listAllSessionIds(
    signal?: AbortSignal,
  ): Promise<ReadonlySet<string> | null> {
    const transport = await this.getTransport(signal);
    // v1 lists only the server's own project and does not page, so it cannot
    // say which sessions are gone.
    return transport.listAllSessionIds
      ? await transport.listAllSessionIds(signal)
      : null;
  }

  async getSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Session | null> {
    return await this.getSessionWithTransport(
      sessionId,
      signal,
      await this.getTransport(signal),
    );
  }

  private async getSessionWithTransport(
    sessionId: string,
    signal: AbortSignal | undefined,
    transport: OpenCodeTransport,
  ): Promise<Session | null> {
    try {
      const session = await transport.getSession(sessionId, signal);
      if (session && session.directory)
        this.sessionDirectories.set(session.id, session.directory);
      return session;
    } catch (err) {
      if (isAbortError(err)) throw err;
      // A textual "404" or "session not found" is not enough to prove that
      // the remote session is gone. SDK transport errors often preserve the
      // server's message while losing its HTTP status; only the exact status
      // is safe to treat as an already-stopped session.
      if (this.isConfirmedSessionNotFoundError(err)) return null;
      throw err;
    }
  }

  async getSessionMessages(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Message[]> {
    const transport = await this.getTransport(signal);
    const directory = await this.resolveSessionDirectory(
      sessionId,
      signal,
      transport,
    );
    return await this.getSessionMessagesWithTransport(
      sessionId,
      directory,
      signal,
      transport,
    );
  }

  private async getSessionMessagesWithTransport(
    sessionId: string,
    directory: string | undefined,
    signal: AbortSignal | undefined,
    transport: OpenCodeTransport,
  ): Promise<Message[]> {
    try {
      return await transport.getSessionMessages(sessionId, directory, signal);
    } catch (err) {
      // `[]` has to mean "the list succeeded and was empty". Swallowing a
      // cancellation or a 5xx here made a failed read look like a completed
      // turn with no output, and `readAssistantSnapshotWithRetry` then retried
      // three more times and returned an empty snapshot as if it were real.
      if (signal?.aborted || isAbortError(err)) throw err;
      warnIfVerbose(
        `[adapter] getSessionMessages failed for session=${sessionId}`,
        err,
      );
      throw err;
    }
  }

  async listPendingQuestions(
    projectPath?: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<OpenCodeQuestionRequest[]> {
    const transport = await this.getTransport(signal);
    const directory = sessionId
      ? await this.requireSessionDirectory(sessionId, signal, transport)
      : projectPath;
    const requests = await transport.listPendingQuestions(
      projectPath,
      sessionId,
      directory,
      signal,
    );
    for (const request of requests) {
      this.questionSessions.set(request.id, request.sessionID);
      if (sessionId && directory)
        this.questionDirectories.set(request.id, directory);
    }
    return requests;
  }

  async replyQuestion(
    requestId: string,
    answers: OpenCodeQuestionAnswer[],
    _projectPath?: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<void> {
    const transport = await this.getTransport(signal);
    const directory = await this.resolveQuestionDirectory(
      requestId,
      sessionId,
      signal,
      transport,
    );
    const ownerSessionId = sessionId ?? this.questionSessions.get(requestId);
    if (!ownerSessionId)
      throw new Error(
        `OpenCode question ${requestId} has no trusted session owner`,
      );
    await transport.replyQuestion(
      ownerSessionId,
      requestId,
      answers,
      directory,
      signal,
    );
    this.forgetQuestion(requestId);
  }

  async rejectQuestion(
    requestId: string,
    _projectPath?: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<void> {
    const transport = await this.getTransport(signal);
    const directory = await this.resolveQuestionDirectory(
      requestId,
      sessionId,
      signal,
      transport,
    );
    const ownerSessionId = sessionId ?? this.questionSessions.get(requestId);
    if (!ownerSessionId)
      throw new Error(
        `OpenCode question ${requestId} has no trusted session owner`,
      );
    await transport.rejectQuestion(
      ownerSessionId,
      requestId,
      directory,
      signal,
    );
    this.forgetQuestion(requestId);
  }

  async abortSession(
    sessionId: string,
    options?: { retire?: boolean },
  ): Promise<boolean> {
    try {
      const transport = await this.getTransport();
      // A session may have been removed by OpenCode between the prompt and
      // cleanup. A confirmed 404 is already the desired terminal state; an
      // unavailable lookup, an untrusted directory, or any other failure is
      // not evidence that the remote session stopped.
      let directory = this.sessionDirectories.get(sessionId);
      if (!directory) {
        const session = await this.getSessionWithTransport(
          sessionId,
          undefined,
          transport,
        );
        if (!session) {
          this.forgetSessionDirectory(sessionId);
          return true;
        }
        directory = session.directory;
        if (!directory) return false;
      }
      const stopped = options?.retire && transport.protocol === "v2"
        ? await transport.retireSession?.(sessionId, directory) ?? false
        : await transport.interruptSession(sessionId, directory);
      if (stopped) this.forgetSessionDirectory(sessionId);
      return stopped;
    } catch (error) {
      if (this.isConfirmedSessionNotFoundError(error)) {
        this.forgetSessionDirectory(sessionId);
        return true;
      }
      if (options?.retire) throw error;
      return false;
    }
  }

  async deleteSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    const transport = await this.getTransport(signal);
    let directory = this.sessionDirectories.get(sessionId);
    if (!directory) {
      const session = await this.getSessionWithTransport(sessionId, signal, transport);
      if (!session) {
        this.forgetSessionDirectory(sessionId);
        return;
      }
      directory = session.directory;
      if (!directory)
        throw new Error(`OpenCode session ${sessionId} has no trusted worktree directory`);
    }
    await transport.deleteSession(sessionId, directory, signal);
    this.forgetSessionDirectory(sessionId);
  }

  forgetSessionDirectory(sessionId: string): void {
    this.sessionDirectories.delete(sessionId);
    for (const [requestId, ownerSessionId] of this.questionSessions) {
      if (ownerSessionId === sessionId) this.forgetQuestion(requestId);
    }
  }

  async *subscribeToEvents(
    sessionId: string,
    signal?: AbortSignal,
    stepFinishSafetyMs?: number,
  ): AsyncGenerator<StreamEvent> {
    const transport = await this.getTransport(signal);
    const directory = await this.resolveSessionDirectory(
      sessionId,
      signal,
      transport,
    );
    const subscription = await transport.subscribeToEvents(
      sessionId,
      directory,
      signal,
      stepFinishSafetyMs,
    );
    for await (const envelope of subscription.events) {
      if (!envelope.event) continue;
      const event = envelope.event;
      if (event.type === "execution_terminal") {
        if (event.outcome === "succeeded") yield { type: "done", sessionId };
        else {
          yield {
            type: "session_error",
            sessionId,
            error:
              event.outcome === "failed"
                ? getErrorMessage(event.error)
                : "OpenCode execution was interrupted",
            details: event.error,
          };
        }
        return;
      }
      if (this.isTransportLifecycleEvent(event)) continue;
      yield event;
      if (event.type === "done") return;
    }
  }

  async assembleBeadContext(
    ticketId: string,
    beadId: string,
  ): Promise<PromptPart[]> {
    const { buildMinimalContext } = await import("./contextBuilder");
    const ticketState = await this.loadTicketState(ticketId, beadId);
    logIfVerbose(
      `[adapter] assembleBeadContext ticket=${ticketId} bead=${beadId} hasDescription=${!!ticketState.description}`,
    );
    const context = buildMinimalContext("coding", ticketState);
    return [
      ...context,
      ...(await this.loadQaEvidenceFileParts(ticketId, beadId)),
    ];
  }

  async assembleCouncilContext(
    ticketId: string,
    phase: string,
  ): Promise<PromptPart[]> {
    const { buildMinimalContext } = await import("./contextBuilder");
    const ticketState = await this.loadTicketState(ticketId);
    logIfVerbose(
      `[adapter] assembleCouncilContext ticket=${ticketId} phase=${phase} hasDescription=${!!ticketState.description} hasRelevantFiles=${!!ticketState.relevantFiles}`,
    );
    return buildMinimalContext(phase, ticketState);
  }

  private async loadTicketState(
    ticketId: string,
    beadId?: string,
  ): Promise<TicketState> {
    const {
      getLatestPhaseArtifact,
      getTicketContext,
      getTicketPaths,
      readTicketFile,
    } = await import("../storage/tickets");

    const state: TicketState = { ticketId };

    const ticket = getTicketContext(ticketId);
    if (ticket) {
      state.projectId = ticket.projectId;
      // Keep one composite key in contextBuilder even when a caller reached
      // this adapter with an external id alias.
      state.ticketId = ticket.ticketRef;
      state.title = ticket.localTicket.title;
      state.description = ticket.localTicket.description ?? undefined;
    } else {
      warnIfVerbose(
        `[adapter] loadTicketState: ticket not found in DB for id=${ticketId}`,
      );
    }

    const paths = getTicketPaths(ticketId);
    if (!paths) return state;
    const ticketDir = paths.ticketDir;

    const artifactLoaders: { file: string; field: "interview" | "prd" }[] = [
      { file: "interview.yaml", field: "interview" },
      { file: "prd.yaml", field: "prd" },
    ];

    for (const { file, field } of artifactLoaders) {
      try {
        state[field] = readTicketFile(ticketId, file) ?? undefined;
      } catch (err) {
        if (err instanceof ContainedPathError) throw err;
        warnIfVerbose(`[adapter] Failed to read ${file}:`, err);
      }
    }

    const beadsPath = paths.beadsPath;
    const executionSetupPlanArtifact = getLatestPhaseArtifact(
      ticketId,
      "execution_setup_plan",
      "WAITING_EXECUTION_SETUP_APPROVAL",
    );
    if (executionSetupPlanArtifact?.content) {
      state.executionSetupPlan = executionSetupPlanArtifact.content;
    }

    const executionSetupPlanNotesArtifact = getLatestPhaseArtifact(
      ticketId,
      "execution_setup_plan_notes",
      "WAITING_EXECUTION_SETUP_APPROVAL",
    );
    state.executionSetupPlanNotes = parseExecutionSetupPlanNotes(
      executionSetupPlanNotesArtifact?.content,
    );

    try {
      state.executionSetupProfile =
        readTicketFile(ticketId, "runtime/execution-setup-profile.json") ??
        undefined;
    } catch (err) {
      if (err instanceof ContainedPathError) throw err;
      warnIfVerbose("[adapter] Failed to read execution setup profile:", err);
    }

    const executionSetupNotesArtifact = getLatestPhaseArtifact(
      ticketId,
      "execution_setup_retry_notes",
      "PREPARING_EXECUTION_ENV",
    );
    state.executionSetupNotes = parseExecutionSetupRetryNotes(
      executionSetupNotesArtifact?.content,
    );

    try {
      const containedBeadsPath = resolveContainedPath(ticketDir, beadsPath);
      const beadFile = readFileNoFollowSync(containedBeadsPath);
      state.beads = beadFile;

      if (beadId) {
        // The raw file text above is what the prompt shows; the bead itself is
        // read through the reconciler, so an aliased status does not reach
        // `formatBeadContext` unrecognised and a malformed line does not abort
        // the whole read.
        const bead = readBeadsFile(containedBeadsPath, {
          malformedEntries: "skip",
        }).find((entry) => entry.id === beadId);

        if (bead) {
          state.beadData = formatBeadContext(bead);
          const formatHistory = (
            title: string,
            entries: Bead["failedIterationNotes"],
          ) => {
            if (entries.length === 0) return null;
            return [
              `## ${title}`,
              ...entries.map((entry) =>
                [
                  `### Iteration ${entry.iteration} — ${entry.timestamp}`,
                  entry.errorCode ? `Error code: ${entry.errorCode}` : "",
                  entry.content,
                ]
                  .filter(Boolean)
                  .join("\n"),
              ),
            ].join("\n\n");
          };
          state.beadNotes = [
            formatHistory("Failed Iteration Notes", bead.failedIterationNotes),
            formatHistory("User Retry Notes", bead.userRetryNotes),
            formatHistory(
              "Finalization Failure Notes",
              bead.finalizationFailureNotes,
            ),
          ].filter((entry): entry is string => Boolean(entry));
        }
      }
    } catch (err) {
      if (err instanceof ContainedPathError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        warnIfVerbose(`[adapter] Failed to read beads.jsonl:`, err);
      }
    }

    return state;
  }

  async checkHealth(signal?: AbortSignal): Promise<HealthStatus> {
    const timeoutSignal = AbortSignal.timeout(SDK_OPERATION_TIMEOUT_MS);
    const operationSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    try {
      return await (
        await this.getTransport(operationSignal)
      ).checkHealth(operationSignal);
    } catch (err) {
      if (err instanceof OpenCodeConnectionError) {
        return {
          available: false,
          failureKind: err.failureKind,
          error: err.message,
          ...(err.credentialsSent === undefined
            ? {}
            : { credentialsSent: err.credentialsSent }),
        };
      }
      return {
        available: false,
        error: err instanceof Error ? err.message : "Connection failed",
      };
    }
  }

  private async loadQaEvidenceFileParts(
    ticketId: string,
    beadId: string,
  ): Promise<PromptPart[]> {
    const { getTicketPaths } = await import("../storage/tickets");
    const { getManualQaStoragePaths, resolveContainedEvidencePath } =
      await import("../phases/manualQa/storage");
    const paths = getTicketPaths(ticketId);
    if (!paths) return [];
    let bead: Bead | undefined;
    try {
      // Authoritative read: this manifest decides which evidence images the
      // prompt carries, so a dropped line has to be an error rather than an
      // image that quietly does not arrive.
      bead = readBeadsFile(
        resolveContainedPath(paths.ticketDir, paths.beadsPath, {
          allowMissingParents: true,
        }),
        { malformedEntries: "fail" },
      ).find((entry) => entry.id === beadId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error(
        `Failed to load Manual QA evidence manifest for bead ${beadId}: ${getErrorMessage(error)}`,
      );
    }
    if (!bead?.qaOrigin || bead.qaOrigin.imageDelivery !== "attached")
      return [];
    return bead.qaOrigin.sourceItems.flatMap((item) =>
      item.evidence.flatMap((evidence) => {
        if (!evidence.mediaType.toLowerCase().startsWith("image/")) return [];
        let localPath: string;
        try {
          const evidencePaths = getManualQaStoragePaths(
            paths.ticketDir,
            bead.qaOrigin!.version,
          );
          const ticketDir = paths.ticketDir;
          const relativePath = evidence.relativePath;
          const evidencePath = resolve(ticketDir, relativePath);
          localPath = resolveContainedPath(
            paths.ticketDir,
            resolveContainedEvidencePath(
              evidencePaths.root,
              evidencePaths.evidenceDir,
              relative(evidencePaths.evidenceDir, evidencePath),
            ),
          );
        } catch {
          throw new Error(
            `Manual QA image evidence ${evidence.id} for bead ${beadId} is missing or unsafe: ${evidence.relativePath}`,
          );
        }
        return [
          {
            type: "file" as const,
            content: "",
            source: `manual_qa_evidence:${item.itemId}:${evidence.id}`,
            url: pathToFileURL(localPath).href,
            mime: evidence.mediaType,
            filename: evidence.originalName,
          },
        ];
      }),
    );
  }

  private async readAssistantSnapshotWithRetry(
    sessionId: string,
    preferredMessageId?: string,
    maxAttempts = 4,
    delayMs = 75,
    signal?: AbortSignal,
    baselineMessageIds?: ReadonlySet<string>,
    directory?: string,
    transport?: OpenCodeTransport,
  ): Promise<ReturnType<typeof analyzeAssistantMessages>> {
    // A read that fails is retried like an empty one, but if every attempt
    // fails the failure is surfaced rather than reported as a completed turn
    // with no output.
    let lastReadError: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted", "AbortError");
      }
      let messages: Message[];
      try {
        messages = transport
          ? await this.getSessionMessagesWithTransport(
              sessionId,
              directory,
              signal,
              transport,
            )
          : await this.getSessionMessages(sessionId, signal);
        lastReadError = null;
      } catch (err) {
        if (isAbortError(err)) throw err;
        lastReadError = err;
        if (attempt >= maxAttempts) break;
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      const relevantMessages = baselineMessageIds
        ? messages.filter(
            (message) =>
              Boolean(message.id) && !baselineMessageIds.has(message.id),
          )
        : messages;
      const analysis = analyzeAssistantMessages(
        relevantMessages,
        preferredMessageId,
      );
      if (
        analysis.responseText ||
        analysis.responseMeta.latestAssistantHasError ||
        analysis.responseMeta.latestAssistantWasStale
      ) {
        return analysis;
      }
      if (attempt >= maxAttempts) break;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
    if (lastReadError) throw lastReadError;

    return {
      responseText: "",
      responseMeta: {
        hasAssistantMessage: false,
        latestAssistantWasEmpty: true,
        latestAssistantHasError: false,
        latestAssistantWasStale: false,
      },
    };
  }

  private async resolveSessionDirectory(
    sessionId: string,
    signal?: AbortSignal,
    transport?: OpenCodeTransport,
  ): Promise<string | undefined> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted", "AbortError");
    }
    const cached = this.sessionDirectories.get(sessionId);
    if (cached) return cached;

    try {
      const session = transport
        ? await this.getSessionWithTransport(sessionId, signal, transport)
        : await this.getSession(sessionId, signal);
      return session?.directory;
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      return undefined;
    }
  }

  private async requireSessionDirectory(
    sessionId: string,
    signal?: AbortSignal,
    transport?: OpenCodeTransport,
  ): Promise<string> {
    const directory = await this.resolveSessionDirectory(
      sessionId,
      signal,
      transport,
    );
    if (!directory)
      throw new Error(
        `OpenCode session ${sessionId} has no trusted worktree directory`,
      );
    return directory;
  }

  private rememberQuestion(
    requestId: string,
    sessionId: string,
    directory?: string,
  ): void {
    this.questionSessions.set(requestId, sessionId);
    const trustedDirectory =
      directory ?? this.sessionDirectories.get(sessionId);
    if (trustedDirectory)
      this.questionDirectories.set(requestId, trustedDirectory);
  }

  private forgetQuestion(requestId: string): void {
    this.questionSessions.delete(requestId);
    this.questionDirectories.delete(requestId);
  }

  private async resolveQuestionDirectory(
    requestId: string,
    sessionId: string | undefined,
    signal?: AbortSignal,
    transport?: OpenCodeTransport,
  ): Promise<string> {
    if (sessionId) {
      const directory = await this.requireSessionDirectory(
        sessionId,
        signal,
        transport,
      );
      this.rememberQuestion(requestId, sessionId, directory);
      return directory;
    }

    const cachedDirectory = this.questionDirectories.get(requestId);
    if (cachedDirectory) return cachedDirectory;

    const ownerSessionId = this.questionSessions.get(requestId);
    if (ownerSessionId) {
      const directory = await this.requireSessionDirectory(
        ownerSessionId,
        signal,
        transport,
      );
      this.questionDirectories.set(requestId, directory);
      return directory;
    }

    throw new Error(
      `OpenCode question ${requestId} has no trusted session directory`,
    );
  }

  private isTransportLifecycleEvent(
    event: OpenCodeTransportEvent,
  ): event is Exclude<OpenCodeTransportEvent, StreamEvent> {
    return (
      event.type === "inbox_enqueued" ||
      event.type === "inbox_delivered" ||
      event.type === "inbox_cancelled" ||
      event.type === "inbox_delivery_changed" ||
      event.type === "execution_started" ||
      event.type === "execution_terminal"
    );
  }

  private async consumeTransportEvents(
    subscription: OpenCodeEventSubscription,
    onEnvelope: (
      envelope: OpenCodeTransportEventEnvelope,
    ) => void | Promise<void>,
    signal: AbortSignal,
    protocol: "v1" | "v2",
    sessionId: string,
  ): Promise<{ ended: boolean; error?: unknown }> {
    try {
      for await (const envelope of subscription.events) {
        if (signal.aborted) return { ended: true };
        await onEnvelope(envelope);
        if (protocol === "v1" && envelope.event?.type === "done") break;
      }
      return { ended: true };
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return { ended: true };
      if (protocol === "v1") {
        try {
          await onEnvelope({
            event: {
              type: "session_error",
              sessionId,
              error: getErrorMessage(error),
              details: error,
            },
          });
        } catch {
          // Keep the original stream failure as the drain result.
        }
      }
      return { ended: true, error };
    }
  }

  private async waitForAcceptedPrompt(
    transport: OpenCodeTransport,
    sessionId: string,
    _dispatch: Extract<PromptDispatch, { kind: "accepted" }>,
    lifecycleResult: Promise<AcceptedPromptLifecycleResult>,
    streamDrain: Promise<{ ended: boolean; error?: unknown }>,
    observeEnvelope: (
      envelope: OpenCodeTransportEventEnvelope,
    ) => void | Promise<void>,
    getCursor: () => number | undefined,
    directory?: string,
    signal?: AbortSignal,
  ): Promise<AcceptedPromptTerminal> {
    const first = await Promise.race([
      lifecycleResult.then((result) => ({
        kind: "lifecycle" as const,
        result,
      })),
      streamDrain.then((result) => ({ kind: "stream" as const, result })),
    ]);
    if (first.kind === "lifecycle") {
      if (first.result.kind === "conflict") throw new Error(first.result.error);
      return first.result.terminal;
    }

    if (first.result.error) {
      warnIfVerbose(
        "[adapter] OpenCode event stream ended; checking the durable session log",
        first.result.error,
      );
    }
    if (transport.protocol !== "v2") {
      throw new Error(
        "OpenCode event stream ended before the accepted prompt completed",
      );
    }

    let cursor = getCursor();
    if (cursor === undefined) {
      throw new Error(
        "OpenCode v2 history is unavailable; the accepted prompt cannot be attributed without a durable cursor for recovery",
      );
    }
    while (true) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted", "AbortError");
      }
      let log;
      let lastReadError: unknown;
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        try {
          log = await transport.readSessionLog(sessionId, cursor, signal);
          lastReadError = undefined;
          break;
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) throw error;
          lastReadError = error;
          if (attempt < 4) await this.raceWithSignal(delay(75), signal);
        }
      }
      if (!log) {
        throw new Error(
          `OpenCode v2 history is unavailable for accepted prompt recovery: ${getErrorMessage(lastReadError)}`,
          { cause: lastReadError },
        );
      }
      if (!hasCompleteV2LogCoverage(cursor, log)) {
        throw new Error(
          "OpenCode v2 history is incomplete; durable event sequences cannot certify accepted prompt completion",
        );
      }
      for (const envelope of log.events) {
        await observeEnvelope(envelope);
        if (typeof envelope.cursor === "number" && envelope.cursor > cursor)
          cursor = envelope.cursor;
      }
      if (typeof log.cursor === "number" && log.cursor > cursor)
        cursor = log.cursor;
      if (transport.getPendingPermissions) {
        for (const envelope of await transport.getPendingPermissions(
          sessionId,
          directory,
          signal,
        ))
          await observeEnvelope(envelope);
      }

      const outcome = await Promise.race([
        lifecycleResult,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
      ]);
      if (outcome) {
        if (outcome.kind === "conflict") throw new Error(outcome.error);
        return outcome.terminal;
      }
    }
  }

  private async waitForStreamDrain(
    streamDrain:
      | Promise<{ ended: boolean; error?: unknown }>
      | null
      | undefined,
  ) {
    if (!streamDrain) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        streamDrain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ADAPTER_RETRY_DELAY_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async raceWithSignal<T>(
    operation: Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!signal) return await operation;
    if (signal.aborted) {
      const settledOperation = operation.then(
        (value) => ({ kind: "value" as const, value }),
        (error) => ({ kind: "error" as const, error }),
      );
      const result = await Promise.race([
        settledOperation,
        Promise.resolve().then(() => ({ kind: "aborted" as const })),
      ]);
      if (result.kind === "value") return result.value;
      if (result.kind === "error") throw result.error;
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted", "AbortError");
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () =>
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException("The operation was aborted", "AbortError"),
        );
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([operation, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private isConfirmedSessionNotFoundError(error: unknown): boolean {
    const record = this.getRecord(error);
    // An unreadable error response cannot prove that the remote session is gone.
    if (record?.name === "V2OpenCodeHttpError" && record.body === undefined && Object.hasOwn(record, "cause")) return false;
    const response = this.getRecord(record?.response);
    const status = this.readHttpStatus(response) ?? this.readHttpStatus(record);
    return status === 404;
  }

  private isConfirmedPermissionNotFoundError(error: unknown): boolean {
    const record = this.getRecord(error);
    const response = this.getRecord(record?.response);
    const body = this.getRecord(record?.body) ?? this.getRecord(response?.body);
    const status = this.readHttpStatus(response) ?? this.readHttpStatus(record);
    return status === 404 && (body?._tag === "PermissionNotFoundError"
      || /permission request not found/i.test(typeof record?.message === "string" ? record.message : ""));
  }

  private readHttpStatus(
    value: Record<string, unknown> | null | undefined,
  ): number | undefined {
    if (typeof value?.status === "number") return value.status;
    if (typeof value?.statusCode === "number") return value.statusCode;
    return undefined;
  }

  private getRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : null;
  }
}

export { MockOpenCodeAdapter } from "./mockAdapter";
