import { useState } from "react";
import {
  AlertTriangle,
  CirclePlay,
  Clock3,
  FilePenLine,
  MessageSquarePlus,
  RotateCcw,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useTicketAction } from "@/hooks/useTickets";
import { useTicketHistoricalLogs } from "@/hooks/useTicketHistoricalLogs";
import { useLogs } from "@/context/useLogContext";
import type { LogEntry } from "@/context/LogContext";
import { getLogEntryIdentity } from "@/context/logUtils";
import { CollapsiblePhaseLogSection } from "./CollapsiblePhaseLogSection";
import type { Ticket } from "@/hooks/useTickets";
import { formatTimestamp, formatTimestampString } from "./logFormat";
import {
  formatErrorOccurrenceStatus,
  getActiveErrorOccurrence,
  getTicketErrorOccurrences,
  type TicketErrorOccurrence,
} from "@/lib/errorOccurrences";
import {
  getStatusUserLabel,
  type StatusLabelOptions,
} from "@/lib/workflowMeta";
import {
  BEAD_AGENT_RESPONSE_INVALID,
  BEAD_FINALIZATION_FAILED,
  BEAD_ITERATION_TIMEOUT,
  BEAD_RETRY_BUDGET_EXHAUSTED,
  FINAL_TEST_FAILED,
  OPENCODE_PROVIDER_AUTH_FAILED,
  OPENCODE_PROVIDER_ERROR,
} from "@shared/errorCodes";
import type { WorkflowAction } from "@shared/workflowMeta";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@/components/ui/tooltip";
import { CancelTicketDialog } from "@/components/ticket/CancelTicketDialog";
import { sanitizeErrorForDisplay } from "@shared/errorDisplay";
import {
  normalizeBlockedErrorDiagnostics,
  sanitizeDiagnosticText,
  sanitizeDiagnosticValue,
} from "@shared/errorDiagnostics";

const MAX_RETRY_NOTE_LENGTH = 20_000;

interface ErrorViewProps {
  ticket: Ticket;
  occurrence?: TicketErrorOccurrence | null;
  readOnly?: boolean;
}

function mergeErrorLogs(
  previousPhaseLogs: LogEntry[],
  blockedLogs: LogEntry[],
): LogEntry[] {
  const seen = new Set<string>();
  const merged = [...previousPhaseLogs, ...blockedLogs].filter(
    (entry, index) => {
      const key = entry.timestamp
        ? `${entry.timestamp}|${entry.status}|${entry.source}|${entry.line}`
        : `no-ts:${index}|${entry.status}|${entry.source}|${entry.line}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  );

  return merged.sort((a, b) => {
    const aTime = a.timestamp ? Date.parse(a.timestamp) : Number.NaN;
    const bTime = b.timestamp ? Date.parse(b.timestamp) : Number.NaN;
    if (Number.isNaN(aTime) && Number.isNaN(bTime)) return 0;
    if (Number.isNaN(aTime)) return 1;
    if (Number.isNaN(bTime)) return -1;
    return aTime - bTime;
  });
}

function readTimestamp(value?: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function filterLogsWithinWindow(
  logs: LogEntry[],
  options: {
    startTime?: number | null;
    endTime?: number | null;
    includeStart?: boolean;
    includeEnd?: boolean;
  },
) {
  const {
    startTime = null,
    endTime = null,
    includeStart = true,
    includeEnd = true,
  } = options;

  // An undated line has no place in a window defined by time. Keeping them
  // pulled every undated row in the phase — every attempt of it — into the
  // failure window, which is the opposite of what a window is for.
  if (startTime === null && endTime === null) return logs;

  return logs.filter((entry) => {
    const timestamp = readTimestamp(entry.timestamp);
    if (timestamp === null) return false;
    if (startTime !== null) {
      if (includeStart ? timestamp < startTime : timestamp <= startTime)
        return false;
    }
    if (endTime !== null) {
      if (includeEnd ? timestamp > endTime : timestamp >= endTime) return false;
    }
    return true;
  });
}

function formatDiagnosticKind(value: string): string {
  return value
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function buildDiagnosticRows(
  diagnostics: NonNullable<TicketErrorOccurrence["diagnostics"]>,
  primaryErrorMessage: string,
) {
  const rows: Array<{ label: string; value: string }> = [
    { label: "Kind", value: formatDiagnosticKind(diagnostics.kind) },
    { label: "Source", value: formatDiagnosticKind(diagnostics.source) },
  ];

  if (diagnostics.errorName)
    rows.push({ label: "Error type", value: diagnostics.errorName });
  if (diagnostics.modelId)
    rows.push({ label: "Model", value: diagnostics.modelId });
  if (diagnostics.providerId)
    rows.push({ label: "Provider", value: diagnostics.providerId });
  if (diagnostics.providerModelId)
    rows.push({ label: "Provider model", value: diagnostics.providerModelId });
  if (
    diagnostics.requestModel &&
    diagnostics.requestModel !== diagnostics.modelId
  )
    rows.push({ label: "Request model", value: diagnostics.requestModel });
  if (diagnostics.sessionId)
    rows.push({ label: "Session", value: diagnostics.sessionId });
  if (diagnostics.operation)
    rows.push({ label: "Operation", value: diagnostics.operation });
  if (diagnostics.transportCode)
    rows.push({ label: "Connection code", value: diagnostics.transportCode });
  if (diagnostics.causeMessage)
    rows.push({ label: "Underlying cause", value: diagnostics.causeMessage });
  if (typeof diagnostics.statusCode === "number")
    rows.push({ label: "HTTP", value: String(diagnostics.statusCode) });
  if (diagnostics.providerErrorType)
    rows.push({ label: "Provider type", value: diagnostics.providerErrorType });
  if (typeof diagnostics.isRetryable === "boolean")
    rows.push({
      label: "Retryable",
      value: diagnostics.isRetryable ? "yes" : "no",
    });
  if (diagnostics.providerErrorTitle)
    rows.push({
      label: "Provider title",
      value: diagnostics.providerErrorTitle,
    });
  const providerMessage = sanitizeErrorForDisplay(
    diagnostics.providerErrorMessage ?? "",
  );
  const normalizedProviderMessage = normalizeErrorText(providerMessage);
  if (
    providerMessage &&
    ![primaryErrorMessage, diagnostics.summary].some((message) =>
      normalizeErrorText(sanitizeErrorForDisplay(message)).includes(
        normalizedProviderMessage,
      ),
    )
  ) {
    rows.push({ label: "Provider message", value: providerMessage });
  }
  if (diagnostics.finishReason)
    rows.push({ label: "Finish reason", value: diagnostics.finishReason });
  if (typeof diagnostics.outputTokens === "number")
    rows.push({
      label: "Output tokens",
      value: diagnostics.outputTokens.toLocaleString(),
    });
  if (typeof diagnostics.reasoningTokens === "number")
    rows.push({
      label: "Reasoning tokens",
      value: diagnostics.reasoningTokens.toLocaleString(),
    });
  if (typeof diagnostics.inputTokens === "number")
    rows.push({
      label: "Input tokens",
      value: diagnostics.inputTokens.toLocaleString(),
    });
  if (typeof diagnostics.cacheReadTokens === "number")
    rows.push({
      label: "Cache read tokens",
      value: diagnostics.cacheReadTokens.toLocaleString(),
    });
  if (typeof diagnostics.cacheWriteTokens === "number")
    rows.push({
      label: "Cache write tokens",
      value: diagnostics.cacheWriteTokens.toLocaleString(),
    });

  return rows
    .map(({ label, value }) => ({
      label,
      value: sanitizeErrorForDisplay(value),
    }))
    .filter((row) => row.value.length > 0);
}

function normalizeErrorText(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function splitErrorCause(
  message: string,
  diagnostics: TicketErrorOccurrence["diagnostics"],
) {
  const checkName = diagnostics?.failedChecks?.find((check) =>
    message.startsWith(`${check.name}: `),
  )?.name;
  let prefix = checkName ? `${checkName}: ` : "";
  let cause = message.slice(prefix.length);
  const wrapper = cause.match(/^(?:(?:Pre-flight check failed|Execution-mode probe failed|OpenCode unreachable|OpenCode check failed|GitHub auth failed|GitHub repository access failed|Failed to verify model availability|Failed to inspect git worktree branch|Failed to inspect worktree cleanliness):\s*)+/)?.[0] ?? "";
  prefix += wrapper;
  cause = cause.slice(wrapper.length);
  let suffix = "";
  const providerMessage = sanitizeErrorForDisplay(sanitizeDiagnosticText(diagnostics?.providerErrorMessage ?? ""));
  if (providerMessage && cause.includes(providerMessage)) {
    const start = cause.indexOf(providerMessage);
    prefix += cause.slice(0, start);
    suffix = cause.slice(start + providerMessage.length);
    cause = providerMessage;
  } else if (diagnostics?.providerErrorType && cause.startsWith(`${diagnostics.providerErrorType}: `)) {
    const typePrefix = `${diagnostics.providerErrorType}: `;
    prefix += typePrefix;
    cause = cause.slice(typePrefix.length);
  }
  const httpStart = cause.lastIndexOf("(HTTP");
  const httpSuffix = httpStart > 0 && /\s/.test(cause[httpStart - 1] ?? "")
    && /^\(HTTP\s+\d{3}\)\s*$/.test(cause.slice(httpStart))
    ? cause.slice(cause.slice(0, httpStart).trimEnd().length)
    : "";
  cause = cause.slice(0, cause.length - httpSuffix.length);
  suffix = httpSuffix + suffix;
  if (/^(?:No error details were captured\. Check the server logs\.|Pre-flight check failed|Execution-mode probe failed)\.?$/i.test(cause.trim())) {
    return { prefix: prefix + cause, cause: "", suffix };
  }
  return { prefix, cause, suffix };
}

function getErrorPhaseLabel(
  status: string,
  options: StatusLabelOptions = {},
): string {
  if (status === "BLOCKED_ERROR") return "Error";
  if (status === "CODING" && (!options.currentBead || !options.totalBeads))
    return "Implementing";
  return getStatusUserLabel(status, options);
}

function formatErrorReviewStatus(
  occurrence: TicketErrorOccurrence,
  labelOptions: StatusLabelOptions,
): string {
  const status = formatErrorOccurrenceStatus({
    ...occurrence,
    resumedToStatus: null,
  }, labelOptions);
  if (
    occurrence.resumedToStatus &&
    (occurrence.resolutionStatus === "RETRIED" ||
      occurrence.resolutionStatus === "CONTINUED")
  ) {
    return `${status} to ${getErrorPhaseLabel(occurrence.resumedToStatus, labelOptions)}`;
  }
  return status;
}

interface BlockedErrorExplanation {
  title: string;
  description: string;
  recommendation: string | null;
}

function getProviderRecoveryRecommendation(
  canContinue: boolean,
  canRetry: boolean,
): string | null {
  if (canContinue && canRetry)
    return "Continue the preserved session, or retry after the service or credentials recover.";
  if (canContinue)
    return "Continue the preserved session after the service or credentials recover.";
  if (canRetry) return "Retry after the service or credentials recover.";
  return null;
}

function explainBlockedError(
  blockedFromStatus: string | undefined,
  errorCodes: string[],
  availableActions: WorkflowAction[],
  errorMessage: string,
  diagnostics: TicketErrorOccurrence["diagnostics"],
): BlockedErrorExplanation | null {
  const codes = new Set(errorCodes);
  const canRetry = availableActions.includes("retry");
  const canContinue = availableActions.includes("continue");
  const canRetryWithNote = canRetry && availableActions.includes("retry_with_note");
  const retryRecommendation = canRetryWithNote
    ? "Retry with an extra note that clarifies the approach or the remaining problem."
    : canRetry
      ? "Retry the failed workflow step after reviewing the technical details."
      : null;

  if (blockedFromStatus === "PRE_FLIGHT_CHECK" && (diagnostics?.failedChecks?.length ?? 0) > 1) {
    return {
      title: "Several readiness checks failed",
      description: "Checking Readiness found more than one problem. Review each reported failure before retrying.",
      recommendation: canRetry ? "Resolve each reported readiness failure, then Retry the failed step." : null,
    };
  }

  const authenticationMessage = [
    errorMessage,
    diagnostics?.summary,
    diagnostics?.providerErrorMessage,
  ].filter(Boolean).join("\n");
  const expiredLogin = /\b(?:(?:authentication|access|refresh|auth)\s+)?token\s+(?:has\s+(?:been\s+)?)?expired\b|\bexpired\s+token\b|\btoken_expired\b/i.test(authenticationMessage);
  const invalidatedLogin = /\b(?:(?:authentication|access|refresh|auth)\s+)?token\s+(?:has\s+(?:been\s+)?)?invalidated\b|\binvalidated\s+token\b/i.test(authenticationMessage);
  const isProviderFailure = !diagnostics || diagnostics.kind === "opencode_provider";
  if (isProviderFailure && (codes.has(OPENCODE_PROVIDER_AUTH_FAILED) ||
    ((expiredLogin || invalidatedLogin) && diagnostics?.kind === "opencode_provider"))) {
    const providerId = diagnostics?.providerId;
    const providerName = providerId === "openai" ? "OpenAI" : providerId;
    const provider = providerName || "The model provider";
    return {
      title: expiredLogin
        ? `${providerName || "Model provider"} login expired`
        : "Provider authentication failed",
      description: expiredLogin
        ? `${provider} rejected the model request because its authentication token expired.${blockedFromStatus === "PRE_FLIGHT_CHECK" ? " Checking Readiness stopped before implementation could start." : " This workflow step could not continue."}`
        : `${provider} rejected the credentials used for the model request, so this workflow step could not continue.`,
      recommendation: canRetry || canContinue
        ? `Refresh or reconnect the provider login used by OpenCode, then ${canContinue ? "Continue the preserved session" : "Retry the failed step"}.`
        : null,
    };
  }

  if (codes.has(BEAD_FINALIZATION_FAILED)) {
    return {
      title: "Git finalization failed",
      description:
        "The implementation finished, but LoopTroop could not save the bead as a Git commit.",
      recommendation: canRetry
        ? "Retry finalization. The completed implementation can be reused."
        : null,
    };
  }
  if (codes.has(BEAD_AGENT_RESPONSE_INVALID)) {
    return {
      title: "Agent response incomplete",
      description:
        "The coding agent did not provide the required completion result, so LoopTroop could not confirm the bead finished.",
      recommendation: canRetryWithNote
        ? "Retry with an extra note that asks the agent to finish with the required result."
        : retryRecommendation,
    };
  }
  if (codes.has(BEAD_ITERATION_TIMEOUT)) {
    return {
      title: "Implementation attempt timed out",
      description:
        "The coding attempt exceeded its configured time limit before it could finish.",
      recommendation: canRetryWithNote
        ? "Retry the bead with an extra note if the work should be split or approached differently."
        : retryRecommendation,
    };
  }
  if (isProviderFailure && codes.has(OPENCODE_PROVIDER_ERROR)) {
    return {
      title: "Provider or environment unavailable",
      description:
        "The model provider or its runtime interrupted this workflow step. This does not necessarily mean the work itself failed.",
      recommendation: getProviderRecoveryRecommendation(canContinue, canRetry),
    };
  }
  if (
    codes.has(FINAL_TEST_FAILED) ||
    blockedFromStatus === "RUNNING_FINAL_TEST"
  ) {
    return {
      title: "Final Testing failed",
      description:
        "The ticket-wide automated checks did not pass, so LoopTroop stopped before delivery.",
      recommendation: canRetry
        ? "Review the failed checks, then retry Final Testing after addressing them."
        : null,
    };
  }
  if (codes.has(BEAD_RETRY_BUDGET_EXHAUSTED)) {
    return {
      title: "Implementation retries exhausted",
      description:
        "The coding agent used every configured attempt without completing this bead.",
      recommendation: retryRecommendation,
    };
  }
  if (blockedFromStatus === "GENERATING_EXECUTION_SETUP_PLAN") {
    return {
      title: "Workspace setup drafting failed",
      description:
        "LoopTroop could not finish generating the workspace setup plan because an operational step failed.",
      recommendation: canRetry
        ? "Retry the drafting phase after resolving the reported provider or environment problem."
        : null,
    };
  }
  if (
    blockedFromStatus === "PREPARING_EXECUTION_ENV" ||
    blockedFromStatus === "WAITING_EXECUTION_SETUP_APPROVAL"
  ) {
    const canEdit =
      blockedFromStatus === "PREPARING_EXECUTION_ENV" &&
      availableActions.includes("edit_execution_setup_plan");
    const canRetry = availableActions.includes("retry");
    return {
      title: "Workspace setup failed",
      description:
        "LoopTroop could not prepare the repository environment needed for implementation.",
      recommendation: canEdit
        ? canRetry
          ? "Edit the setup plan when it is incorrect, or retry after fixing the environment."
          : "Edit the setup plan to correct the reported environment problem."
        : canRetry
          ? "Retry the workspace setup after fixing the reported environment problem."
          : null,
    };
  }

  return null;
}

function withContentKeys<T>(items: T[], getIdentity: (item: T) => string) {
  const duplicateCounts = new Map<string, number>();
  return items.map((item) => {
    const identity = getIdentity(item);
    const duplicateOrdinal = duplicateCounts.get(identity) ?? 0;
    duplicateCounts.set(identity, duplicateOrdinal + 1);
    return { item, key: JSON.stringify([identity, duplicateOrdinal]) };
  });
}

function ErrorTechnicalDetails({
  ticket,
  occurrence,
  primaryErrorMessage,
}: {
  ticket: Ticket;
  occurrence: TicketErrorOccurrence | null;
  primaryErrorMessage: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const diagnostics = normalizeBlockedErrorDiagnostics(occurrence?.diagnostics);
  const diagnosticRows = diagnostics
    ? buildDiagnosticRows(diagnostics, primaryErrorMessage)
    : [];
  const responseBodyPreview = diagnostics?.responseBodyPreview ?? "";
  const displayErrorCodes = (occurrence?.errorCodes ?? [])
    .map((code) => sanitizeErrorForDisplay(sanitizeDiagnosticText(code)))
    .filter((code) => code.length > 0);
  const phase = occurrence?.blockedFromStatus ??
    (ticket.previousStatus !== "BLOCKED_ERROR" ? ticket.previousStatus : null);
  const syntheticOccurrence = !ticket.errorOccurrences?.length && occurrence?.id.startsWith("synthetic-");
  const contextRows = [
    { label: "Ticket", value: ticket.id },
    { label: "Phase", value: phase ? `${getErrorPhaseLabel(phase, { fastTrack: ticket.effectiveFastTrackEnabled })} (${phase})` : "Not recorded" },
    ...(occurrence ? [
      { label: "Occurrence", value: occurrence.id },
      { label: "Failure time", value: syntheticOccurrence ? "Not recorded" : occurrence.occurredAt },
      ...(syntheticOccurrence ? [{ label: "Ticket last updated", value: occurrence.occurredAt }] : []),
    ] : [{ label: "Failure time", value: "Not recorded" }]),
  ].map(({ label, value }) => ({ label, value: sanitizeDiagnosticText(value) }));
  const recordedError = sanitizeDiagnosticText(occurrence?.errorMessage || primaryErrorMessage);

  return (
    <details
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      className="rounded border border-border bg-background/70 px-2 py-1.5 text-[11px]"
    >
      <summary className="cursor-pointer font-medium text-foreground">
        Technical details
      </summary>
      <div className="mt-2 space-y-2">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1">
          {contextRows.map((row) => (
            <div key={row.label} className="min-w-0">
              <span className="text-muted-foreground">{row.label}: </span>
              <span className="font-mono text-foreground [overflow-wrap:anywhere]">{row.value}</span>
            </div>
          ))}
        </div>
        <pre
          role="region"
          aria-label="Recorded error"
          tabIndex={0 /* NOSONAR: Keyboard users must be able to scroll this region. */}
          className="max-h-48 overflow-y-auto rounded border border-border p-2 font-mono text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {`Recorded error:\n${recordedError}`}
        </pre>
        {occurrence && (
          <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
            <span>Error {occurrence.occurrenceNumber}</span>
            <span
              className="flex items-center gap-1"
              title={formatTimestampString(occurrence.occurredAt, {
                includeMilliseconds: false,
              })}
            >
              <Clock3 aria-hidden="true" className="h-3.5 w-3.5" />
              {syntheticOccurrence ? "Ticket updated " : ""}
              {formatTimestamp(occurrence.occurredAt, {
                includeMilliseconds: false,
              })}
            </span>
            {occurrence.resolvedAt && (
              <span className="flex items-center gap-1">
                <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
                Resolved{" "}
                {formatTimestamp(occurrence.resolvedAt, {
                  includeMilliseconds: false,
                })}
              </span>
            )}
          </div>
        )}
        {displayErrorCodes.length > 0 && (
          <div className="flex flex-col items-start gap-1">
            {withContentKeys(displayErrorCodes, (code) => code).map(
              ({ item: code, key }) =>
                code.includes("\n") || code.length > 120 ? (
                  <div
                    key={key}
                    className="w-full rounded-md border border-border px-2.5 py-1 text-[10px] font-mono leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
                  >
                    {code}
                  </div>
                ) : (
                  <Badge key={key} variant="outline" className="text-[10px]">
                    {code}
                  </Badge>
                ),
            )}
          </div>
        )}
        {diagnostics && (
          <div className="rounded border border-border bg-background/70 px-2 py-1.5 text-[11px] text-muted-foreground space-y-1.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1">
              {diagnosticRows.map((row) => (
                <div key={`${row.label}:${row.value}`} className="min-w-0">
                  <span className="text-muted-foreground/80">
                    {row.label}:{" "}
                  </span>
                  <span className="font-mono text-foreground break-words">
                    {row.value}
                  </span>
                </div>
              ))}
            </div>
            {diagnostics.stackTrace && (
              <pre
                role="region"
                aria-label="Error stack"
                tabIndex={0 /* NOSONAR: Keyboard users must be able to scroll this region. */}
                className="max-h-48 overflow-y-auto font-mono text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {diagnostics.stackTrace}
              </pre>
            )}
            {responseBodyPreview && (
              <div className="space-y-1">
                <div className="text-muted-foreground/80">
                  Provider response preview
                </div>
                <pre
                  role="region"
                  aria-label="Provider response preview"
                  tabIndex={0 /* NOSONAR: Keyboard users must be able to scroll this region. */}
                  className="max-h-48 overflow-y-auto font-mono text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]"
                >
                  {responseBodyPreview}
                </pre>
              </div>
            )}
          </div>
        )}
        {!diagnostics && (
          <p className="text-muted-foreground">
            Additional diagnostic metadata was not recorded for this failure.
          </p>
        )}
        <FailureDebugRecords
          ticket={ticket}
          occurrence={occurrence}
          phase={phase}
          enabled={expanded}
        />
      </div>
    </details>
  );
}

function FailureDebugRecords({
  ticket,
  occurrence,
  phase,
  enabled,
}: {
  ticket: Ticket;
  occurrence: TicketErrorOccurrence | null;
  phase: string | null | undefined;
  enabled: boolean;
}) {
  const persistedOccurrence = occurrence && /^[1-9]\d*$/.test(occurrence.id)
    && Number.isSafeInteger(Number(occurrence.id));
  const endTime = readTimestamp(occurrence?.occurredAt);
  const occurrences = getTicketErrorOccurrences(ticket);
  const occurrenceIndex = occurrences.findIndex((item) => item.id === occurrence?.id);
  const previousOccurrence = occurrenceIndex >= 0 ? occurrences[occurrenceIndex + 1] : null;
  const startTime = readTimestamp(previousOccurrence?.resolvedAt ?? previousOccurrence?.occurredAt)
    ?? readTimestamp(ticket.createdAt);
  const canMatchLogs = Boolean(persistedOccurrence || (phase && endTime !== null));
  const history = useTicketHistoricalLogs(ticket.id, {
    scope: "phase",
    view: "debug",
    limit: 5,
    ...(persistedOccurrence ? { errorOccurrenceId: occurrence.id } : {
      phase: phase ?? undefined,
      ...(startTime !== null ? { startedAt: new Date(startTime).toISOString() } : {}),
      ...(endTime !== null ? { endedAt: new Date(endTime).toISOString() } : {}),
    }),
  }, enabled && canMatchLogs);
  const entries = (persistedOccurrence ? history.entries : filterLogsWithinWindow(history.entries, {
    startTime,
    endTime,
  })).slice(-5).reverse();
  const records = entries.map((entry) => ({ entry, content: JSON.stringify(sanitizeDiagnosticValue(entry.record ?? {
    timestamp: entry.timestamp,
    type: entry.type,
    phase: entry.status,
    phaseAttempt: entry.phaseAttempt,
    source: entry.source,
    kind: entry.kind,
    modelId: entry.modelId,
    sessionId: entry.sessionId,
    message: entry.line,
  }), null, 2) }));

  return (
    <div className="space-y-1.5">
      <h4 className="font-medium text-foreground">Debug records from this failure (last 5, newest first)</h4>
      {!canMatchLogs ? (
        <p className="text-muted-foreground">
          The failure phase or time was not recorded, so matching debug records are unavailable.
        </p>
      ) : (
        <>
          {!persistedOccurrence && (
            <p className="text-muted-foreground">
              A recorded occurrence is unavailable. These records are matched by phase and time.
            </p>
          )}
          {history.isLoading && <p role="status">Loading failure debug records…</p>}
          {records.length > 0 && (
            <div role="region" aria-label="Failure debug records" className="space-y-1.5">
              {records.map(({ entry, content }, index) => (
                <details key={getLogEntryIdentity(entry)} className="rounded border border-border px-2 py-1.5">
                  <summary className="cursor-pointer text-foreground">
                    {`Debug record ${index + 1} · ${entry.timestamp && readTimestamp(entry.timestamp) !== null ? formatTimestampString(entry.timestamp) : "Time not recorded"}`}
                  </summary>
                  <pre
                    role="region"
                    aria-label={`Debug record ${index + 1} details`}
                    tabIndex={0 /* NOSONAR: Keyboard users must be able to scroll this region. */}
                    className="mt-2 max-h-80 overflow-y-auto font-mono text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]"
                  >
                    {content}
                  </pre>
                </details>
              ))}
            </div>
          )}
          {!history.isLoading && !history.isError && entries.length === 0 && (
            <p className="text-muted-foreground">No debug records were found for this failure window.</p>
          )}
          {history.isError && (
            <div className="space-y-1">
              <p role="alert" className="text-destructive">
                {sanitizeDiagnosticText(history.error instanceof Error ? history.error.message : "Unable to load failure debug records.")}
              </p>
              <Button size="sm" variant="outline" onClick={() => void history.retryHistoricalLogs()}>
                Retry loading debug records
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function LiveCodingBeadContext({ ticket }: { ticket: Ticket }) {
  const activeRuntimeBead = ticket.runtime.activeBeadId
    ? (ticket.runtime.beads?.find(
        (bead) => bead.id === ticket.runtime.activeBeadId,
      ) ?? null)
    : null;
  const pausedCodingBead =
    activeRuntimeBead?.status === "in_progress" ? activeRuntimeBead : null;
  const failedBead =
    !pausedCodingBead && ticket.runtime.lastFailedBeadId
      ? (ticket.runtime.beads?.find(
          (bead) => bead.id === ticket.runtime.lastFailedBeadId,
        ) ?? null)
      : null;
  const failedBeadNoteGroups = [
    {
      title: "Failed Iteration Notes",
      notes: failedBead?.failedIterationNotes ?? [],
    },
    { title: "User Retry Notes", notes: failedBead?.userRetryNotes ?? [] },
    {
      title: "Finalization Failure Notes",
      notes: failedBead?.finalizationFailureNotes ?? [],
    },
  ].filter((group) => group.notes.length > 0);
  const canContinue = ticket.availableActions.includes("continue");
  const canRetry = ticket.availableActions.includes("retry");

  if (!failedBead && !pausedCodingBead) return null;

  return (
    <div className="rounded border border-border bg-background/70 px-2 py-1.5 text-[11px] text-muted-foreground space-y-1">
      {failedBead && (
        <div>
          Failed bead{" "}
          <span className="font-mono text-foreground">{failedBead.id}</span>
          {ticket.runtime.activeBeadIteration
            ? ` on iteration ${ticket.runtime.activeBeadIteration}`
            : ""}
        </div>
      )}
      {pausedCodingBead && (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="text-[10px]">
              Paused
            </Badge>
            <span>
              Bead{" "}
              <span className="font-mono text-foreground">
                {pausedCodingBead.id}
              </span>
              {ticket.runtime.activeBeadIteration
                ? ` on iteration ${ticket.runtime.activeBeadIteration}`
                : ""}
            </span>
          </div>
          <div>
            Timer paused while the ticket is blocked.{" "}
            {canContinue
              ? "Continue resumes the preserved OpenCode session with a fresh bead timer."
              : canRetry
                ? "Retry starts a fresh coding recovery attempt."
                : ""}
          </div>
        </>
      )}
      {failedBeadNoteGroups.length > 0 && (
        <div className="space-y-1">
          {failedBeadNoteGroups.map((group) => (
            <div key={group.title} className="space-y-1">
              <div className="text-[10px] uppercase tracking-wider">
                {group.title}
              </div>
              {withContentKeys(group.notes, (note) =>
                JSON.stringify([
                  note.timestamp,
                  note.iteration,
                  note.content,
                  note.errorCode,
                ]),
              ).map(({ item: note, key }) => (
                <div
                  key={key}
                  className="rounded border border-border/60 p-1.5"
                >
                  <div className="mb-0.5 flex flex-wrap gap-1.5 text-[9px] uppercase tracking-wide">
                    {note.iteration > 0 ? (
                      <span>Iteration {note.iteration}</span>
                    ) : null}
                    {note.timestamp ? <span>{note.timestamp}</span> : null}
                    {note.errorCode ? (
                      <span className="font-mono">{note.errorCode}</span>
                    ) : null}
                  </div>
                  <p className="font-mono text-[10px] whitespace-pre-wrap text-muted-foreground/90">
                    {note.content}
                  </p>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// The only log reader in the view: subscribing here keeps a streamed line from re-rendering the whole error card.
function ErrorPhaseLogSection({
  ticket,
  visibleOccurrence,
}: {
  ticket: Ticket;
  visibleOccurrence: TicketErrorOccurrence | null;
}) {
  const logCtx = useLogs();
  const errorLogs = (() => {
    if (!visibleOccurrence) {
      return logCtx?.getLogsForPhase("BLOCKED_ERROR") ?? [];
    }

    const allOccurrences = getTicketErrorOccurrences(ticket);
    const occurrenceIndex = allOccurrences.findIndex(
      (candidate) => candidate.id === visibleOccurrence.id,
    );
    // `getTicketErrorOccurrences` answers newest-first, so the chronologically
    // *previous* error is the next index, not the one before. Reading backwards
    // took the newer occurrence, which made `startTime` later than `endTime` and
    // produced a window nothing could fall inside. Undated rows used to slip
    // through that window and hide it; now that they are excluded, a historical
    // error would render with no phase logs at all.
    const previousOccurrence =
      occurrenceIndex >= 0 && occurrenceIndex < allOccurrences.length - 1
        ? allOccurrences[occurrenceIndex + 1]
        : null;
    const previousResolutionTime = readTimestamp(
      previousOccurrence?.resolvedAt ?? previousOccurrence?.occurredAt ?? null,
    );
    const blockedAt = readTimestamp(visibleOccurrence.occurredAt);
    const resolvedAt = readTimestamp(visibleOccurrence.resolvedAt);
    const blockedLogs = logCtx?.getLogsForPhase("BLOCKED_ERROR") ?? [];
    const phaseLogs =
      logCtx?.getLogsForPhase(visibleOccurrence.blockedFromStatus) ?? [];
    const merged = mergeErrorLogs(
      filterLogsWithinWindow(phaseLogs, {
        startTime: previousResolutionTime,
        endTime: blockedAt,
        includeStart: false,
      }),
      filterLogsWithinWindow(blockedLogs, {
        startTime: blockedAt,
        endTime: resolvedAt,
      }),
    );
    return merged;
  })();

  return (
    <CollapsiblePhaseLogSection
      phase={visibleOccurrence?.blockedFromStatus ?? "BLOCKED_ERROR"}
      logs={errorLogs}
      ticket={ticket}
      defaultExpanded={false}
      className="px-4 pb-4"
    />
  );
}

export function ErrorView({
  ticket,
  occurrence,
  readOnly = false,
}: ErrorViewProps) {
  const { mutate: performAction, isPending } = useTicketAction();
  const [actionError, setActionError] = useState<string | null>(null);
  const [retryNoteDialogOpen, setRetryNoteDialogOpen] = useState(false);
  const [retryNote, setRetryNote] = useState("");
  const [retryNoteError, setRetryNoteError] = useState<string | null>(null);
  const [retryNoteSubmitting, setRetryNoteSubmitting] = useState(false);
  const [editSetupPlanDialogOpen, setEditSetupPlanDialogOpen] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const activeOccurrence = getActiveErrorOccurrence(ticket);
  const visibleOccurrence = occurrence ?? activeOccurrence;
  // Synthetic occurrence timestamps follow polling updates, not new failures.
  const technicalDetailsOccurrenceId =
    !ticket.errorOccurrences?.length &&
    visibleOccurrence?.id === activeOccurrence?.id
      ? [visibleOccurrence?.blockedFromStatus, visibleOccurrence?.errorMessage]
      : visibleOccurrence?.id;
  const retryActionLabel =
    visibleOccurrence?.blockedFromStatus === "CODING" &&
    visibleOccurrence.errorCodes.includes(BEAD_RETRY_BUDGET_EXHAUSTED) &&
    typeof ticket.runtime.maxIterationsPerBead === "number" &&
    ticket.runtime.maxIterationsPerBead > 0
      ? `Try again ${ticket.runtime.maxIterationsPerBead} ${ticket.runtime.maxIterationsPerBead === 1 ? "retry" : "retries"}`
      : "Retry";

  const isLiveError =
    !readOnly &&
    ticket.status === "BLOCKED_ERROR" &&
    visibleOccurrence?.resolvedAt === null &&
    visibleOccurrence.id === activeOccurrence?.id;
  const isLiveCodingError =
    isLiveError && visibleOccurrence.blockedFromStatus === "CODING";
  // The server advertises the recovery actions it can safely execute for this
  // occurrence. The error view must not invent a setup-plan edit or a coding
  // retry-note flow just because the failure happened near setup.
  const isSetupRuntimeError =
    isLiveError &&
    (visibleOccurrence?.blockedFromStatus === "PREPARING_EXECUTION_ENV" ||
      visibleOccurrence?.blockedFromStatus ===
        "WAITING_EXECUTION_SETUP_APPROVAL");
  const canContinue =
    isLiveError && ticket.availableActions.includes("continue");
  const canRetry = isLiveError && ticket.availableActions.includes("retry");
  const canCancel = isLiveError && ticket.availableActions.includes("cancel");
  const canRetryWithNote =
    isLiveError &&
    canRetry &&
    ticket.availableActions.includes("retry_with_note");
  const canEditExecutionSetupPlan =
    isSetupRuntimeError &&
    visibleOccurrence?.blockedFromStatus === "PREPARING_EXECUTION_ENV" &&
    ticket.availableActions.includes("edit_execution_setup_plan");
  const diagnostics = normalizeBlockedErrorDiagnostics(
    visibleOccurrence?.diagnostics,
  );
  const diagnosticSummary = sanitizeErrorForDisplay(diagnostics?.summary ?? "");
  const rawPrimaryErrorMessage =
    visibleOccurrence?.errorMessage ||
    (isLiveError || !visibleOccurrence ? ticket.errorMessage : null) ||
    "";
  const primaryErrorMessage =
    sanitizeErrorForDisplay(sanitizeDiagnosticText(rawPrimaryErrorMessage)) ||
    diagnosticSummary ||
    "No error details were captured. Check the server logs.";
  const errorLines = withContentKeys(primaryErrorMessage.split("\n"), (line) => line)
    .map(({ item, key }) => ({ ...splitErrorCause(item, diagnostics), key }));
  const errorExplanation = explainBlockedError(
    visibleOccurrence?.blockedFromStatus ?? ticket.previousStatus ?? undefined,
    visibleOccurrence?.errorCodes ?? [],
    isLiveError ? ticket.availableActions : [],
    primaryErrorMessage,
    diagnostics,
  );
  const statusLabelOptions = {
    fastTrack: ticket.effectiveFastTrackEnabled,
    ...(isLiveCodingError
      ? {
          currentBead: ticket.runtime.currentBead ?? ticket.currentBead,
          totalBeads: ticket.runtime.totalBeads ?? ticket.totalBeads,
        }
      : {}),
  };
  const normalizedPrimaryError = normalizeErrorText(primaryErrorMessage);
  const normalizedDiagnosticSummary = normalizeErrorText(diagnosticSummary);
  const hasDiagnosticSummary =
    diagnosticSummary.length > 0 &&
    normalizedPrimaryError.length > 0 &&
    !normalizedPrimaryError.includes(normalizedDiagnosticSummary);
  const handleAction = (action: 'retry' | 'continue') => {
    setActionError(null);
    performAction(
      { id: ticket.id, action },
      {
        onError: (error: unknown) => {
          setActionError(
            error instanceof Error
              ? error.message
              : `Failed to ${action} ticket`,
          );
        },
      },
    );
  };
  const retryNoteIsBlank = retryNote.trim().length === 0;
  const isRetryNotePending = isPending || retryNoteSubmitting;
  const handleRetryWithNote = () => {
    if (retryNoteIsBlank) {
      setRetryNoteError("Enter an extra note before retrying.");
      return;
    }

    setRetryNoteError(null);
    setRetryNoteSubmitting(true);
    performAction(
      {
        id: ticket.id,
        action: "retry",
        payload: { kind: "retry_note", note: retryNote },
      },
      {
        onSuccess: () => {
          setRetryNoteSubmitting(false);
          setRetryNoteDialogOpen(false);
          setRetryNote("");
          setRetryNoteError(null);
        },
        onError: (error: unknown) => {
          setRetryNoteSubmitting(false);
          setRetryNoteError(
            error instanceof Error
              ? error.message
              : "Failed to add note and retry ticket",
          );
        },
      },
    );
  };
  const handleEditExecutionSetupPlan = () => {
    setActionError(null);
    performAction(
      { id: ticket.id, action: "edit_execution_setup_plan" },
      {
        onSuccess: () => {
          setEditSetupPlanDialogOpen(false);
        },
        onError: (error: unknown) => {
          setActionError(
            error instanceof Error
              ? error.message
              : "Failed to return to setup plan editing",
          );
        },
      },
    );
  };

  return (
    <div className="h-full min-h-0 flex flex-col overflow-hidden">
      <div className="min-h-0 shrink overflow-y-auto p-4">
        <Card
          className={cn(
            "rounded-xl border bg-card shadow-2xs transition-all overflow-hidden",
            isLiveError
              ? "border-rose-500/30 dark:border-rose-500/40"
              : "border-amber-500/30 dark:border-amber-500/40",
          )}
        >
          <CardHeader className="py-3">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle
                role="heading"
                aria-level={2}
                className={cn(
                  "text-sm font-mono font-semibold flex items-center gap-2",
                  isLiveError
                    ? "text-rose-600 dark:text-rose-400"
                    : "text-amber-600 dark:text-amber-400",
                )}
              >
                <AlertTriangle
                  aria-hidden="true"
                  className={`h-4 w-4 shrink-0 ${isLiveError ? "animate-wobble-throb" : ""}`}
                />
                {getErrorPhaseLabel(
                  visibleOccurrence?.blockedFromStatus ??
                    ticket.previousStatus ??
                    "BLOCKED_ERROR",
                  statusLabelOptions,
                )}
              </CardTitle>
              {!isLiveError && visibleOccurrence && (
                <Badge variant="secondary" className="text-[10px]">
                  {visibleOccurrence.resolvedAt ||
                  visibleOccurrence.resolutionStatus
                    ? formatErrorReviewStatus(visibleOccurrence, { fastTrack: ticket.effectiveFastTrackEnabled })
                    : "Read-only"}
                </Badge>
              )}
            </div>
          </CardHeader>
          <CardContent className="space-y-3 pb-3">
            <div className="rounded-md border border-border bg-muted/40 p-3 space-y-3">
              <div className="space-y-2">
                <p className="text-sm leading-relaxed text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {errorLines.map(({ prefix, cause, suffix, key }, index) => (
                    <span key={key}>
                      {index > 0 ? "\n" : ""}{prefix}
                      {cause && <strong className="font-medium">{cause}</strong>}
                      {suffix}
                    </span>
                  ))}
                </p>
                {hasDiagnosticSummary && (
                  <p className="text-sm leading-relaxed text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
                    <span className="text-xs font-medium text-muted-foreground">
                      Cause:{" "}
                    </span>
                    {diagnosticSummary}
                  </p>
                )}
              </div>
              {errorExplanation && (
                <div className="space-y-1">
                  <h3 className="text-xs font-semibold text-foreground">
                    {errorExplanation.title}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {errorExplanation.description}
                  </p>
                  {isLiveError && errorExplanation.recommendation && (
                    <p className="text-xs text-foreground">
                      {errorExplanation.recommendation}
                    </p>
                  )}
                </div>
              )}
              {isLiveError && (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-2 justify-end">
                    {canContinue && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleAction("continue")}
                            disabled={isPending}
                            className="h-7 text-xs font-mono font-semibold rounded-lg border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 active:scale-[0.98] transition-all"
                          >
                            <CirclePlay
                              aria-hidden="true"
                              className="mr-1 h-3.5 w-3.5"
                            />
                            Continue
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-xs text-center text-balance">
                          Sends only &quot;continue please&quot; to the
                          preserved session. It does not restart the original
                          prompt.
                        </TooltipContent>
                      </Tooltip>
                    )}
                    {canRetry && (
                      <Button
                        size="sm"
                        onClick={() => handleAction("retry")}
                        disabled={isPending}
                        className="h-7 text-xs font-mono font-semibold rounded-lg bg-brand-500 text-brand-50 hover:bg-brand-600 active:scale-[0.98] shadow-xs transition-all"
                      >
                        {retryActionLabel}
                      </Button>
                    )}
                    {canEditExecutionSetupPlan && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setEditSetupPlanDialogOpen(true)}
                        disabled={isPending}
                        className="h-7 text-xs font-mono font-medium rounded-lg border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted/70 hover:text-foreground active:scale-[0.98] transition-all"
                      >
                        <FilePenLine
                          aria-hidden="true"
                          className="mr-1 h-3.5 w-3.5"
                        />
                        Edit setup plan...
                      </Button>
                    )}
                    {canRetryWithNote && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setRetryNoteError(null);
                          setRetryNoteDialogOpen(true);
                        }}
                        disabled={isPending}
                        className="h-7 text-xs font-mono font-medium rounded-lg border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted/70 hover:text-foreground active:scale-[0.98] transition-all"
                      >
                        <MessageSquarePlus
                          aria-hidden="true"
                          className="mr-1 h-3.5 w-3.5"
                        />
                        Retry with extra note...
                      </Button>
                    )}
                    {canCancel && (
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={() => setCancelDialogOpen(true)}
                        disabled={isPending}
                        className="h-7 text-xs font-mono font-semibold rounded-lg bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/30 hover:bg-rose-500/20 active:scale-[0.98] transition-all"
                      >
                        Cancel…
                      </Button>
                    )}
                  </div>
                  {actionError && (
                    <p
                      role="alert"
                      className="text-right text-[11px] leading-snug text-destructive"
                    >
                      {actionError}
                    </p>
                  )}
                  {canContinue && (
                    <p className="text-right text-[11px] leading-snug text-muted-foreground">
                      Continue keeps the current OpenCode session and sends only
                      &quot;continue please&quot; after the temporary
                      interruption clears.
                    </p>
                  )}
                  {canRetryWithNote && (
                    <p className="text-right text-[11px] leading-snug text-muted-foreground">
                      Retry starts the failed AI step in a new session using its saved inputs.
                    </p>
                  )}
                </div>
              )}
              {isLiveCodingError && <LiveCodingBeadContext ticket={ticket} />}
              <ErrorTechnicalDetails
                key={JSON.stringify([ticket.id, technicalDetailsOccurrenceId])}
                ticket={ticket}
                occurrence={visibleOccurrence}
                primaryErrorMessage={primaryErrorMessage}
              />
            </div>
          </CardContent>
        </Card>
      </div>

      <ErrorPhaseLogSection
        ticket={ticket}
        visibleOccurrence={visibleOccurrence}
      />

      <Dialog
        open={retryNoteDialogOpen}
        onOpenChange={(open) => {
          if (!isRetryNotePending) setRetryNoteDialogOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {isSetupRuntimeError
                ? "Retry workspace setup with an extra note"
                : isLiveCodingError
                  ? "Retry implementation with an extra note"
                  : "Retry with an extra note"}
            </DialogTitle>
            <DialogDescription id="retry-note-description">
              Add guidance for a fresh attempt of this AI step. LoopTroop stops the old session and starts a new one with the saved inputs and your note unchanged. Completed earlier work is preserved.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              handleRetryWithNote();
            }}
          >
            <div className="space-y-1.5">
              <label htmlFor="retry-note" className="text-sm font-medium">
                Extra note <span className="text-destructive">*</span>
              </label>
              <textarea
                id="retry-note"
                value={retryNote}
                onChange={(event) => {
                  setRetryNote(
                    event.target.value.slice(0, MAX_RETRY_NOTE_LENGTH),
                  );
                }}
                maxLength={MAX_RETRY_NOTE_LENGTH}
                required
                disabled={isRetryNotePending}
                aria-describedby={`retry-note-description retry-note-count${retryNoteError ? " retry-note-error" : ""}`}
                aria-invalid={Boolean(
                  retryNoteError || (retryNote.length > 0 && retryNoteIsBlank),
                )}
                className="min-h-36 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
                placeholder="Add context, constraints, or a different approach for the next attempt..."
              />
              <div className="flex items-start justify-between gap-3">
                <div>
                  {retryNote.length > 0 &&
                    retryNoteIsBlank &&
                    !retryNoteError && (
                      <p role="alert" className="text-xs text-destructive">
                        Enter an extra note before retrying.
                      </p>
                    )}
                  {retryNoteError && (
                    <p
                      id="retry-note-error"
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {retryNoteError}
                    </p>
                  )}
                </div>
                <p
                  id="retry-note-count"
                  className="shrink-0 text-xs text-muted-foreground"
                >
                  {retryNote.length.toLocaleString()} /{" "}
                  {MAX_RETRY_NOTE_LENGTH.toLocaleString()} characters
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setRetryNoteDialogOpen(false)}
                disabled={isRetryNotePending}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={isRetryNotePending || retryNoteIsBlank}
              >
                Add note and retry
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={editSetupPlanDialogOpen}
        onOpenChange={(open) => {
          if (!isPending) setEditSetupPlanDialogOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit workspace setup plan?</DialogTitle>
            <DialogDescription>
              The failed setup attempt will remain in the ticket history. After
              you confirm, the ticket will return to setup plan review, where
              you can edit or regenerate the plan before approving it again.
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setEditSetupPlanDialogOpen(false)}
              disabled={isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleEditExecutionSetupPlan}
              disabled={isPending}
            >
              Edit setup plan
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <CancelTicketDialog
        ticketId={ticket.id}
        open={cancelDialogOpen}
        onOpenChange={setCancelDialogOpen}
      />
    </div>
  );
}
