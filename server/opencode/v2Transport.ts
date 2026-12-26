import { setTimeout as delay } from "node:timers/promises";
import { isAbsolute, resolve } from "node:path";
import type {
  HealthStatus,
  Message,
  OpenCodeQuestionAnswer,
  OpenCodeQuestionRequest,
  OpenCodeSessionCreateOptions,
  Session,
  ToolMessagePart,
} from "./types";
import type {
  OpenCodeEventSubscription,
  OpenCodePendingInbox,
  OpenCodePromptRequest,
  OpenCodeSessionLog,
  OpenCodeSessionUpdateOptions,
  OpenCodeTransport,
  OpenCodeTransportEventEnvelope,
  PermissionReplyReceipt,
  PromptDispatch,
} from "./transport";
import {
  OPEN_CODE_V2_EVENT_SYNC_TIMEOUT_MS,
  OpenCodePromptReceiptUnavailableError,
  markPromptNotSent,
} from "./transport";
import {
  createV2EventMappingState,
  isV2QuestionForm,
  mapV2Event,
  mapV2Message,
  mapV2PermissionRules,
  mapV2PendingInbox,
  mapV2PromptParts,
  mapV2Question,
  mapV2QuestionAnswer,
  mapV2Session,
  V2_DURABLE_EVENT_TYPES,
} from "./v2Mapping";
import {
  MESSAGE_LIST_LIMIT,
  SDK_OPERATION_TIMEOUT_MS,
  SESSION_LIST_LIMIT,
} from "../lib/constants";

type RecordValue = Record<string, unknown>;
type FetchOptions = {
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
};

const API_OPERATION_TIMEOUT_MS = SDK_OPERATION_TIMEOUT_MS;
const SESSION_CREATE_TIMEOUT_MS = 180_000;
// OpenCode 2.2.5 boots a folder's instance (plugins, model catalog: 6-8 s cold)
// while the first prompt POST waits, not during session creation.
const PROMPT_DISPATCH_TIMEOUT_MS = 180_000;
// Replies normally confirm in ~70 ms but OpenCode has taken 3-5.5 s to answer
// one it had already applied; each attempt gets this long.
const PERMISSION_REPLY_TIMEOUT_MS = 15_000;
const PERMISSION_REPLY_ATTEMPTS = 3;
// A busy host (several council sessions opening at once) has kept OpenCode
// from sending stream headers for over 5 s while it was otherwise healthy.
const EVENT_CONNECT_TIMEOUT_MS = 30_000;
const EVENT_RECONNECT_ATTEMPTS = 3;
const IDLE_WAIT_TIMEOUT_MS = 60_000;
const LIST_PAGE_SIZE = 100;
const MESSAGE_PAGE_SIZE = 100;

export class V2OpenCodeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    readonly openCodeErrorSource?: "opencode_server" | "opencode_prompt",
    options?: ErrorOptions,
  ) {
    super(errorMessage(status, body), options);
    this.name = "V2OpenCodeHttpError";
  }
}

interface SseConnection {
  iterator: AsyncIterator<unknown>;
  next(
    timeoutMs?: number,
    timeoutMessage?: string,
  ): Promise<IteratorResult<unknown>>;
  close(): Promise<void>;
}

interface SessionLogScan {
  cursor: number;
  coverageComplete: boolean;
  hasWatermark: boolean;
  hasUnmappedEvents: boolean;
  /** Retention was proved before this scan or anchored by its first contiguous payload. */
  hasRetainedHistory: boolean;
  hasSequenceOmissions: boolean;
  replayedEventCount: number;
}

interface NativeToolCallContext {
  toolName?: string;
  input?: RecordValue;
  inputComplete: boolean;
}

interface RelatedSessionRoutingState {
  rootSessionId: string;
  descendants: Set<string>;
  directories: Map<string, string>;
  toolCalls: Map<string, NativeToolCallContext>;
  toolInputText: Map<string, string>;
}

function createRelatedSessionRoutingState(
  rootSessionId: string,
  directory?: string,
): RelatedSessionRoutingState {
  return {
    rootSessionId,
    descendants: new Set(),
    directories: new Map(directory ? [[rootSessionId, directory]] : []),
    toolCalls: new Map(),
    toolInputText: new Map(),
  };
}

function rawSessionId(raw: RecordValue): string | undefined {
  const data = asRecord(raw.data);
  return stringValue(data?.sessionID) ?? stringValue(asRecord(data?.form)?.sessionID);
}

function validDurableSessionEvent(raw: RecordValue, sessionId: string): boolean {
  if (raw.durable === undefined && !V2_DURABLE_EVENT_TYPES.has(String(raw.type))) return true;
  const durable = asRecord(raw.durable);
  const aggregateID = stringValue(durable?.aggregateID);
  const sequence = numberValue(durable?.seq);
  return aggregateID === sessionId &&
    sequence !== undefined &&
    Number.isSafeInteger(sequence) &&
    sequence >= 0 &&
    (rawSessionId(raw) === undefined || rawSessionId(raw) === aggregateID);
}

function observeSessionCreated(
  raw: RecordValue,
  state: RelatedSessionRoutingState,
): void {
  if (raw.type !== "session.created") return;
  const data = asRecord(raw.data);
  const sessionId = rawSessionId(raw);
  const parentId = stringValue(data?.parentID);
  const directory = stringValue(asRecord(data?.location)?.directory) ?? stringValue(data?.directory);
  if (
    !sessionId ||
    !validDurableSessionEvent(raw, sessionId)
  ) return;

  if (sessionId === state.rootSessionId) {
    if (directory) state.directories.set(sessionId, directory);
    return;
  }
  if (!parentId || (parentId !== state.rootSessionId && !state.descendants.has(parentId))) return;
  state.descendants.add(sessionId);
  if (directory) state.directories.set(sessionId, directory);
  else state.directories.delete(sessionId);
}

function nativeToolCallKey(sessionId: string, messageId: string, callId: string): string {
  return JSON.stringify([sessionId, messageId, callId]);
}

function parseNativeToolInput(value: unknown): RecordValue | null {
  const direct = asRecord(value);
  if (direct) return direct;
  if (typeof value !== "string") return null;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function observeNativeToolInput(
  raw: RecordValue,
  sessionId: string,
  state: RelatedSessionRoutingState,
): void {
  const type = String(raw.type);
  if (!type.startsWith("session.tool.")) return;
  const data = asRecord(raw.data);
  const callId = stringValue(data?.id);
  const messageId = stringValue(data?.assistantMessageID) ?? stringValue(data?.messageID);
  if (!data || !callId || !messageId) return;
  const key = nativeToolCallKey(sessionId, messageId, callId);
  const context = state.toolCalls.get(key) ?? { inputComplete: false };

  // The streamed text is only a fallback until the input is known: dropped once consumed, so a
  // subscription does not keep every call's input twice, and reset when an input restarts.
  if (type === "session.tool.input.started") {
    context.toolName = stringValue(data.name) ?? context.toolName;
    context.input = undefined;
    context.inputComplete = false;
    state.toolInputText.delete(key);
  } else if (type === "session.tool.input.delta") {
    const delta = stringValue(data.delta);
    if (delta !== undefined) {
      state.toolInputText.set(key, `${state.toolInputText.get(key) ?? ""}${delta}`);
    }
  } else if (type === "session.tool.input.ended") {
    const input = parseNativeToolInput(data.input) ??
      parseNativeToolInput(data.text) ??
      parseNativeToolInput(state.toolInputText.get(key));
    if (input) {
      context.input = input;
      context.inputComplete = true;
      state.toolInputText.delete(key);
    }
  } else if (type === "session.tool.called") {
    const input = parseNativeToolInput(data.input) ??
      parseNativeToolInput(state.toolInputText.get(key));
    if (input) {
      context.input = input;
      context.inputComplete = true;
    }
    context.toolName = stringValue(data.name) ?? context.toolName;
    state.toolInputText.delete(key);
  }

  state.toolCalls.set(key, context);
}

function withPermissionDirectory(
  envelope: OpenCodeTransportEventEnvelope,
  raw: RecordValue,
  state: RelatedSessionRoutingState,
): OpenCodeTransportEventEnvelope {
  const event = envelope.event;
  if (event?.type !== "permission" || event.action !== "asked") return envelope;
  let permissionDirectory = state.directories.get(event.sessionId);
  let permissionDirectoryUnverified = false;
  const data = asRecord(raw.data);
  const source = asRecord(data?.source);
  if (event.permission === "bash" && source?.type !== "tool") {
    permissionDirectoryUnverified = true;
  } else if (event.permission === "bash") {
    const messageId = stringValue(source?.messageID);
    const callId = stringValue(source?.id);
    const call = messageId && callId
      ? state.toolCalls.get(nativeToolCallKey(event.sessionId, messageId, callId))
      : undefined;
    const isShellCall = call?.toolName === "bash" || call?.toolName === "shell";
    if (!call || !call.inputComplete || !isShellCall || !call.input) {
      permissionDirectoryUnverified = true;
    } else if (Object.hasOwn(call.input, "workdir")) {
      const workdir = call.input.workdir;
      if (typeof workdir !== "string" || !workdir.trim()) {
        permissionDirectoryUnverified = true;
        permissionDirectory = undefined;
      } else if (isAbsolute(workdir)) {
        permissionDirectory = resolve(workdir);
      } else if (permissionDirectory) {
        permissionDirectory = resolve(permissionDirectory, workdir);
      } else {
        permissionDirectoryUnverified = true;
      }
    } else if (!permissionDirectory) {
      permissionDirectoryUnverified = true;
    }
  }
  if (!permissionDirectory) permissionDirectoryUnverified = true;

  return {
    ...envelope,
    event: {
      ...event,
      ...(permissionDirectory ? { permissionDirectory } : {}),
      ...(permissionDirectoryUnverified ? { permissionDirectoryUnverified: true } : {}),
    },
  };
}

function mapDescendantPermission(
  raw: RecordValue,
  sessionId: string,
  state: RelatedSessionRoutingState,
): OpenCodeTransportEventEnvelope | null {
  if (raw.type !== "permission.asked") return null;
  const mapped = mapV2Event(raw, sessionId);
  if (mapped?.event?.type !== "permission" || mapped.event.action !== "asked") return null;
  const enriched = withPermissionDirectory(mapped, raw, state);
  return { event: enriched.event };
}

function confirmsV2Permissions(
  actual: unknown,
  requested: ReturnType<typeof mapV2PermissionRules>,
): boolean {
  if (!Array.isArray(actual) || actual.length !== requested.length) return false;
  return requested.every((rule, index) => {
    const applied = asRecord(actual[index]);
    return applied?.action === rule.action &&
      applied.resource === rule.resource &&
      applied.effect === rule.effect;
  });
}

export class V2OpenCodeTransport implements OpenCodeTransport {
  readonly protocol = "v2" as const;
  private readonly baseUrl: URL;
  private readonly headers: Headers;
  private readonly fetcher: typeof globalThis.fetch;
  /** Proof that a session's log retains payloads, rather than emitting watermarks only. */
  private readonly retainedLogSessions = new Set<string>();

  constructor(baseUrl: string, options: FetchOptions = {}) {
    this.baseUrl = new URL(baseUrl);
    if (!this.baseUrl.pathname.endsWith("/")) this.baseUrl.pathname += "/";
    this.headers = new Headers(options.headers);
    this.fetcher = options.fetch ?? globalThis.fetch;
  }

  async createSession(
    projectPath: string,
    options?: OpenCodeSessionCreateOptions,
    signal?: AbortSignal,
  ): Promise<Session> {
    const body = await this.request("/api/session", {
      method: "POST",
      signal,
      timeoutMs: SESSION_CREATE_TIMEOUT_MS,
      body: {
        location: { directory: projectPath },
        // Avoid asynchronous auto-title usage leaving a private sequence after the turn ends.
        title: "LoopTroop",
        ...(options?.permission
          ? { permissions: mapV2PermissionRules(options.permission) }
          : {}),
      },
    });
    return mapV2Session(dataOf(body));
  }

  async deleteSession(
    sessionId: string,
    _directory?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.request(`/api/session/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
        signal,
        expectedStatus: 204,
      });
    } catch (error) {
      if (!isSessionNotFound(error)) throw error;
    }
  }

  async updateSession(
    sessionId: string,
    _directory: string | undefined,
    options: OpenCodeSessionUpdateOptions,
    signal?: AbortSignal,
  ): Promise<void> {
    if (options.permission === undefined) return;
    const path = `/api/session/${encodeURIComponent(sessionId)}`;
    const permissions = mapV2PermissionRules(options.permission);
    await this.request(path, {
      method: "PATCH",
      signal,
      expectedStatus: 204,
      body: { permissions },
    });
    const session = asRecord(dataOf(await this.request(path, { signal })));
    if (!confirmsV2Permissions(session?.permissions, permissions))
      throw new Error("OpenCode did not confirm the requested session permissions. Upgrade OpenCode before retrying.");
  }

  async getSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Session | null> {
    try {
      const body = await this.request(
        `/api/session/${encodeURIComponent(sessionId)}`,
        { signal },
      );
      return mapV2Session(dataOf(body));
    } catch (error) {
      if (isSessionNotFound(error)) return null;
      throw error;
    }
  }

  /** Up to the cap, best effort; not proof of completeness (see `listAllSessionIds`). */
  async listSessions(signal?: AbortSignal): Promise<Session[]> {
    const sessions: Session[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    while (sessions.length < SESSION_LIST_LIMIT) {
      const query = new URLSearchParams({
        limit: String(
          Math.min(LIST_PAGE_SIZE, SESSION_LIST_LIMIT - sessions.length),
        ),
        ...(!cursor ? { order: "desc" } : {}),
      });
      if (cursor) query.set("cursor", cursor);
      const page = asRecord(
        await this.request(`/api/session?${query}`, { signal }),
      );
      for (const session of arrayValue(page?.data)) {
        if (sessions.length >= SESSION_LIST_LIMIT) break;
        sessions.push(mapV2Session(session));
      }
      const next = stringValue(asRecord(page?.cursor)?.next);
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return sessions;
  }

  /**
   * Like `listSessions`, but only an answer the server proves complete: paging
   * ended because the server said there was no next page. A page that is not a
   * list, a cursor that is not a string or was already given, a page that adds
   * no new session, or running out of pages before the cap all mean more may
   * exist (or the server is misbehaving), so the answer is null. Bounded by page
   * count, because startup waits on this.
   */
  async listAllSessionIds(signal?: AbortSignal): Promise<ReadonlySet<string> | null> {
    const ids = new Set<string>();
    const seenCursors = new Set<string>();
    const pageLimit = Math.ceil(SESSION_LIST_LIMIT / LIST_PAGE_SIZE);
    let cursor: string | undefined;

    for (let pageCount = 0; pageCount < pageLimit; pageCount++) {
      const query = new URLSearchParams({
        limit: String(Math.min(LIST_PAGE_SIZE, SESSION_LIST_LIMIT - ids.size)),
        ...(!cursor ? { order: "desc" } : {}),
      });
      if (cursor) query.set("cursor", cursor);
      const page = asRecord(
        await this.request(`/api/session?${query}`, { signal }),
      );
      if (!Array.isArray(page?.data)) return null;
      const before = ids.size;
      for (const session of page.data) ids.add(mapV2Session(session).id);
      // Every page carries a cursor object; `listChildSessions` relies on that too.
      const pageCursor = asRecord(page.cursor);
      if (!pageCursor) return null;
      const next = pageCursor.next;
      if (next === undefined || next === null) return ids;
      if (typeof next !== "string" || next.length === 0) return null;
      if (seenCursors.has(next) || ids.size === before) return null;
      if (ids.size >= SESSION_LIST_LIMIT) return null;
      seenCursors.add(next);
      cursor = next;
    }
    return null;
  }

  private async hydrateRelatedSessions(
    rootSessionId: string,
    state: RelatedSessionRoutingState,
    signal?: AbortSignal,
  ): Promise<void> {
    const queue = [rootSessionId];
    const visited = new Set(queue);
    const descendants = new Set<string>();
    const directories = new Map<string, string>();
    const rootDirectory = state.directories.get(rootSessionId);
    if (rootDirectory) directories.set(rootSessionId, rootDirectory);
    for (let index = 0; index < queue.length; index++) {
      const parentId = queue[index]!;
      for (const child of await this.listChildSessions(parentId, signal)) {
        if (visited.has(child.id)) continue;
        if (descendants.size >= SESSION_LIST_LIMIT)
          throw new Error("OpenCode v2 returned too many related child sessions");
        visited.add(child.id);
        descendants.add(child.id);
        const directory = child.directory ?? state.directories.get(child.id);
        if (directory) directories.set(child.id, directory);
        queue.push(child.id);
      }
    }
    state.descendants = descendants;
    state.directories = directories;
  }

  private async listChildSessions(
    parentId: string,
    signal?: AbortSignal,
  ): Promise<Session[]> {
    const sessions: Session[] = [];
    const seenCursors = new Set<string>();
    const pageLimit = Math.ceil(SESSION_LIST_LIMIT / LIST_PAGE_SIZE);
    let cursor: string | undefined;
    let pageCount = 0;

    while (pageCount < pageLimit) {
      pageCount++;
      const query = new URLSearchParams({
        parentID: parentId,
        limit: String(LIST_PAGE_SIZE),
      });
      if (cursor) query.set("cursor", cursor);
      const page = asRecord(
        await this.request("/api/session", { query, signal }),
      );
      if (!page || !Array.isArray(page.data))
        throw new Error("OpenCode v2 returned an invalid child session list");
      sessions.push(...page.data.map(mapV2Session));
      const pageCursor = asRecord(page.cursor);
      if (!pageCursor)
        throw new Error("OpenCode v2 returned an invalid child session cursor");
      const next = pageCursor.next;
      if (next !== undefined && next !== null && typeof next !== "string")
        throw new Error("OpenCode v2 returned an invalid child session cursor");
      if (typeof next !== "string" || !next) break;
      if (seenCursors.has(next))
        throw new Error("OpenCode v2 returned a repeated child session cursor");
      if (pageCount >= pageLimit)
        throw new Error("OpenCode v2 returned too many child session pages");
      seenCursors.add(next);
      cursor = next;
    }
    return sessions;
  }

  async getSessionMessages(
    sessionId: string,
    _directory?: string,
    signal?: AbortSignal,
  ): Promise<Message[]> {
    return this.readSessionMessages(sessionId, signal, MESSAGE_LIST_LIMIT);
  }

  private async readSessionMessages(
    sessionId: string,
    signal: AbortSignal | undefined,
    limit: number,
  ): Promise<Message[]> {
    const messages: Message[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    while (messages.length < limit) {
      const query = new URLSearchParams({
        limit: String(
          Math.min(MESSAGE_PAGE_SIZE, limit - messages.length),
        ),
        ...(!cursor ? { order: "desc" } : {}),
      });
      if (cursor) query.set("cursor", cursor);
      const page = asRecord(
        await this.request(
          `/api/session/${encodeURIComponent(sessionId)}/message?${query}`,
          { signal },
        ),
      );
      for (const item of arrayValue(page?.data)) {
        if (messages.length >= limit) break;
        const message = mapV2Message(item, sessionId);
        if (message) messages.push(message);
      }
      const next = stringValue(asRecord(page?.cursor)?.next);
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return messages.reverse();
  }

  async subscribeToEvents(
    sessionId: string,
    directory: string | undefined,
    signal?: AbortSignal,
    _stepFinishSafetyMs?: number,
    afterCursor?: number,
  ): Promise<OpenCodeEventSubscription> {
    const cleanupController = new AbortController();
    const streamSignal = signal
      ? AbortSignal.any([signal, cleanupController.signal])
      : cleanupController.signal;
    const connection = await this.openEventStream(streamSignal);
    const ownedConnections = new Set<SseConnection>([connection]);
    const relatedSessions = createRelatedSessionRoutingState(sessionId, directory);
    const closeConnections = async () => {
      if (!cleanupController.signal.aborted) {
        cleanupController.abort(
          new DOMException(
            "OpenCode v2 event subscription closed",
            "AbortError",
          ),
        );
      }
      await Promise.all(
        [...ownedConnections].map(async (owned) => {
          await owned.close();
          ownedConnections.delete(owned);
        }),
      );
    };
    let backlog: OpenCodeTransportEventEnvelope[] = [];
    let mappingState = createV2EventMappingState();
    let scan: SessionLogScan;
    try {
      await this.hydrateRelatedSessions(sessionId, relatedSessions, streamSignal);
      scan = await this.scanSessionLog(
        sessionId,
        afterCursor,
        streamSignal,
        afterCursor === undefined ? undefined : (event) => backlog.push(event),
        mappingState,
        relatedSessions,
      );
    } catch (error) {
      await closeConnections();
      throw error;
    }
    let cursor = scan.cursor;
    let coverageComplete =
      scan.coverageComplete &&
      scan.hasWatermark &&
      !scan.hasUnmappedEvents &&
      !(scan.hasSequenceOmissions && scan.replayedEventCount === 0);
    if (
      afterCursor !== undefined &&
      !coverageComplete &&
      !scan.hasUnmappedEvents &&
      scan.hasWatermark
    ) {
      // With persist=false the log supplies a watermark but no payloads.
      // The public stream omits internal durable events such as title usage.
      // A contiguous first event anchors the connection; later gaps can be
      // private events. Replay must account for every sequence after a disconnect.
      const liveEvents: OpenCodeTransportEventEnvelope[] = [];
      const liveState = createV2EventMappingState();
      let liveCursor = afterCursor;
      const liveSequences = new Set<number>();
      let streamGap = false;
      const deadline = Date.now() + OPEN_CODE_V2_EVENT_SYNC_TIMEOUT_MS;
      try {
        while (liveCursor < cursor) {
          const remaining = deadline - Date.now();
          if (remaining <= 0)
            throw new DOMException(
              "OpenCode v2 live event coverage did not reach log.synced",
              "TimeoutError",
            );
          const result = await connection.next(
            remaining,
            "OpenCode v2 live event coverage did not reach log.synced",
          );
          if (result.done)
            throw new Error(
              "OpenCode v2 event stream ended before live coverage reached log.synced",
            );
          const raw = asRecord(result.value);
          if (!raw || typeof raw.type !== "string")
            throw new Error(
              "OpenCode v2 event stream returned an invalid event",
            );
          if (raw.type === "server.connected") continue;

          const durable = asRecord(raw.durable);
          const aggregateID = stringValue(durable?.aggregateID);
          const sequence = numberValue(durable?.seq);
          const data = asRecord(raw.data);
          const formSessionID = stringValue(asRecord(data?.form)?.sessionID);
          const rawSessionID = stringValue(data?.sessionID) ?? formSessionID;
          observeSessionCreated(raw, relatedSessions);
          if (
            rawSessionID &&
            rawSessionID !== sessionId &&
            relatedSessions.descendants.has(rawSessionID)
          ) {
            if (validDurableSessionEvent(raw, rawSessionID)) {
              observeNativeToolInput(raw, rawSessionID, relatedSessions);
              const childPermission = mapDescendantPermission(raw, rawSessionID, relatedSessions);
              if (childPermission) liveEvents.push(childPermission);
            }
            continue;
          }
          if (
            rawSessionID !== sessionId &&
            formSessionID !== sessionId &&
            aggregateID !== sessionId &&
            (rawSessionID || formSessionID || aggregateID)
          )
            continue;
          if (
            (formSessionID !== undefined && rawSessionID !== formSessionID) ||
            ((raw.durable !== undefined ||
              V2_DURABLE_EVENT_TYPES.has(raw.type)) &&
              (!aggregateID ||
                sequence === undefined ||
                !Number.isSafeInteger(sequence) ||
                sequence < 0 ||
                (rawSessionID !== undefined && rawSessionID !== aggregateID)))
          ) {
            streamGap = true;
            break;
          }
          if (
            aggregateID === sessionId &&
            sequence !== undefined &&
            Number.isSafeInteger(sequence)
          ) {
            if (sequence <= afterCursor || liveSequences.has(sequence))
              continue;
            if (
              sequence <= liveCursor ||
              (liveSequences.size === 0 && sequence !== afterCursor + 1)
            ) {
              streamGap = true;
              break;
            }
            observeNativeToolInput(raw, sessionId, relatedSessions);
            const mapped = mapV2Event(raw, sessionId, liveState);
            if (!mapped) {
              streamGap = true;
              break;
            }
            const enriched = withPermissionDirectory(mapped, raw, relatedSessions);
            liveEvents.push(
              sequence === liveCursor + 1
                ? enriched
                : { ...enriched, observedAfter: liveCursor },
            );
            liveSequences.add(sequence);
            liveCursor = sequence;
          } else if (rawSessionID === sessionId) {
            observeNativeToolInput(raw, sessionId, relatedSessions);
            const mapped = mapV2Event(raw, sessionId, liveState);
            if (mapped) liveEvents.push(withPermissionDirectory(mapped, raw, relatedSessions));
          }
        }
        coverageComplete = !streamGap && liveCursor >= cursor;
      } catch {
        if (signal?.aborted) {
          await closeConnections();
          throw signal.reason;
        }
        coverageComplete = false;
      }
      if (coverageComplete) {
        // The ordered live range supersedes any partial persisted replay. It
        // is the only evidence used for this range, avoiding duplicate stateful
        // mapping of text/tool frames.
        backlog = liveEvents;
        mappingState = liveState;
        // OpenCode commits durable events before publishing them, including any overshoot.
        cursor = liveCursor;
      } else if (streamGap) {
        backlog = [...liveEvents, { coverageGap: true }];
      }
    }
    const generator = this.followEvents(
      connection,
      sessionId,
      cursor,
      afterCursor ?? cursor,
      backlog,
      streamSignal,
      ownedConnections,
      closeConnections,
      mappingState,
      relatedSessions,
      afterCursor === undefined
        ? !scan.hasWatermark
        : !coverageComplete || !scan.hasWatermark,
    );
    return {
      ...(scan.hasWatermark ? { cursor } : {}),
      initialEvents: backlog,
      coverageComplete:
        afterCursor === undefined ? scan.hasWatermark : coverageComplete,
      events: closeOnIteratorReturn(generator, closeConnections),
      close: closeConnections,
    };
  }

  async waitForIdle(
    sessionId: string,
    _directory?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request(
      `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`,
      {
        method: "POST",
        signal,
        timeoutMs: signal ? null : IDLE_WAIT_TIMEOUT_MS,
        expectedStatus: 204,
      },
    );
  }

  async readSessionLog(
    sessionId: string,
    after?: number,
    signal?: AbortSignal,
  ): Promise<OpenCodeSessionLog> {
    const events: OpenCodeTransportEventEnvelope[] = [];
    const scan = await this.scanSessionLog(
      sessionId,
      after,
      signal,
      (event) => events.push(event),
      createV2EventMappingState(),
    );
    return {
      events,
      ...(scan.hasWatermark ? { cursor: scan.cursor } : {}),
      coverageComplete: scan.coverageComplete && scan.hasWatermark,
      ...(scan.hasUnmappedEvents ? { hasUnmappedEvents: true } : {}),
      ...(scan.hasRetainedHistory ? { hasRetainedHistory: true as const } : {}),
    };
  }

  async listPendingInboxes(
    sessionId: string,
    _directory?: string,
    signal?: AbortSignal,
  ): Promise<readonly OpenCodePendingInbox[]> {
    const response = dataOf(
      await this.request(
        `/api/session/${encodeURIComponent(sessionId)}/inbox`,
        { signal },
      ),
    );
    if (!Array.isArray(response))
      throw new Error("OpenCode v2 returned an invalid pending inbox list");
    return response.map((item) => {
      const inbox = mapV2PendingInbox(item);
      if (!inbox)
        throw new Error("OpenCode v2 returned a pending inbox without an id");
      if (inbox.sessionID !== sessionId)
        throw new Error("OpenCode v2 returned a pending inbox for a different session");
      return inbox;
    });
  }

  async getPendingPermissions(
    sessionId: string,
    directory?: string,
    signal?: AbortSignal,
  ): Promise<OpenCodeTransportEventEnvelope[]> {
    const relatedSessions = createRelatedSessionRoutingState(sessionId, directory);
    await this.hydrateRelatedSessions(sessionId, relatedSessions, signal);
    const permissionSessionIds = [sessionId, ...relatedSessions.descendants];
    const responses = await this.readPendingPermissionResponses(
      permissionSessionIds,
      signal,
    );
    for (const [index, pendingSessionId] of permissionSessionIds.entries()) {
      const pending = dataOf(responses[index]);
      if (!Array.isArray(pending) || !pending.some(request => ["shell", "bash"].includes(String(asRecord(request)?.action)))) continue;
      const messages = await this.getSessionMessages(pendingSessionId, relatedSessions.directories.get(pendingSessionId), signal);
      for (const message of messages) {
        if (message.role !== "assistant" || message.info?.sessionID !== pendingSessionId) continue;
        for (const part of message.parts ?? []) {
          if (part.type !== "tool" || part.sessionID !== pendingSessionId) continue;
          const tool = part as ToolMessagePart;
          if (!tool.callID || !tool.state.input) continue;
          relatedSessions.toolCalls.set(nativeToolCallKey(pendingSessionId, message.id, tool.callID), {
            toolName: tool.tool, input: tool.state.input, inputComplete: true,
          });
        }
      }
    }
    return this.mapPendingPermissionResponses(
      permissionSessionIds,
      responses,
      createV2EventMappingState(),
      relatedSessions,
    );
  }

  private async readPendingPermissionResponses(
    permissionSessionIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<Array<unknown | null>> {
    return await Promise.all(permissionSessionIds.map(async (permissionSessionId) => {
      try {
        return await this.request(
          `/api/session/${encodeURIComponent(permissionSessionId)}/permission`,
          { signal },
        );
      } catch (error) {
        if (permissionSessionId !== permissionSessionIds[0] && isSessionNotFound(error)) return null;
        throw error;
      }
    }));
  }

  private mapPendingPermissionResponses(
    permissionSessionIds: readonly string[],
    responses: readonly (unknown | null)[],
    mappingState: ReturnType<typeof createV2EventMappingState>,
    relatedSessions: RelatedSessionRoutingState,
  ): OpenCodeTransportEventEnvelope[] {
    const pendingPermissions: OpenCodeTransportEventEnvelope[] = [];
    for (const [index, permissionSessionId] of permissionSessionIds.entries()) {
      const response = responses[index];
      if (response === null) continue;
      const rawRequests = dataOf(response);
      if (!Array.isArray(rawRequests))
        throw new Error("OpenCode v2 returned an invalid pending permission list");
      for (const request of rawRequests) {
        const rawPermission = { type: "permission.asked", data: request };
        const event = mapV2Event(rawPermission, permissionSessionId, mappingState, true);
        if (!event?.event || event.event.type !== "permission")
          throw new Error("OpenCode v2 returned an invalid pending permission request");
        pendingPermissions.push(withPermissionDirectory(event, rawPermission, relatedSessions));
      }
    }
    return pendingPermissions;
  }

  async dispatchPrompt(
    request: OpenCodePromptRequest,
    signal?: AbortSignal,
  ): Promise<PromptDispatch> {
    if (request.tools && Object.keys(request.tools).length > 0) {
      throw new Error("OpenCode v2 does not support per-prompt tool overrides");
    }

    const prompt = mapV2PromptParts(request.parts, request.system);
    if (request.variant && !request.model) {
      throw new Error(
        "OpenCode v2 requires a model selection when setting a model variant",
      );
    }
    // Model, agent and instruction setup run before the prompt POST: a failure
    // here means the prompt was never sent, so the adapter may repeat it.
    try {
      if (request.model) {
        await this.request(
          `/api/session/${encodeURIComponent(request.sessionId)}/model`,
          {
            method: "POST",
            signal,
            expectedStatus: 204,
            body: {
              model: {
                id: request.model.modelID,
                providerID: request.model.providerID,
                ...(request.variant ? { variant: request.variant } : {}),
              },
            },
          },
        );
      }
      if (request.agent) {
        await this.request(
          `/api/session/${encodeURIComponent(request.sessionId)}/agent`,
          {
            method: "POST",
            signal,
            expectedStatus: 204,
            body: { agent: request.agent },
          },
        );
      }

      const instructionsPath = `/api/experimental/session/${encodeURIComponent(request.sessionId)}/instructions/entries/looptroop`;
      if (prompt.instructions) {
        await this.request(instructionsPath, {
          method: "PUT",
          signal,
          expectedStatus: 204,
          body: { value: prompt.instructions },
        });
      } else {
        await this.request(instructionsPath, {
          method: "DELETE",
          signal,
          expectedStatus: 204,
        });
      }
    } catch (error) {
      throw markPromptNotSent(error);
    }

    let body: unknown;
    try {
      body = await this.request(
        `/api/session/${encodeURIComponent(request.sessionId)}/prompt`,
        {
          method: "POST",
          signal,
          serverOperation: false,
          timeoutMs: PROMPT_DISPATCH_TIMEOUT_MS,
          body: {
            text: prompt.text,
            ...(prompt.files.length > 0 ? { files: prompt.files } : {}),
            resume: request.noReply !== true,
          },
        },
      );
    } catch (error) {
      // Explicit client rejections prove the prompt was not accepted and must
      // retain their status for the existing provider retry/billing rules.
      // A server error or a lost/aborted response can occur after enqueue.
      if (
        error instanceof V2OpenCodeHttpError &&
        error.status >= 400 &&
        error.status < 500
      )
        throw error;
      throw new OpenCodePromptReceiptUnavailableError(request.sessionId, {
        cause: error,
      });
    }
    const accepted = asRecord(dataOf(body));
    const inboxID = stringValue(accepted?.id);
    if (!inboxID)
      throw new OpenCodePromptReceiptUnavailableError(request.sessionId);
    return { kind: "accepted", receipt: { inboxID } };
  }

  async listPendingQuestions(
    projectPath?: string,
    sessionId?: string,
    directory?: string,
    signal?: AbortSignal,
  ): Promise<OpenCodeQuestionRequest[]> {
    let forms: unknown[];
    if (sessionId) {
      forms = arrayValue(
        dataOf(
          await this.request(
            `/api/session/${encodeURIComponent(sessionId)}/form`,
            { signal },
          ),
        ),
      );
    } else {
      const location = directory ?? projectPath;
      const query = new URLSearchParams();
      if (location) query.set("location[directory]", location);
      const suffix = query.size > 0 ? `?${query}` : "";
      const response = await this.request(`/api/form${suffix}`, { signal });
      const payload = asRecord(response);
      forms = Array.isArray(response) ? response : arrayValue(payload?.data);
    }

    return forms
      .map((form) => mapV2Question(form))
      .filter(
        (form): form is OpenCodeQuestionRequest =>
          Boolean(form) && (!sessionId || form?.sessionID === sessionId),
      );
  }

  async replyQuestion(
    sessionId: string,
    requestId: string,
    answers: OpenCodeQuestionAnswer[],
    _directory: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const form = await this.getQuestionForm(sessionId, requestId, signal);
    const answer = mapV2QuestionAnswer(form, answers);
    await this.request(
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(requestId)}/reply`,
      {
        method: "POST",
        signal,
        expectedStatus: 204,
        body: { answer },
      },
    );
  }

  async rejectQuestion(
    sessionId: string,
    requestId: string,
    _directory: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.getQuestionForm(sessionId, requestId, signal);
    await this.request(
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(requestId)}`,
      {
        method: "DELETE",
        signal,
        expectedStatus: 204,
      },
    );
  }

  async replyPermission(
    sessionId: string,
    permissionId: string,
    reply: "once" | "always" | "reject",
    _directory?: string,
    signal?: AbortSignal,
    message?: string,
  ): Promise<PermissionReplyReceipt> {
    const path = `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permissionId)}/reply`;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.request(path, {
          method: "POST",
          signal,
          expectedStatus: 204,
          timeoutMs: PERMISSION_REPLY_TIMEOUT_MS,
          body: { decision: reply, ...(message ? { message } : {}) },
        });
        return { attempts: attempt, confirmedBy: "response" };
      } catch (error) {
        // The request can only have gone away because an earlier attempt landed.
        if (attempt > 1 && isPermissionNotFound(error))
          return { attempts: attempt, confirmedBy: "not_found_on_retry" };
        if (!isOwnTimeout(error, signal)) throw error;
        // OpenCode acts on a reply before it answers it (an approved command has
        // run 130 ms after the ask while the 204 never came within 5 s), so
        // check whether this one already landed, including after the last
        // attempt, before sending it again or giving up.
        if (!(await this.isPermissionPending(sessionId, permissionId, signal)))
          return { attempts: attempt, confirmedBy: "pending_check" };
        if (attempt >= PERMISSION_REPLY_ATTEMPTS) throw error;
      }
    }
  }

  /** Unknown (the list itself failed) counts as pending, so the reply is sent again. */
  private async isPermissionPending(
    sessionId: string,
    permissionId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const pending = dataOf(
        await this.request(`/api/session/${encodeURIComponent(sessionId)}/permission`, {
          signal,
          timeoutMs: PERMISSION_REPLY_TIMEOUT_MS,
        }),
      );
      if (!Array.isArray(pending)) return true;
      return pending.some((request) => asRecord(request)?.id === permissionId);
    } catch (error) {
      if (signal?.aborted) throw error;
      return true;
    }
  }

  async interruptSession(
    sessionId: string,
    directory?: string,
    operationSignal?: AbortSignal,
  ): Promise<boolean> {
    const signal = operationSignal ?? AbortSignal.timeout(IDLE_WAIT_TIMEOUT_MS);
    try {
      await this.request(
        `/api/session/${encodeURIComponent(sessionId)}/interrupt?resume=false`,
        {
          method: "POST",
          signal,
        },
      );
    } catch (error) {
      if (isSessionNotFound(error)) return true;
      throw error;
    }
    await this.waitForIdle(sessionId, directory, signal);
    return true;
  }

  async retireSession(sessionId: string, directory?: string): Promise<boolean> {
    if (!directory) throw new Error("OpenCode session retirement requires a trusted worktree directory");
    const signal = AbortSignal.timeout(IDLE_WAIT_TIMEOUT_MS);
    const queue = [{ id: sessionId, directory }];
    const visited = new Map<string, string>();
    const directories = new Set<string>();
    const shellOwners = new Map<string, string>();
    for (let index = 0; index < queue.length; index++) {
      const session = queue[index];
      if (!session || visited.has(session.id)) continue;
      if (visited.size >= SESSION_LIST_LIMIT)
        throw new Error("OpenCode returned too many sessions to confirm retirement");
      visited.set(session.id, session.directory);
      directories.add(session.directory);
      let messages: Message[];
      try {
        // A cancelled shell can wake the model later; keep its native tools denied.
        await this.updateSession(session.id, session.directory, {
          permission: [{ permission: "*", pattern: "*", action: "deny" }],
        }, signal);
        await this.interruptSession(session.id, session.directory, signal);
        // A long-lived command's receipt can precede the normal response window.
        messages = await this.readSessionMessages(session.id, signal, Infinity);
      } catch (error) {
        if (!isSessionNotFound(error)) throw error;
        if (session.id === sessionId) return true;
        continue;
      }
      for (const message of messages) {
        if (message.role !== "assistant" || message.info?.sessionID !== session.id) continue;
        for (const part of message.parts ?? []) {
          if (part.type !== "tool" || part.sessionID !== session.id) continue;
          const tool = part as ToolMessagePart;
          const shellID = tool.state.metadata?.shellID;
          if ((tool.tool !== "shell" && tool.tool !== "bash") || typeof shellID !== "string" || !shellID.trim()) continue;
          const previousOwner = shellOwners.get(shellID);
          if (previousOwner && previousOwner !== session.id)
            throw new Error("OpenCode reused a shell ID across sessions during retirement");
          shellOwners.set(shellID, session.id);
        }
      }
      // Stop each parent before discovering children, so an old turn cannot keep adding them.
      for (const child of await this.listChildSessions(session.id, signal)) {
        if (visited.has(child.id)) continue;
        if (!child.directory)
          throw new Error("OpenCode returned a child session without a trusted retirement directory");
        queue.push({ id: child.id, directory: child.directory });
      }
    }
    for (const worktreeDirectory of directories) {
      const query = new URLSearchParams({ directory: worktreeDirectory });
      const listRunning = async () => {
        const payload = asRecord(await this.request("/api/shell", { query, signal }));
        if (!Array.isArray(payload?.data))
          throw new Error("OpenCode returned an invalid shell list during retirement");
        return payload.data.map((value) => {
          const shell = asRecord(value);
          const id = stringValue(shell?.id);
          const owner = stringValue(asRecord(shell?.metadata)?.sessionID);
          if (!id || !shell || !asRecord(shell.metadata) || !["running", "exited", "timeout", "killed"].includes(String(shell.status)))
            throw new Error("OpenCode returned an invalid shell record during retirement");
          if (shell.status !== "running") return undefined;
          const verifiedOwner = shellOwners.get(id);
          if (verifiedOwner && owner !== verifiedOwner)
            throw new Error("OpenCode changed a verified shell's session during retirement");
          if (owner && visited.has(owner) && verifiedOwner !== owner)
            throw new Error("OpenCode has a running session shell without a verified model-tool receipt; retirement is unconfirmed");
          return verifiedOwner ? id : undefined;
        }).filter((id): id is string => id !== undefined);
      };
      for (const shellID of await listRunning()) {
        await this.request(`/api/shell/${encodeURIComponent(shellID)}`, {
          method: "DELETE", query, signal, expectedStatus: 204,
        });
      }
      if ((await listRunning()).length > 0)
        throw new Error("OpenCode still has running task commands; retirement is unconfirmed");
    }
    for (const [id, worktreeDirectory] of visited)
      await this.interruptSession(id, worktreeDirectory, signal);
    return true;
  }

  async checkHealth(signal?: AbortSignal): Promise<HealthStatus> {
    let version: string | undefined;
    try {
      const payload = asRecord(
        dataOf(await this.request("/api/info", { signal })),
      );
      version = stringValue(payload?.version);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const authentication =
        error instanceof V2OpenCodeHttpError &&
        (error.status === 401 || error.status === 403);
      return {
        available: false,
        protocol: "v2",
        failureKind: authentication ? "authentication" : "network",
        error: error instanceof Error ? error.message : String(error),
        ...(authentication
          ? { credentialsSent: this.headers.has("authorization") }
          : {}),
      };
    }

    return { available: true, protocol: "v2", ...(version ? { version } : {}) };
  }

  private async getQuestionForm(
    sessionId: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this.request(
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(requestId)}`,
      { signal },
    );
    const form = dataOf(response);
    if (!isV2QuestionForm(form))
      throw new Error(`OpenCode v2 form ${requestId} is not a question`);
    const record = asRecord(form);
    if (record?.sessionID !== sessionId)
      throw new Error(
        `OpenCode v2 form ${requestId} belongs to another session`,
      );
    return form;
  }

  private async request(
    path: string,
    options: {
      method?: string;
      query?: URLSearchParams;
      body?: unknown;
      signal?: AbortSignal;
      expectedStatus?: number;
      timeoutMs?: number | null;
      serverOperation?: boolean;
    } = {},
  ): Promise<unknown> {
    const url = this.makeUrl(path, options.query);
    const headers = new Headers(this.headers);
    headers.set("accept", "application/json");
    const method = options.method ?? "GET";
    const timeoutMs = options.timeoutMs ?? API_OPERATION_TIMEOUT_MS;
    const timeout =
      options.timeoutMs === null
        ? undefined
        : createTimeoutSignal(
            options.signal,
            timeoutMs,
            `OpenCode did not answer ${method} ${path} within ${timeoutMs / 1000} s`,
          );
    const init: RequestInit = {
      method,
      headers,
      signal: timeout?.signal ?? options.signal,
      redirect: "manual",
    };
    if (options.body !== undefined) {
      headers.set("content-type", "application/json");
      init.body = JSON.stringify(options.body);
    }

    try {
      const response = await this.fetcher(url, init);
      const expectedStatus = options.expectedStatus ?? 200;
      if (response.status !== expectedStatus) {
        throw await httpResponseError(response, options.serverOperation !== false, init.signal ?? undefined);
      }
      if (expectedStatus === 204) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      return await responseBody(response);
    } finally {
      timeout?.dispose();
    }
  }

  private async openSse(
    path: string,
    query: URLSearchParams | undefined,
    signal?: AbortSignal,
  ): Promise<SseConnection> {
    const url = this.makeUrl(path, query);
    const headers = new Headers(this.headers);
    headers.set("accept", "text/event-stream");
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal?.reason);
    if (signal?.aborted) throw signal.reason;
    signal?.addEventListener("abort", abortFromCaller, { once: true });

    const connectTimeout = createTimeoutSignal(
      signal,
      EVENT_CONNECT_TIMEOUT_MS,
      "OpenCode v2 event stream connection timed out",
    );
    const fetchSignal = AbortSignal.any([
      controller.signal,
      connectTimeout.signal,
    ]);

    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: "GET",
        headers,
        signal: fetchSignal,
        redirect: "manual",
      });
    } catch (error) {
      connectTimeout.dispose();
      signal?.removeEventListener("abort", abortFromCaller);
      if (signal?.aborted) throw signal.reason;
      if (connectTimeout.timedOut()) throw connectTimeout.signal.reason;
      throw error;
    }
    // A refusal keeps the deadline until its body is read: that body can stall too.
    if (response.ok || signal?.aborted) connectTimeout.dispose();

    if (signal?.aborted || connectTimeout.timedOut()) {
      await response.body?.cancel().catch(() => undefined);
      signal?.removeEventListener("abort", abortFromCaller);
      throw signal?.aborted ? signal.reason : connectTimeout.signal.reason;
    }

    if (!response.ok) {
      signal?.removeEventListener("abort", abortFromCaller);
      throw await httpResponseError(response, true, signal).finally(connectTimeout.dispose);
    }
    if (
      !response.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("text/event-stream")
    ) {
      signal?.removeEventListener("abort", abortFromCaller);
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        `OpenCode v2 returned ${response.headers.get("content-type") ?? "no content type"} for an event stream`,
      );
    }
    if (!response.body) {
      signal?.removeEventListener("abort", abortFromCaller);
      throw new Error(
        "OpenCode v2 returned an event stream without a response body",
      );
    }

    const events = parseSse(response.body);
    const createIterator = events[Symbol.asyncIterator];
    const iterator = createIterator.call(events);
    let closePromise: Promise<void> | undefined;
    return {
      iterator,
      next: async (timeoutMs, timeoutMessage) => {
        if (!timeoutMs) return await iterator.next();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort(
            new DOMException(
              timeoutMessage ?? "OpenCode v2 event stream timed out",
              "TimeoutError",
            ),
          );
        }, timeoutMs);
        try {
          return await iterator.next();
        } catch (error) {
          if (timedOut) throw controller.signal.reason;
          throw error;
        } finally {
          clearTimeout(timer);
        }
      },
      close: () => {
        closePromise ??= Promise.resolve().then(async () => {
          if (!controller.signal.aborted)
            controller.abort(
              new DOMException("OpenCode v2 event stream closed", "AbortError"),
            );
          signal?.removeEventListener("abort", abortFromCaller);
          try {
            await iterator.return?.(undefined);
          } catch {
            // Closing a fetch stream can reject its pending reader after abort.
          }
        });
        return closePromise;
      },
    };
  }

  private async openEventStream(signal?: AbortSignal): Promise<SseConnection> {
    if (signal?.aborted) throw signal.reason;
    const connection = await this.openSse("/api/event", undefined, signal);
    try {
      const first = await connection.next(
        EVENT_CONNECT_TIMEOUT_MS,
        "OpenCode v2 event stream did not send server.connected",
      );
      if (signal?.aborted) throw signal.reason;
      if (first.done || asRecord(first.value)?.type !== "server.connected") {
        throw new Error(
          "OpenCode v2 event stream did not start with server.connected",
        );
      }
      return connection;
    } catch (error) {
      await connection.close();
      throw error;
    }
  }

  private rememberRetainedLogSession(sessionId: string): void {
    this.retainedLogSessions.delete(sessionId);
    this.retainedLogSessions.add(sessionId);
    if (this.retainedLogSessions.size <= SESSION_LIST_LIMIT) return;
    const oldest = this.retainedLogSessions.values().next().value;
    if (oldest !== undefined) this.retainedLogSessions.delete(oldest);
  }

  private async scanSessionLog(
    sessionId: string,
    after: number | undefined,
    signal: AbortSignal | undefined,
    onEvent?: (event: OpenCodeTransportEventEnvelope) => void,
    mappingState: ReturnType<
      typeof createV2EventMappingState
    > = createV2EventMappingState(),
    relatedSessions?: RelatedSessionRoutingState,
  ): Promise<SessionLogScan> {
    const query = new URLSearchParams({ follow: "false" });
    if (after !== undefined) query.set("after", String(after));
    const deadline = createTimeoutSignal(
      signal,
      OPEN_CODE_V2_EVENT_SYNC_TIMEOUT_MS,
      "OpenCode v2 session log did not reach log.synced",
    );
    let connection: SseConnection | undefined;
    const baselineSequence = after ?? -1;
    let maxSequence = baselineSequence;
    let lastCoveredSequence = baselineSequence;
    let coverageComplete = true;
    let hasUnmappedEvents = false;
    const hadRetainedHistory = this.retainedLogSessions.has(sessionId);
    let hasRetainedHistory = hadRetainedHistory;
    let recoveryRetentionProven = hadRetainedHistory;
    let hasSequenceOmissions = false;
    let replayedEventCount = 0;
    const seen = new Set<number>();
    try {
      connection = await this.openSse(
        `/api/experimental/session/${encodeURIComponent(sessionId)}/log`,
        query,
        deadline.signal,
      );
      while (true) {
        const result = await connection.next();
        if (result.done) {
          if (deadline.signal.aborted) throw deadline.signal.reason;
          throw new Error("OpenCode v2 session log ended before log.synced");
        }
        const event = asRecord(result.value);
        if (!event || typeof event.type !== "string") continue;

        if (event.type === "log.synced") {
          const aggregateID = stringValue(event.aggregateID);
          if (aggregateID !== undefined && aggregateID !== sessionId) {
            throw new Error(
              "OpenCode v2 session log watermark belongs to another session",
            );
          }
          const watermark = numberValue(event.seq);
          const hasWatermark =
            watermark !== undefined && Number.isSafeInteger(watermark);
          if (hasWatermark && watermark < maxSequence) {
            throw new Error(
              "OpenCode v2 session log watermark precedes the requested or observed cursor",
            );
          }
          if (watermark !== undefined && watermark > lastCoveredSequence) {
            hasSequenceOmissions = true;
          }
          // OpenCode shares the aggregate sequence space with internal durable buses.
          // A completed retained-log read accounts for those omissions, including a tail
          // beyond the last public event. Without any retained payload evidence, an
          // advancing marker alone cannot prove what a disconnected live stream missed.
          if (
            !hasWatermark ||
            !coverageComplete ||
            (!hasRetainedHistory && watermark !== baselineSequence)
          ) {
            coverageComplete = false;
          }
          if (
            coverageComplete &&
            watermark !== undefined &&
            watermark > lastCoveredSequence
          ) {
            onEvent?.({
              cursor: watermark,
              ...(watermark > lastCoveredSequence + 1
                ? { observedAfter: lastCoveredSequence }
                : {}),
            });
            lastCoveredSequence = watermark;
          }
          return {
            cursor: Math.max(maxSequence, watermark ?? -1),
            coverageComplete,
            hasWatermark,
            hasUnmappedEvents,
            hasRetainedHistory: recoveryRetentionProven,
            hasSequenceOmissions,
            replayedEventCount,
          };
        }

        const durable = asRecord(event.durable);
        const aggregateID = stringValue(durable?.aggregateID);
        const sequence = numberValue(durable?.seq);
        if (
          aggregateID !== sessionId ||
          sequence === undefined ||
          !Number.isSafeInteger(sequence) ||
          sequence < 0
        ) {
          throw new Error(
            "OpenCode v2 session log returned an event without its session cursor",
          );
        }
        maxSequence = Math.max(maxSequence, sequence);
        hasRetainedHistory = true;
        this.rememberRetainedLogSession(sessionId);
        if (after !== undefined && sequence <= after) continue;
        if (seen.has(sequence)) continue;
        seen.add(sequence);
        if (replayedEventCount === 0 && sequence === baselineSequence + 1) {
          // A contiguous first retained payload anchors this replay. Later holes can
          // only be server-filtered events; a leading hole needs earlier proof.
          recoveryRetentionProven = true;
        }
        replayedEventCount++;
        const previousSequence = lastCoveredSequence;
        if (sequence > previousSequence + 1) hasSequenceOmissions = true;
        if (sequence <= previousSequence) coverageComplete = false;
        else lastCoveredSequence = sequence;
        if (relatedSessions) {
          observeSessionCreated(event, relatedSessions);
          const eventSessionId = rawSessionId(event);
          if (eventSessionId === sessionId || (eventSessionId && relatedSessions.descendants.has(eventSessionId))) {
            observeNativeToolInput(event, eventSessionId!, relatedSessions);
          }
        }
        const mapped = mapV2Event(event, sessionId, mappingState, true);
        if (mapped) {
          const enriched = relatedSessions
            ? withPermissionDirectory(mapped, event, relatedSessions)
            : mapped;
          onEvent?.({
            ...enriched,
            ...(sequence > previousSequence + 1
              ? { observedAfter: previousSequence }
              : {}),
          });
        } else {
          coverageComplete = false;
          hasUnmappedEvents = true;
        }
      }
    } finally {
      deadline.dispose();
      await connection?.close();
    }
  }

  private async *followEvents(
    initialConnection: SseConnection,
    sessionId: string,
    initialCursor: number,
    baselineCursor: number,
    backlog: OpenCodeTransportEventEnvelope[],
    signal: AbortSignal | undefined,
    ownedConnections: Set<SseConnection>,
    closeConnections: () => Promise<void>,
    state: ReturnType<typeof createV2EventMappingState>,
    relatedSessions: RelatedSessionRoutingState,
    initialCoverageGap: boolean,
  ): AsyncGenerator<OpenCodeTransportEventEnvelope> {
    let connection = initialConnection;
    let cursor = initialCursor;
    let coverageGap = initialCoverageGap;
    let reconnects = 0;
    let connectedAt = Date.now();
    const seen = new Set<number>(
      backlog.flatMap((event) =>
        event.cursor === undefined ? [] : [event.cursor],
      ),
    );

    try {
      for (const event of backlog)
        yield coverageGap ? { ...event, coverageGap: true } : event;
      while (true) {
        if (signal?.aborted) throw signal.reason;
        try {
          const result = await connection.next();
          if (result.done) throw new Error("OpenCode v2 event stream closed");
          const raw = asRecord(result.value);
          if (!raw || typeof raw.type !== "string")
            throw new Error(
              "OpenCode v2 event stream returned an invalid event",
            );
          if (raw.type === "server.connected") continue;
          observeSessionCreated(raw, relatedSessions);
          const formSessionId = stringValue(
            asRecord(asRecord(raw.data)?.form)?.sessionID,
          );
          const rawSessionId =
            stringValue(asRecord(raw.data)?.sessionID) ?? formSessionId;
          const aggregateId = stringValue(asRecord(raw.durable)?.aggregateID);
          const sequence = numberValue(asRecord(raw.durable)?.seq);
          if (
            rawSessionId &&
            rawSessionId !== sessionId &&
            relatedSessions.descendants.has(rawSessionId)
          ) {
            if (validDurableSessionEvent(raw, rawSessionId)) {
              observeNativeToolInput(raw, rawSessionId, relatedSessions);
              const childPermission = mapDescendantPermission(raw, rawSessionId, relatedSessions);
              if (childPermission) yield coverageGap
                ? { ...childPermission, coverageGap: true }
                : childPermission;
            }
            continue;
          }
          if (
            rawSessionId !== sessionId &&
            formSessionId !== sessionId &&
            aggregateId !== sessionId &&
            (rawSessionId || formSessionId || aggregateId)
          )
            continue;
          if (
            (formSessionId !== undefined && rawSessionId !== formSessionId) ||
            ((raw.durable !== undefined ||
              V2_DURABLE_EVENT_TYPES.has(raw.type)) &&
              (!aggregateId ||
                sequence === undefined ||
                !Number.isSafeInteger(sequence) ||
                sequence < 0 ||
                (rawSessionId !== undefined && rawSessionId !== aggregateId)))
          ) {
            coverageGap = true;
            continue;
          }
          if (rawSessionId !== sessionId && aggregateId !== sessionId) continue;
          if (sequence !== undefined && sequence <= baselineCursor) continue;
          if (sequence !== undefined && seen.has(sequence)) continue;
          observeNativeToolInput(raw, sessionId, relatedSessions);
          const observedAfter = cursor;
          if (sequence !== undefined) {
            if (sequence <= cursor) coverageGap = true;
            seen.add(sequence);
            cursor = Math.max(cursor, sequence);
          }

          const mapped = mapV2Event(raw, sessionId, state);
          if (!mapped) {
            if (sequence !== undefined) coverageGap = true;
            continue;
          }
          const enriched = withPermissionDirectory(mapped, raw, relatedSessions);
          if (!coverageGap) reconnects = 0;
          yield coverageGap
            ? { ...enriched, coverageGap: true }
            : sequence !== undefined && sequence > observedAfter + 1
              ? { ...enriched, observedAfter }
              : enriched;
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          // An idle stream sends no event to reset the budget; a connection that lasted was healthy.
          if (!coverageGap && Date.now() - connectedAt >= EVENT_CONNECT_TIMEOUT_MS) reconnects = 0;
          let reconnectError = error;
          while (true) {
            if (++reconnects > EVENT_RECONNECT_ATTEMPTS) {
              throw new Error(
                "OpenCode v2 event stream could not reconnect; the accepted prompt was not resubmitted",
                { cause: reconnectError },
              );
            }
            let reconnected: SseConnection | undefined;
            try {
              reconnected = await this.openEventStream(signal);
              ownedConnections.add(reconnected);
              const fetchPendingPermissions = !coverageGap;
              if (fetchPendingPermissions) {
                await this.hydrateRelatedSessions(sessionId, relatedSessions, signal);
              }
              const permissionSessionIds = fetchPendingPermissions
                ? [sessionId, ...relatedSessions.descendants]
                : [];
              const pendingPermissionsResponses = fetchPendingPermissions
                ? await this.readPendingPermissionResponses(permissionSessionIds, signal)
                : [];
              const replayEvents: OpenCodeTransportEventEnvelope[] = [];
              // Failed replay must not consume text/tool state before a retry.
              const replayState = structuredClone(state);
              const replay = await this.scanSessionLog(
                sessionId,
                cursor,
                signal,
                (event) => replayEvents.push(event),
                replayState,
                relatedSessions,
              );
              const replayGap =
                coverageGap ||
                !replay.coverageComplete ||
                (replay.hasSequenceOmissions &&
                  (!replay.hasRetainedHistory || replay.replayedEventCount === 0));
              const pendingPermissions = !replayGap && fetchPendingPermissions
                ? this.mapPendingPermissionResponses(
                    permissionSessionIds,
                    pendingPermissionsResponses,
                    replayState,
                    relatedSessions,
                  )
                : [];
              await connection.close();
              ownedConnections.delete(connection);
              connection = reconnected;
              connectedAt = Date.now();
              state = replayState;
              coverageGap = replayGap;
              if (!replayGap && replay.cursor > cursor) reconnects = 0;
              for (const event of replayEvents) {
                const sequence = event.cursor;
                if (sequence !== undefined && seen.has(sequence)) continue;
                if (sequence !== undefined) {
                  seen.add(sequence);
                  cursor = Math.max(cursor, sequence);
                }
                yield coverageGap ? { ...event, coverageGap: true } : event;
              }
              for (const permission of pendingPermissions) yield permission;
              cursor = Math.max(cursor, replay.cursor);
              break;
            } catch (retryError) {
              await reconnected?.close();
              if (reconnected) ownedConnections.delete(reconnected);
              if (signal?.aborted) throw signal.reason;
              reconnectError = retryError;
              if (reconnects < EVENT_RECONNECT_ATTEMPTS) {
                try {
                  await delay(250, undefined, { signal });
                } catch (delayError) {
                  throw signal?.aborted ? signal.reason : delayError;
                }
              }
            }
          }
        }
      }
    } finally {
      await closeConnections();
    }
  }

  private makeUrl(path: string, query?: URLSearchParams): URL {
    const url = new URL(path.replace(/^\//, ""), this.baseUrl);
    if (query) {
      for (const [key, value] of query) url.searchParams.append(key, value);
    }
    return url;
  }
}

function closeOnIteratorReturn<T>(
  source: AsyncGenerator<T, void, unknown>,
  close: () => Promise<void>,
): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        next(value?: unknown) {
          return source.next(value);
        },
        async return(value?: unknown) {
          await close();
          return await source.return(value as void);
        },
        async throw(error?: unknown) {
          await close();
          return await source.throw(error);
        },
      };
    },
  };
}

async function* parseSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let lastCharacter = "";
  let heldCarriageReturn = false;
  try {
    while (true) {
      const chunk = await reader.read();
      let text = decoder.decode(chunk.value, { stream: !chunk.done });
      if (heldCarriageReturn) text = `\r${text}`;
      if (buffer.length + text.length > 16 * 1024 * 1024)
        throw new Error("OpenCode v2 sent an event larger than 16 MiB");
      heldCarriageReturn = !chunk.done && text.endsWith("\r");
      if (heldCarriageReturn) text = text.slice(0, -1);
      text = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
      if (chunk.done && (buffer || text)) text += "\n\n";

      // Search only the new text: touching the whole buffer on every chunk made one large event quadratic.
      const found = (lastCharacter + text).indexOf("\n\n");
      let boundary = found < 0 ? -1 : buffer.length - lastCharacter.length + found;
      buffer += text;
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data) {
          try {
            yield JSON.parse(data) as unknown;
          } catch (error) {
            throw new Error(
              "OpenCode v2 sent malformed JSON in an event stream",
              { cause: error },
            );
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
      if (chunk.done) return;
      lastCharacter = buffer && (text.slice(-1) || lastCharacter);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The caller may already have aborted the fetch body.
    }
    reader.releaseLock();
  }
}

function createTimeoutSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  message: string,
) {
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new DOMException(message, "TimeoutError")),
    timeoutMs,
  );
  return {
    signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
    timedOut: () => timeout.signal.aborted,
    dispose: () => clearTimeout(timer),
  };
}

async function responseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function httpResponseError(response: Response, serverOperation: boolean, signal?: AbortSignal): Promise<V2OpenCodeHttpError> {
  let body: unknown;
  let options: ErrorOptions | undefined;
  try {
    body = await responseBody(response);
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))) throw error;
    options = { cause: error };
  }
  const serverAuthentication = asRecord(body)?._tag === "UnauthorizedError"
    || /^Basic\b/i.test(response.headers.get("www-authenticate") ?? "");
  return new V2OpenCodeHttpError(response.status, body,
    serverOperation || serverAuthentication ? "opencode_server" : "opencode_prompt", options);
}

function dataOf(value: unknown): unknown {
  const record = asRecord(value);
  return record && Object.hasOwn(record, "data") ? record.data : value;
}

function isPermissionNotFound(error: unknown): boolean {
  return (
    error instanceof V2OpenCodeHttpError &&
    error.status === 404 &&
    asRecord(error.body)?._tag === "PermissionNotFoundError"
  );
}

/** This transport's own request timer fired, not the caller's signal. */
function isOwnTimeout(error: unknown, signal?: AbortSignal): boolean {
  return asRecord(error)?.name === "TimeoutError" && !signal?.aborted;
}

function isSessionNotFound(error: unknown): error is V2OpenCodeHttpError {
  return (
    error instanceof V2OpenCodeHttpError &&
    error.status === 404 &&
    asRecord(error.body)?._tag === "SessionNotFoundError"
  );
}

function errorMessage(status: number, body: unknown): string {
  const message = findMessage(body);
  return message
    ? `OpenCode v2 request failed (HTTP ${status}): ${message}`
    : `OpenCode v2 request failed (HTTP ${status})`;
}

function findMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  const record = asRecord(value);
  if (!record) return typeof value === "string" ? value : undefined;
  if (typeof record.message === "string") return record.message;
  for (const child of Object.values(record)) {
    const message = findMessage(child, depth + 1);
    if (message) return message;
  }
  return undefined;
}

function asRecord(value: unknown): RecordValue | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : null;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}
