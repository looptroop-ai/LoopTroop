import { resolve } from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_LIST_LIMIT } from "../../lib/constants";
import {
  isPromptNotSent,
  OpenCodePromptReceiptUnavailableError,
  type OpenCodePromptRequest,
  type OpenCodeTransportEventEnvelope,
} from "../transport";
import { V2OpenCodeHttpError, V2OpenCodeTransport } from "../v2Transport";
import { OpenCodeSDKAdapter } from "../adapter";
import { buildOpenCodeBlockedErrorDiagnostics } from "../blockedErrorDiagnostics";
import { isContinuableBlockedError } from "../sessionContinuation";

interface CapturedRequest {
  url: URL;
  method: string;
  body?: unknown;
  accept?: string;
  redirect?: RequestRedirect;
}

type FetchHandler = (
  request: CapturedRequest,
  init: RequestInit,
) => Response | Promise<Response>;
type ChildSessionFixture =
  | unknown[]
  | ((request: CapturedRequest) => unknown);

function createTransport(
  handler: FetchHandler,
  baseUrl = "http://127.0.0.1:4096",
  childSessions: Readonly<Record<string, ChildSessionFixture>> = {},
) {
  const requests: CapturedRequest[] = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url =
      input instanceof Request ? new URL(input.url) : new URL(String(input));
    const headers = new Headers(init.headers);
    const body =
      typeof init.body === "string"
        ? (JSON.parse(init.body) as unknown)
        : undefined;
    const request = {
      url,
      method: init.method ?? "GET",
      body,
      accept: headers.get("accept") ?? undefined,
      redirect: init.redirect,
    };
    requests.push(request);
    if (request.method === "GET" && url.pathname === "/api/session" && url.searchParams.has("parentID")) {
      const parentId = url.searchParams.get("parentID")!;
      const fixture = childSessions[parentId] ?? childSessions["*"] ?? [];
      if (typeof fixture === "function") return jsonResponse(fixture(request));
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? fixture.length) || 100;
      const data = fixture.slice(offset, offset + limit);
      const next = offset + data.length < fixture.length
        ? String(offset + data.length)
        : undefined;
      return jsonResponse({ data, cursor: next ? { next } : {} });
    }
    return handler(request, init);
  };
  return {
    transport: new V2OpenCodeTransport(baseUrl, { fetch: fetcher }),
    requests,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function emptyResponse(status = 204): Response {
  return new Response(null, { status });
}

function unreadableResponse(status: number, cause: unknown, headers?: HeadersInit): Response {
  return new Response(new ReadableStream({ start(controller) { controller.error(cause); } }), { status, headers });
}

function eventStream(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events)
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
        );
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function initialSessionLog(cursor: number): Response {
  return eventStream([
    ...Array.from({ length: cursor + 1 }, (_, seq) => ({
      type: "session.instructions.updated",
      data: { sessionID: "session-1", delta: {} },
      durable: { aggregateID: "session-1", seq },
    })),
    { type: "log.synced", aggregateID: "session-1", seq: cursor },
  ]);
}

function publicEventTransport(events: unknown[], watermark: number, childSessions: Readonly<Record<string, ChildSessionFixture>> = {}) {
  return createTransport((request) => {
    if (request.url.pathname === "/api/event")
      return eventStream([{ type: "server.connected" }, ...events]);
    if (request.url.pathname.endsWith("/log"))
      return eventStream([
        { type: "log.synced", aggregateID: "session-1", seq: watermark },
      ]);
    throw new Error(`Unexpected ${request.method} ${request.url}`);
  }, "http://127.0.0.1:4096", childSessions);
}

function publicEventsAround(raw: unknown): unknown[] {
  return [
    {
      type: "session.created",
      data: { sessionID: "session-1" },
      durable: { aggregateID: "session-1", seq: 1 },
    },
    raw,
    {
      type: "session.renamed",
      data: { sessionID: "session-1", title: "New title" },
      durable: { aggregateID: "session-1", seq: 3 },
    },
  ];
}

function hangingEventStream(
  signal?: AbortSignal | null,
  initialEvents: unknown[] = [],
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of initialEvents)
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
        );
      signal?.addEventListener("abort", () => controller.error(signal.reason), {
        once: true,
      });
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function recoveringSubscription(
  recoveries: number,
  failedOperation: "none" | "permission" | "log",
) {
  const caller = new AbortController();
  const signals: AbortSignal[] = [];
  const connectionCount = 1 + recoveries * (failedOperation === "none" ? 1 : 2);
  let initialLog = true;
  let retryingReplay = false;
  const { transport } = createTransport((request, init) => {
    if (request.url.pathname === "/api/event") {
      assert(init.signal);
      signals.push(init.signal);
      const connected = [{ type: "server.connected" }];
      return signals.length === connectionCount
        ? hangingEventStream(init.signal, connected)
        : eventStream(connected);
    }
    if (request.url.pathname.endsWith("/permission")) {
      if (failedOperation === "permission" && !retryingReplay) {
        retryingReplay = true;
        throw new Error("permissions temporarily unavailable");
      }
      return jsonResponse({ data: [] });
    }
    if (request.url.pathname.endsWith("/log")) {
      if (initialLog) {
        initialLog = false;
        return initialSessionLog(0);
      }
      if (failedOperation === "log" && !retryingReplay) {
        retryingReplay = true;
        throw new Error("replay temporarily unavailable");
      }
      retryingReplay = false;
      const cursor = Number(request.url.searchParams.get("after")) + 1;
      return eventStream([
        {
          type: "session.renamed",
          data: { sessionID: "session-1", title: `Title ${cursor}` },
          durable: { aggregateID: "session-1", seq: cursor },
        },
        { type: "log.synced", aggregateID: "session-1", seq: cursor },
      ]);
    }
    throw new Error(`Unexpected ${request.method} ${request.url}`);
  });
  const followEvents = vi.spyOn(
    transport as unknown as {
      followEvents(...args: unknown[]): AsyncGenerator<unknown>;
    },
    "followEvents",
  );
  const subscription = await transport.subscribeToEvents(
    "session-1",
    "/workspace",
    caller.signal,
  );
  const ownedConnections = followEvents.mock.calls[0]?.[6];
  assert(ownedConnections instanceof Set);
  const events = subscription.events;
  const createIterator = events[Symbol.asyncIterator];
  return {
    caller,
    signals,
    subscription,
    iterator: createIterator.call(events),
    ownedConnections: ownedConnections as Set<{
      iterator: AsyncIterator<unknown>;
    }>,
    followEvents,
  };
}

function promptRequest(
  overrides: Partial<OpenCodePromptRequest> = {},
): OpenCodePromptRequest {
  return {
    sessionId: "session/1",
    directory: "/workspace",
    parts: [
      { type: "system", content: "Be precise." },
      { type: "text", content: "Review the file." },
      {
        type: "file",
        content: "",
        url: "file:///workspace/input.ts",
        filename: "input.ts",
      },
    ],
    model: { providerID: "provider-1", modelID: "model-1" },
    agent: "build",
    variant: "high",
    noReply: true,
    ...overrides,
  };
}

describe("OpenCode v2 fetch transport", () => {
  it("deletes sessions through the v2 API and treats a confirmed missing session as deleted", async () => {
    let calls = 0;
    const { transport, requests } = createTransport((_request, init) => {
      calls += 1;
      assert(init.signal);
      if (calls === 1) return emptyResponse();
      if (calls === 2)
        return jsonResponse({ _tag: "SessionNotFoundError" }, 404);
      return jsonResponse({ message: "forbidden" }, 401);
    });

    await expect(transport.deleteSession("session/1", "/workspace")).resolves.toBeUndefined();
    await expect(transport.deleteSession("session/1", "/workspace")).resolves.toBeUndefined();
    await expect(transport.deleteSession("session/1", "/workspace")).rejects.toMatchObject({
      name: "V2OpenCodeHttpError",
      status: 401,
    });

    expect(requests.map(({ method, url, body }) => ({ method, path: url.pathname, body }))).toEqual([
      { method: "DELETE", path: "/api/session/session%2F1", body: undefined },
      { method: "DELETE", path: "/api/session/session%2F1", body: undefined },
      { method: "DELETE", path: "/api/session/session%2F1", body: undefined },
    ]);
  });

  it("reads a session and skips an update when no permission change was requested", async () => {
    const { transport, requests } = createTransport((request) => {
      if (request.url.pathname === "/api/session/session%2F1") {
        return jsonResponse({
          data: { id: "session/1", location: { directory: "/workspace" } },
        });
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    await expect(transport.getSession("session/1")).resolves.toMatchObject({
      id: "session/1",
      projectPath: "/workspace",
    });
    await transport.updateSession("session/1", "/workspace", {});

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url.pathname).toBe("/api/session/session%2F1");
  });

  it("returns validated pending inbox items with only the shell completion facts", async () => {
    const valid = createTransport(() =>
      jsonResponse({
        data: [
          {
            id: "msg_shell_1",
            sessionID: "session/1",
            type: "synthetic",
            delivery: "steer",
            payload: {
              text: '<shell id="sh_1" state="completed" command="npm test">passed</shell>',
              description: "npm test",
              metadata: {
                source: "shell",
                shellID: "sh_1",
                jobID: "sh_1",
                state: "completed",
                exit: 0,
                truncated: false,
              },
            },
            enqueuedSeq: 7,
          },
          {
            id: "msg_user_shell",
            sessionID: "session/1",
            type: "synthetic",
            delivery: "steer",
            payload: {
              text: "The following shell command was executed by the user: <shell id=\"sh_user\">done</shell>",
              metadata: { source: "shell", shellID: "sh_user", state: "completed" },
            },
          },
        ],
      }),
    );
    await expect(
      valid.transport.listPendingInboxes("session/1"),
    ).resolves.toEqual([
      {
        id: "msg_shell_1",
        sessionID: "session/1",
        item: {
          type: "synthetic",
          delivery: "steer",
          shellCompletion: { shellID: "sh_1", jobID: "sh_1", state: "completed" },
        },
      },
      {
        id: "msg_user_shell",
        sessionID: "session/1",
        item: { type: "synthetic", delivery: "steer" },
      },
    ]);
    expect(valid.requests[0]?.url.pathname).toBe(
      "/api/session/session%2F1/inbox",
    );

    const invalidList = createTransport(() => jsonResponse({ data: {} }));
    await expect(
      invalidList.transport.listPendingInboxes("session-1"),
    ).rejects.toThrow("invalid pending inbox list");

    const missingId = createTransport(() => jsonResponse({ data: [{}] }));
    await expect(
      missingId.transport.listPendingInboxes("session-1"),
    ).rejects.toThrow("pending inbox without an id");

    const missingSession = createTransport(() =>
      jsonResponse({ data: [{ id: "msg-1", type: "synthetic" }] }),
    );
    await expect(
      missingSession.transport.listPendingInboxes("session-1"),
    ).rejects.toThrow("pending inbox for a different session");

    const differentSession = createTransport(() =>
      jsonResponse({ data: [{ id: "msg-1", sessionID: "other-session", type: "synthetic" }] }),
    );
    await expect(
      differentSession.transport.listPendingInboxes("session-1"),
    ).rejects.toThrow("pending inbox for a different session");
  });

  it("uses the v2 routes and returns prompt acceptance with its inbox receipt", async () => {
    const { transport, requests } = createTransport((request) => {
      if (
        request.url.pathname.endsWith("/model") ||
        request.url.pathname.endsWith("/agent")
      )
        return emptyResponse();
      if (request.url.pathname.endsWith("/instructions/entries/looptroop"))
        return emptyResponse();
      if (request.url.pathname.endsWith("/prompt"))
        return jsonResponse({
          data: { id: "inbox-1", sessionID: "session/1" },
        });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const dispatched = await transport.dispatchPrompt(promptRequest());

    expect(dispatched).toEqual({
      kind: "accepted",
      receipt: { inboxID: "inbox-1" },
    });
    expect(
      requests.map((request) => `${request.method} ${request.url.pathname}`),
    ).toEqual([
      "POST /api/session/session%2F1/model",
      "POST /api/session/session%2F1/agent",
      "PUT /api/experimental/session/session%2F1/instructions/entries/looptroop",
      "POST /api/session/session%2F1/prompt",
    ]);
    expect(requests[0]?.body).toEqual({
      model: { id: "model-1", providerID: "provider-1", variant: "high" },
    });
    expect(requests[2]?.body).toEqual({ value: "Be precise." });
    expect(requests[3]?.body).toEqual({
      text: "Review the file.",
      files: [{ uri: "file:///workspace/input.ts", name: "input.ts" }],
      resume: false,
    });
  });

  it("classifies an aborted v2 prompt POST as receipt-unavailable", async () => {
    const controller = new AbortController();
    let markPromptStarted: (() => void) | undefined;
    const promptStarted = new Promise<void>((resolve) => {
      markPromptStarted = resolve;
    });
    const { transport } = createTransport((request, init) => {
      if (
        request.url.pathname.endsWith("/model") ||
        request.url.pathname.endsWith("/agent")
      )
        return emptyResponse();
      if (request.url.pathname.endsWith("/instructions/entries/looptroop"))
        return emptyResponse();
      if (request.url.pathname.endsWith("/prompt")) {
        markPromptStarted?.();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const dispatch = transport.dispatchPrompt(
      promptRequest(),
      controller.signal,
    );
    await promptStarted;
    controller.abort(new DOMException("caller cancelled", "AbortError"));

    const error = await dispatch.catch((value) => value);
    expect(error).toMatchObject({
      name: "OpenCodePromptReceiptUnavailableError",
      cause: { name: "AbortError", message: "caller cancelled" },
    });
    expect(error).toBeInstanceOf(OpenCodePromptReceiptUnavailableError);
  });

  it("names the unanswered request and its time limit when the prompt POST times out", async () => {
    vi.useFakeTimers();
    try {
      const { transport } = createTransport((request, init) => {
        if (!request.url.pathname.endsWith("/prompt")) return emptyResponse();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      });

      const dispatch = transport.dispatchPrompt(promptRequest()).catch((value) => value);
      await vi.advanceTimersByTimeAsync(180_000);
      const error = await dispatch;

      expect(error).toBeInstanceOf(OpenCodePromptReceiptUnavailableError);
      // OpenCode may already have the prompt, so it must never count as safe to repeat.
      expect(isPromptNotSent(error)).toBe(false);
      expect(error.cause).toMatchObject({
        name: "TimeoutError",
        message: "OpenCode did not answer POST /api/session/session%2F1/prompt within 180 s",
      });
      expect(error.message).toBe(
        "OpenCode did not confirm that it received the prompt (OpenCode did not answer POST /api/session/session%2F1/prompt within 180 s), so LoopTroop cannot tell whether the AI started working on it.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves explicit v2 prompt rejections instead of classifying them as receipt-unknown", async () => {
    const { transport } = createTransport((request) => {
      if (
        request.url.pathname.endsWith("/model") ||
        request.url.pathname.endsWith("/agent")
      )
        return emptyResponse();
      if (request.url.pathname.endsWith("/instructions/entries/looptroop"))
        return emptyResponse();
      if (request.url.pathname.endsWith("/prompt"))
        return jsonResponse({ error: { message: "payment required" } }, 402);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    await expect(
      transport.dispatchPrompt(promptRequest()),
    ).rejects.toMatchObject({
      name: "V2OpenCodeHttpError",
      status: 402,
    });
  });

  it.each(['body tag', 'Basic challenge'])('recognizes canonical server login evidence on a prompt failure: %s', async (evidence) => {
    const { transport } = createTransport((request) => {
      if (!request.url.pathname.endsWith('/prompt')) return emptyResponse();
      return new Response(JSON.stringify(evidence === 'body tag'
        ? { _tag: 'UnauthorizedError', message: 'Authentication required' }
        : { message: 'Authentication required' }), {
        status: 401,
        headers: { 'content-type': 'application/json', ...(evidence === 'Basic challenge' ? { 'www-authenticate': 'Basic realm="Secure Area"' } : {}) },
      });
    });

    await expect(transport.dispatchPrompt(promptRequest())).rejects.toMatchObject({ status: 401, openCodeErrorSource: 'opencode_server' });
  });

  it('marks server model-selection errors before the prompt is sent', async () => {
    const { transport } = createTransport(() => jsonResponse({ message: 'Server access forbidden' }, 403));

    await expect(transport.dispatchPrompt(promptRequest())).rejects.toMatchObject({ status: 403, openCodeErrorSource: 'opencode_server' });
  });

  it("classifies a prompt response without an inbox id as receipt-unavailable", async () => {
    const { transport } = createTransport((request) => {
      if (
        request.url.pathname.endsWith("/model") ||
        request.url.pathname.endsWith("/agent")
      )
        return emptyResponse();
      if (request.url.pathname.endsWith("/instructions/entries/looptroop"))
        return emptyResponse();
      if (request.url.pathname.endsWith("/prompt"))
        return jsonResponse({ data: { sessionID: "session/1" } });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    await expect(
      transport.dispatchPrompt(promptRequest()),
    ).rejects.toBeInstanceOf(OpenCodePromptReceiptUnavailableError);
  });

  it("removes prior instructions when the next prompt has none and rejects unsupported tool overrides", async () => {
    const { transport, requests } = createTransport((request) => {
      if (request.url.pathname.endsWith("/instructions/entries/looptroop"))
        return emptyResponse();
      if (request.url.pathname.endsWith("/prompt"))
        return jsonResponse({ data: { id: "inbox-2" } });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });
    await transport.dispatchPrompt(
      promptRequest({
        parts: [{ type: "text", content: "Next turn" }],
        model: undefined,
        agent: undefined,
        variant: undefined,
        noReply: false,
      }),
    );
    expect(requests[0]).toMatchObject({
      method: "DELETE",
      url: expect.objectContaining({
        pathname:
          "/api/experimental/session/session%2F1/instructions/entries/looptroop",
      }),
    });
    expect(requests[1]?.body).toEqual({ text: "Next turn", resume: true });

    const before = requests.length;
    await expect(
      transport.dispatchPrompt(promptRequest({ tools: { bash: false } })),
    ).rejects.toThrow("does not support per-prompt tool overrides");
    expect(requests).toHaveLength(before);
  });

  it("requires a model selection before applying a prompt variant", async () => {
    const { transport, requests } = createTransport(() => {
      throw new Error("A request should not be made without a model");
    });

    await expect(
      transport.dispatchPrompt(
        promptRequest({ model: undefined, variant: "high" }),
      ),
    ).rejects.toThrow("requires a model selection");
    expect(requests).toHaveLength(0);
  });

  it("replays events persisted while the live subscription was connecting", async () => {
    const eventRequested = deferred();
    const connect = deferred();
    const { transport, requests } = createTransport((request) => {
      if (request.url.pathname === "/api/event") {
        eventRequested.resolve();
        return connect.promise.then(() => eventStream([{ type: "server.connected" }]));
      }
      if (request.url.pathname.endsWith("/log")) {
        expect(request.url.searchParams.get("follow")).toBe("false");
        expect(request.url.searchParams.get("after")).toBe("4");
        return eventStream([
          {
            type: "session.inbox.delivered",
            data: { sessionID: "session-1", inboxID: "inbox-1" },
            durable: { aggregateID: "session-1", seq: 5 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 5 },
        ]);
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const opening = transport.subscribeToEvents(
      "session-1",
      "/workspace",
      undefined,
      undefined,
      4,
    );
    await eventRequested.promise;
    expect(requests.map((request) => request.url.pathname)).toEqual(["/api/event"]);
    connect.resolve();

    const subscription = await opening;
    expect(subscription).toMatchObject({ cursor: 5, coverageComplete: true });
    const events = subscription.events;
    const createIterator = events[Symbol.asyncIterator];
    const iterator = createIterator.call(events);
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: {
        cursor: 5,
        event: {
          type: "inbox_delivered",
          sessionId: "session-1",
          inboxID: "inbox-1",
        },
      },
    });
    await iterator.return?.();
    expect(requests.map((request) => request.url.pathname)).toEqual([
      "/api/event",
      "/api/session",
      "/api/experimental/session/session-1/log",
    ]);
    expect(requests[1]?.url.searchParams.get("parentID")).toBe("session-1");
    expect(requests[0]?.accept).toBe("text/event-stream");
  });

  it("does not replay historical terminal events to subscribers without a cursor", async () => {
    const terminal = (seq: number) => ({
      type: "session.execution.succeeded",
      data: { sessionID: "session-1" },
      durable: { aggregateID: "session-1", seq },
    });
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([
          { type: "server.connected" },
          terminal(5),
          terminal(6),
        ]);
      if (request.url.pathname.endsWith("/log"))
        return eventStream([
          terminal(5),
          { type: "log.synced", aggregateID: "session-1", seq: 5 },
        ]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: {
        cursor: 6,
        event: { type: "execution_terminal", outcome: "succeeded" },
      },
    });
    await iterator.return?.();
  });

  it("reports complete coverage for unchanged numeric cursors and contiguous history", async () => {
    let zeroCursorReads = 0;
    const { transport } = createTransport((request) => {
      if (!request.url.pathname.endsWith("/log"))
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      const after = request.url.searchParams.get("after");
      if (after === "0" && zeroCursorReads++ === 1) {
        return eventStream([
          {
            type: "session.inbox.enqueued",
            data: { sessionID: "session-1", inboxID: "inbox-1" },
            durable: { aggregateID: "session-1", seq: 1 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 1 },
        ]);
      }
      const cursor = after === null ? 0 : Number(after);
      return eventStream([
        { type: "log.synced", aggregateID: "session-1", seq: cursor },
      ]);
    });

    await expect(
      transport.readSessionLog("session-1", 0),
    ).resolves.toMatchObject({
      events: [],
      cursor: 0,
      coverageComplete: true,
    });
    await expect(
      transport.readSessionLog("session-1", 0),
    ).resolves.toMatchObject({
      events: [
        { cursor: 1, event: { type: "inbox_enqueued", inboxID: "inbox-1" } },
      ],
      cursor: 1,
      coverageComplete: true,
    });
    await expect(transport.readSessionLog("session-1", 4)).resolves.toEqual({
      events: [],
      cursor: 4,
      coverageComplete: true,
      hasRetainedHistory: true,
    });
  });

  it("does not treat a positive watermark as proof that an unpersisted history was replayed", async () => {
    const { transport } = createTransport((request) => {
      if (!request.url.pathname.endsWith("/log"))
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      return eventStream([
        { type: "log.synced", aggregateID: "session-1", seq: 73 },
      ]);
    });

    await expect(transport.readSessionLog("session-1")).resolves.toMatchObject({
      events: [],
      cursor: 73,
      coverageComplete: false,
    });
  });

  it.each([
    { after: 9, events: [] },
    {
      after: 4,
      events: [
        {
          type: "session.renamed",
          data: { sessionID: "session-1", title: "Future title" },
          durable: { aggregateID: "session-1", seq: 9 },
        },
      ],
    },
  ])(
    "rejects a log watermark behind a requested or observed cursor: %j",
    async ({ after, events }) => {
      const { transport } = createTransport(() =>
        eventStream([
          ...events,
          { type: "log.synced", aggregateID: "session-1", seq: 5 },
        ]),
      );

      await expect(
        transport.readSessionLog("session-1", after),
      ).rejects.toThrow("watermark precedes");
    },
  );

  it("certifies an unpersisted history from contiguous live events, including session-scoped forms", async () => {
    const form = {
      id: "form-1",
      sessionID: "session-1",
      title: "Choose a target",
      metadata: { kind: "question" },
      fields: [{ key: "q0", type: "string", title: "Target" }],
    };
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([
          { type: "server.connected" },
          { type: "server.connected" },
          {
            type: "session.instructions.updated",
            data: { sessionID: "session-1", delta: {} },
            durable: { aggregateID: "session-1", seq: 4 },
          },
          { type: "form.created", data: { form } },
          {
            type: "session.inbox.enqueued",
            data: { sessionID: "session-1", inboxID: "inbox-1" },
            durable: { aggregateID: "session-1", seq: 5 },
          },
          {
            type: "session.execution.started",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 6 },
          },
        ]);
      if (request.url.pathname.endsWith("/log")) {
        return eventStream([
          { type: "log.synced", aggregateID: "session-1", seq: 6 },
        ]);
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
      undefined,
      undefined,
      4,
    );

    expect(subscription).toMatchObject({ cursor: 6, coverageComplete: true });
    const initialEvents = subscription.initialEvents ?? [];
    expect(initialEvents.map((event) => event.event?.type)).toEqual([
      "question",
      "inbox_enqueued",
      "execution_started",
    ]);
    expect(initialEvents[0]?.event).toMatchObject({
      type: "question",
      action: "asked",
      requestId: "form-1",
    });
    await subscription.close!();
  });

  it.each([
    {
      reason: "a malformed durable event",
      raw: {
        type: "session.inbox.enqueued",
        data: { sessionID: "session-1" },
        durable: { aggregateID: "session-1", seq: 5 },
      },
    },
    {
      reason: "an unmapped event",
      raw: {
        type: "session.future.event",
        data: { sessionID: "session-1" },
        durable: { aggregateID: "session-1", seq: 5 },
      },
    },
  ])(
    "leaves an unpersisted history uncertified after $reason",
    async ({ raw }) => {
      const { transport } = createTransport((request) => {
        if (request.url.pathname === "/api/event")
          return eventStream([{ type: "server.connected" }, raw]);
        if (request.url.pathname.endsWith("/log")) {
          return eventStream([
            { type: "log.synced", aggregateID: "session-1", seq: 6 },
          ]);
        }
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      });

      const subscription = await transport.subscribeToEvents(
        "session-1",
        "/workspace",
        undefined,
        undefined,
        4,
      );

      expect(subscription.coverageComplete).toBe(false);
      expect(subscription.initialEvents).toEqual([{ coverageGap: true }]);
      await subscription.close!();
    },
  );

  it("accepts reserved prefix, internal, and watermark-tail omissions in retained replay", async () => {
    let reads = 0;
    const { transport } = createTransport((request) => {
      if (!request.url.pathname.endsWith("/log"))
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      reads++;
      if (reads === 1) {
        return eventStream([
          {
            type: "session.instructions.updated",
            data: { sessionID: "session-1", delta: {} },
            durable: { aggregateID: "session-1", seq: 1 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 1 },
        ]);
      }
      if (reads === 2) {
        expect(request.url.searchParams.get("after")).toBe("4");
        return eventStream([
          {
            type: "session.inbox.enqueued",
            data: { sessionID: "session-1", inboxID: "inbox-1" },
            durable: { aggregateID: "session-1", seq: 5 },
          },
          {
            type: "session.execution.succeeded",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 8 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 9 },
        ]);
      }
      expect(request.url.searchParams.get("after")).toBe("9");
      return eventStream([
        { type: "log.synced", aggregateID: "session-1", seq: 10 },
      ]);
    });

    const firstReplay = await transport.readSessionLog("session-1");
    expect(firstReplay).toMatchObject({
      events: [{ cursor: 1 }],
      cursor: 1,
      coverageComplete: true,
    });
    expect(firstReplay).not.toHaveProperty("hasRetainedHistory");
    await expect(transport.readSessionLog("session-1", 4)).resolves.toEqual({
      events: [
        {
          cursor: 5,
          event: {
            type: "inbox_enqueued",
            sessionId: "session-1",
            inboxID: "inbox-1",
          },
        },
        {
          cursor: 8,
          observedAfter: 5,
          event: {
            type: "execution_terminal",
            sessionId: "session-1",
            outcome: "succeeded",
          },
        },
        { cursor: 9 },
      ],
      cursor: 9,
      coverageComplete: true,
      hasRetainedHistory: true,
    });
    await expect(transport.readSessionLog("session-1", 9)).resolves.toEqual({
      events: [{ cursor: 10 }],
      cursor: 10,
      coverageComplete: true,
      hasRetainedHistory: true,
    });
  });

  it("bounds retained-history proof and fails closed after an old session is evicted", async () => {
    const { transport } = createTransport((request) => {
      if (!request.url.pathname.endsWith("/log"))
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      const after = request.url.searchParams.get("after");
      const sessionId = decodeURIComponent(request.url.pathname.split("/").at(-2)!);
      if (after !== null)
        return eventStream([
          { type: "log.synced", aggregateID: sessionId, seq: 1 },
        ]);
      return eventStream([
        {
          type: "session.instructions.updated",
          data: { sessionID: sessionId, delta: {} },
          durable: { aggregateID: sessionId, seq: 0 },
        },
        { type: "log.synced", aggregateID: sessionId, seq: 0 },
      ]);
    });

    for (let index = 0; index <= SESSION_LIST_LIMIT; index++) {
      await transport.readSessionLog(`session-${index}`);
    }

    await expect(transport.readSessionLog("session-0", 0)).resolves.toMatchObject({
      events: [],
      cursor: 1,
      coverageComplete: false,
    });
    await expect(
      transport.readSessionLog(`session-${SESSION_LIST_LIMIT}`, 0),
    ).resolves.toMatchObject({
      events: [{ cursor: 1 }],
      cursor: 1,
      coverageComplete: true,
      hasRetainedHistory: true,
    });
  });

  it("preserves known durable no-op cursors in logs and live events", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event") {
        return eventStream([
          { type: "server.connected" },
          {
            type: "session.instructions.updated",
            data: { sessionID: "session-1", delta: {} },
            durable: { aggregateID: "session-1", seq: 7 },
          },
          {
            type: "session.execution.succeeded",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 8 },
          },
        ]);
      }
      if (request.url.pathname.endsWith("/log")) {
        return eventStream([
          {
            type: "session.instructions.updated",
            data: { sessionID: "session-1", delta: {} },
            durable: { aggregateID: "session-1", seq: 5 },
          },
          {
            type: "session.inbox.enqueued",
            data: { sessionID: "session-1", inboxID: "inbox-1" },
            durable: { aggregateID: "session-1", seq: 6 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 6 },
        ]);
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    await expect(
      transport.readSessionLog("session-1", 4),
    ).resolves.toMatchObject({
      cursor: 6,
      coverageComplete: true,
      events: [{ cursor: 5 }, { cursor: 6, event: { type: "inbox_enqueued" } }],
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
      undefined,
      undefined,
      4,
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    const envelopes = [
      await iterator.next(),
      await iterator.next(),
      await iterator.next(),
      await iterator.next(),
    ];
    await iterator.return?.();

    expect(envelopes.map((next) => next.value)).toEqual([
      { cursor: 5 },
      {
        cursor: 6,
        event: {
          type: "inbox_enqueued",
          sessionId: "session-1",
          inboxID: "inbox-1",
        },
      },
      { cursor: 7 },
      {
        cursor: 8,
        event: {
          type: "execution_terminal",
          sessionId: "session-1",
          outcome: "succeeded",
        },
      },
    ]);
  });

  it("maps cancellation and delivery changes while covering pinned durable no-op events", async () => {
    const { transport } = createTransport((request) => {
      if (!request.url.pathname.endsWith("/log"))
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      return eventStream([
        {
          type: "session.inbox.cancelled",
          data: { sessionID: "session-1", inboxID: "inbox-1" },
          durable: { aggregateID: "session-1", seq: 5 },
        },
        {
          type: "session.inbox.delivery.changed",
          data: {
            sessionID: "session-1",
            inboxID: "inbox-2",
            delivery: "queue",
          },
          durable: { aggregateID: "session-1", seq: 6 },
        },
        {
          type: "session.moved",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 7 },
        },
        {
          type: "session.compaction.started",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 8 },
        },
        {
          type: "session.revert.committed",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 9 },
        },
        { type: "log.synced", aggregateID: "session-1", seq: 9 },
      ]);
    });

    await expect(
      transport.readSessionLog("session-1", 4),
    ).resolves.toMatchObject({
      cursor: 9,
      coverageComplete: true,
      events: [
        { cursor: 5, event: { type: "inbox_cancelled", inboxID: "inbox-1" } },
        {
          cursor: 6,
          event: {
            type: "inbox_delivery_changed",
            inboxID: "inbox-2",
            delivery: "queue",
          },
        },
        { cursor: 7 },
        { cursor: 8 },
        { cursor: 9 },
      ],
    });
  });

  it("does not certify a numeric cursor when the log omits its watermark", async () => {
    const { transport } = createTransport((request) => {
      if (!request.url.pathname.endsWith("/log"))
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      return eventStream([{ type: "log.synced", aggregateID: "session-1" }]);
    });

    await expect(transport.readSessionLog("session-1", 4)).resolves.toEqual({
      events: [],
      coverageComplete: false,
    });
  });

  it("parses event frames the same way wherever the network splits them", async () => {
    const wire = new TextEncoder().encode(
      '\r\n: note\r\n\r\ndata: {"type":"log.synced","text":"\u00e9",\rdata: "aggregateID":"session-1","seq":4}',
    );
    for (let size = 1; size <= wire.length; size += 1) {
      const { transport } = createTransport(() => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < wire.length; at += size) controller.enqueue(wire.slice(at, at + size));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } }));
      await expect(transport.readSessionLog("session-1", 4), `chunks of ${size}`)
        .resolves.toMatchObject({ coverageComplete: true });
    }
  });

  it("searches one large event once instead of again for every network chunk", async () => {
    const original = String.prototype.indexOf;
    let searched = 0;
    const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, ...args) {
      if (args[0] === "\n\n") searched += this.length;
      return original.apply(this, args);
    });
    try {
      const wire = new TextEncoder().encode(
        `data: ${JSON.stringify({ type: "log.synced", aggregateID: "session-1", seq: 4, text: "a".repeat(400_000) })}\n\n`,
      );
      const { transport } = createTransport(() => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < wire.length; at += 4_000) controller.enqueue(wire.slice(at, at + 4_000));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } }));
      await transport.readSessionLog("session-1", 4);
    } finally {
      spy.mockRestore();
    }
    expect(searched).toBeGreaterThan(0);
    expect(searched).toBeLessThan(1_000_000);
  });

  it("times out a refused event stream whose error body never finishes", async () => {
    vi.useFakeTimers();
    try {
      const { transport } = createTransport((_request, init) => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
        },
      }), { status: 503 }));
      const outcome = transport.subscribeToEvents("session-1", "/workspace").then(() => "opened", (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(Promise.race([outcome, Promise.resolve("still waiting")])).resolves.toContain("connection timed out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes an opened event stream when the consumer returns before its first next", async () => {
    const eventSignals: AbortSignal[] = [];
    const { transport } = createTransport((request, init) => {
      if (request.url.pathname === "/api/event") {
        if (init.signal) eventSignals.push(init.signal);
        return eventStream([{ type: "server.connected" }]);
      }
      if (request.url.pathname.endsWith("/log")) {
        return eventStream([
          { type: "log.synced", aggregateID: "session-1", seq: 0 },
        ]);
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    await iterator.return?.();

    expect(eventSignals).toHaveLength(1);
    expect(eventSignals[0]?.aborted).toBe(true);
  });

  it("replays a disconnected accepted turn across reserved gaps without duplicates or reposting the prompt", async () => {
    let initialLogRead = true;
    const eventSignals: AbortSignal[] = [];
    const { transport, requests } = createTransport((request, init) => {
      if (request.url.pathname === "/api/event") {
        if (init.signal) eventSignals.push(init.signal);
        return eventStream([{ type: "server.connected" }]);
      }
      if (request.url.pathname.endsWith("/log")) {
        if (initialLogRead) {
          initialLogRead = false;
          // Bootstrap establishes retained payload proof before the disconnect.
          return initialSessionLog(4);
        }
        expect(request.url.searchParams.get("after")).toBe("4");
        const enqueued = {
          type: "session.inbox.enqueued",
          data: { sessionID: "session-1", inboxID: "inbox-1", item: {} },
          durable: { aggregateID: "session-1", seq: 5 },
        };
        return eventStream([
          enqueued,
          enqueued,
          {
            type: "session.execution.started",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 6 },
          },
          {
            type: "session.inbox.delivered",
            data: { sessionID: "session-1", inboxID: "inbox-1" },
            durable: { aggregateID: "session-1", seq: 8 },
          },
          {
            type: "session.execution.succeeded",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 9 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 10 },
        ]);
      }
      if (request.url.pathname === "/api/session/session-1/permission")
        return jsonResponse({ data: [] });
      if (request.url.pathname.endsWith("/instructions/entries/looptroop"))
        return emptyResponse();
      if (request.url.pathname.endsWith("/prompt"))
        return jsonResponse({ data: { id: "inbox-1" } });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const dispatch = await transport.dispatchPrompt({
      sessionId: "session-1",
      directory: "/workspace",
      parts: [{ type: "text", content: "Run once" }],
    });
    expect(dispatch).toEqual({
      kind: "accepted",
      receipt: { inboxID: "inbox-1" },
    });
    const iterator = subscription.events[Symbol.asyncIterator]();
    const received: OpenCodeTransportEventEnvelope[] = [];
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      if (next.value.cursor === undefined || next.value.cursor <= 4) continue;
      received.push(next.value);
      if (next.value.cursor === 10) break;
    }
    await iterator.return?.();

    expect(received).toEqual([
      {
        cursor: 5,
        event: {
          type: "inbox_enqueued",
          sessionId: "session-1",
          inboxID: "inbox-1",
          item: {},
        },
      },
      {
        cursor: 6,
        event: { type: "execution_started", sessionId: "session-1" },
      },
      {
        cursor: 8,
        observedAfter: 6,
        event: {
          type: "inbox_delivered",
          sessionId: "session-1",
          inboxID: "inbox-1",
        },
      },
      {
        cursor: 9,
        event: {
          type: "execution_terminal",
          sessionId: "session-1",
          outcome: "succeeded",
        },
      },
      { cursor: 10 },
    ]);
    expect(
      requests.filter((request) => request.url.pathname.endsWith("/prompt")),
    ).toHaveLength(1);
    expect(
      requests.some(
        (request) =>
          request.url.pathname.endsWith("/log") &&
          request.url.searchParams.get("after") === "4",
      ),
    ).toBe(true);
    expect(eventSignals).toHaveLength(2);
    expect(eventSignals.every((eventSignal) => eventSignal.aborted)).toBe(true);
    const reconnectEventIndex = requests.findIndex(
      (request, index) => index > 0 && request.url.pathname === "/api/event",
    );
    const replayLogIndex = requests.findIndex(
      (request) =>
        request.url.pathname.endsWith("/log") &&
        request.url.searchParams.get("after") === "4",
    );
    expect(reconnectEventIndex).toBeLessThan(replayLogIndex);
  });

  it.each(["stream", "permissions", "log"])(
    "retries a transient %s failure during reconnection without reposting the prompt",
    async (failedOperation) => {
      let connections = 0;
      let logReads = 0;
      let faulted = false;
      const terminal = {
        type: "session.execution.succeeded",
        data: { sessionID: "session-1" },
        durable: { aggregateID: "session-1", seq: 1 },
      };
      const { transport, requests } = createTransport((request) => {
        if (request.url.pathname === "/api/event") {
          connections++;
          if (connections === 2 && failedOperation === "stream")
            throw new Error("connection temporarily refused");
          return eventStream([{ type: "server.connected" }]);
        }
        if (request.url.pathname.endsWith("/permission")) {
          if (failedOperation === "permissions" && !faulted) {
            faulted = true;
            throw new Error("permissions temporarily unavailable");
          }
          return jsonResponse({ data: [] });
        }
        if (request.url.pathname.endsWith("/log")) {
          if (logReads++ === 0) return initialSessionLog(0);
          if (failedOperation === "log" && !faulted) {
            faulted = true;
            throw new Error("log temporarily unavailable");
          }
          return eventStream([
            terminal,
            { type: "log.synced", aggregateID: "session-1", seq: 1 },
          ]);
        }
        if (request.url.pathname.endsWith("/instructions/entries/looptroop"))
          return emptyResponse();
        if (request.url.pathname.endsWith("/prompt"))
          return jsonResponse({ data: { id: "inbox-own" } });
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      });
      const subscription = await transport.subscribeToEvents(
        "session-1",
        "/workspace",
      );
      await transport.dispatchPrompt(
        promptRequest({
          sessionId: "session-1",
          model: undefined,
          agent: undefined,
          variant: undefined,
        }),
      );
      const iterator = subscription.events[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({
        value: { cursor: 1, event: { type: "execution_terminal" } },
      });
      await iterator.return?.();
      expect(connections).toBe(3);
      expect(
        requests.filter((request) => request.url.pathname.endsWith("/prompt")),
      ).toHaveLength(1);
    },
  );

  it("allows more than three reconnects when each connection makes valid live progress", async () => {
    let connections = 0;
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event") {
        connections++;
        return eventStream([
          { type: "server.connected" },
          {
            type: "session.renamed",
            data: { sessionID: "session-1", title: `Title ${connections}` },
            durable: { aggregateID: "session-1", seq: connections },
          },
        ]);
      }
      if (request.url.pathname.endsWith("/permission"))
        return jsonResponse({ data: [] });
      if (request.url.pathname.endsWith("/log"))
        return eventStream([
          {
            type: "log.synced",
            aggregateID: "session-1",
            seq: Number(request.url.searchParams.get("after") ?? 0),
          },
        ]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });
    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    for (let cursor = 1; cursor <= 5; cursor++) {
      expect((await iterator.next()).value).toEqual({ cursor });
    }
    await iterator.return?.();
    expect(connections).toBe(5);
  });

  it.each(["none", "permission", "log"] as const)(
    "bounds retained connection ownership across advancing replay (failed operation: %s)",
    async (failedOperation) => {
      const fixture = await recoveringSubscription(5, failedOperation);
      const reason = new Error("caller cancelled the recovered stream");
      try {
        for (let cursor = 1; cursor <= 5; cursor++) {
          expect((await fixture.iterator.next()).value).toEqual({ cursor });
          expect(fixture.ownedConnections.size).toBe(1);
          expect(
            fixture.signals.slice(0, -1).every((signal) => signal.aborted),
          ).toBe(true);
          expect(fixture.signals.at(-1)?.aborted).toBe(false);
        }
        expect(fixture.signals).toHaveLength(
          failedOperation === "none" ? 6 : 11,
        );
        const pending = fixture.iterator.next();
        const cancelled = expect(pending).rejects.toBe(reason);
        fixture.caller.abort(reason);
        await cancelled;
        expect(fixture.signals.at(-1)?.aborted).toBe(true);
        expect(fixture.ownedConnections.size).toBe(0);
      } finally {
        fixture.caller.abort(reason);
        await fixture.subscription.close?.();
        fixture.followEvents.mockRestore();
      }
    },
  );

  it("retains an in-flight connection until cancellation and concurrent close finish cleanup", async () => {
    const fixture = await recoveringSubscription(0, "none");
    const connection = [...fixture.ownedConnections][0];
    assert(connection);
    const originalReturn = connection.iterator.return;
    assert(originalReturn);
    const cleanupStarted = deferred();
    const finishCleanup = deferred();
    const returnSpy = vi
      .spyOn(connection.iterator, "return")
      .mockImplementation(async (value) => {
        cleanupStarted.resolve();
        await finishCleanup.promise;
        return originalReturn.call(connection.iterator, value);
      });
    const reason = new Error("caller cancelled during cleanup");
    const pending = fixture.iterator.next();
    const cancelled = expect(pending).rejects.toBe(reason);
    fixture.caller.abort(reason);
    try {
      await cleanupStarted.promise;
      expect(fixture.ownedConnections.has(connection)).toBe(true);
      let concurrentCloseFinished = false;
      const concurrentClose = fixture.subscription.close?.().then(() => {
        concurrentCloseFinished = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(concurrentCloseFinished).toBe(false);
      expect(fixture.ownedConnections.has(connection)).toBe(true);
      expect(returnSpy).toHaveBeenCalledTimes(1);
      finishCleanup.resolve();
      await Promise.all([cancelled, concurrentClose]);
      expect(fixture.ownedConnections.size).toBe(0);
      expect(fixture.signals[0]?.aborted).toBe(true);
    } finally {
      finishCleanup.resolve();
      await fixture.subscription.close?.();
      await cancelled;
      returnSpy.mockRestore();
      fixture.followEvents.mockRestore();
    }
  });

  it("keeps mapping state intact when an incomplete replay must be retried", async () => {
    let connections = 0;
    let logs = 0;
    const success = {
      type: "session.tool.success",
      data: {
        sessionID: "session-1",
        id: "tool-1",
        assistantMessageID: "assistant-1",
        content: [],
      },
      durable: { aggregateID: "session-1", seq: 2 },
    };
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event") {
        return eventStream([
          { type: "server.connected" },
          ...(connections++ === 0
            ? [
                {
                  type: "session.tool.input.started",
                  data: {
                    sessionID: "session-1",
                    id: "tool-1",
                    name: "shell",
                    assistantMessageID: "assistant-1",
                  },
                  durable: { aggregateID: "session-1", seq: 1 },
                },
              ]
            : []),
        ]);
      }
      if (request.url.pathname.endsWith("/permission"))
        return jsonResponse({ data: [] });
      if (request.url.pathname.endsWith("/log")) {
        logs++;
        if (logs === 1) return initialSessionLog(0);
        return eventStream([
          success,
          ...(logs > 2
            ? [{ type: "log.synced", aggregateID: "session-1", seq: 2 }]
            : []),
        ]);
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });
    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    await iterator.next();
    await expect(iterator.next()).resolves.toMatchObject({
      value: {
        cursor: 2,
        event: { type: "tool", tool: "shell", status: "completed" },
      },
    });
    await iterator.return?.();
    expect(connections).toBe(3);
  });

  it("stops after three failed reconnect attempts and closes all opened streams", async () => {
    let connections = 0;
    const signals: AbortSignal[] = [];
    const { transport } = createTransport((request, init) => {
      if (request.url.pathname === "/api/event") {
        connections++;
        if (init.signal) signals.push(init.signal);
        if (connections > 1) throw new Error("server unavailable");
        return eventStream([{ type: "server.connected" }]);
      }
      if (request.url.pathname.endsWith("/log")) return initialSessionLog(0);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });
    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow("could not reconnect");
    expect(connections).toBe(4);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("preserves the caller cancellation reason during reconnect backoff", async () => {
    const caller = new AbortController();
    const reason = new Error("workflow deadline reached");
    let connections = 0;
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event") {
        if (connections++ === 0)
          return eventStream([{ type: "server.connected" }]);
        setTimeout(() => caller.abort(reason), 20);
        throw new Error("server temporarily unavailable");
      }
      if (request.url.pathname.endsWith("/log")) return initialSessionLog(0);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });
    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
      caller.signal,
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toBe(reason);
    expect(connections).toBe(2);
  });

  it("fetches lost ephemeral permission asks before final replay and yields them after covered competitors", async () => {
    let initialLogRead = true;
    let startPermissionList!: () => void;
    const permissionListStarted = new Promise<void>((resolve) => {
      startPermissionList = resolve;
    });
    let finishPermissionList!: () => void;
    const permissionListGate = new Promise<void>((resolve) => {
      finishPermissionList = resolve;
    });
    let competitorEnqueuedDuringPermissionList = false;
    const { transport, requests } = createTransport(async (request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([{ type: "server.connected" }]);
      if (request.url.pathname === "/api/session/session-1/permission") {
        startPermissionList();
        await permissionListGate;
        return jsonResponse({
          data: [
            {
              id: "per-1",
              sessionID: "session-1",
              action: "read",
              resources: ["/workspace/file.ts"],
              message: "Read file.ts",
            },
          ],
        });
      }
      if (request.url.pathname.endsWith("/log")) {
        if (initialLogRead) {
          initialLogRead = false;
          return initialSessionLog(4);
        }
        expect(request.url.searchParams.get("after")).toBe("4");
        expect(competitorEnqueuedDuringPermissionList).toBe(true);
        return eventStream([
          {
            type: "session.inbox.enqueued",
            data: { sessionID: "session-1", inboxID: "inbox-external" },
            durable: { aggregateID: "session-1", seq: 5 },
          },
          {
            type: "session.execution.started",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 6 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 6 },
        ]);
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    const first = iterator.next();
    await permissionListStarted;
    competitorEnqueuedDuringPermissionList = true;
    finishPermissionList();
    const received = [
      await first,
      await iterator.next(),
      await iterator.next(),
    ];
    await iterator.return?.();

    expect(received.map((next) => next.value)).toEqual([
      {
        cursor: 5,
        event: {
          type: "inbox_enqueued",
          sessionId: "session-1",
          inboxID: "inbox-external",
        },
      },
      {
        cursor: 6,
        event: { type: "execution_started", sessionId: "session-1" },
      },
      {
        event: {
          type: "permission",
          sessionId: "session-1",
          action: "asked",
          permissionId: "per-1",
          permission: "read",
          patterns: ["/workspace/file.ts"],
          permissionDirectory: "/workspace",
          details: { message: "Read file.ts" },
        },
      },
    ]);
    const replayLogIndex = requests.findIndex(
      (request) =>
        request.url.pathname.endsWith("/log") &&
        request.url.searchParams.get("after") === "4",
    );
    const permissionListIndex = requests.findIndex(
      (request) => request.url.pathname === "/api/session/session-1/permission",
    );
    expect(permissionListIndex).toBeLessThan(replayLogIndex);
  });

  it("correlates a pending root shell ask with persisted tool input after reconnect", async () => {
    let eventConnections = 0;
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event") {
        eventConnections++;
        return eventStream([{ type: "server.connected" }]);
      }
      if (request.url.pathname.endsWith("/log")) {
        if (request.url.searchParams.get("after") === "2")
          return eventStream([{ type: "log.synced", aggregateID: "session-1", seq: 2 }]);
        return eventStream([
          {
            type: "session.tool.input.started",
            data: { sessionID: "session-1", assistantMessageID: "message-1", id: "call-1", name: "bash" },
            durable: { aggregateID: "session-1", seq: 1 },
          },
          {
            type: "session.tool.input.ended",
            data: {
              sessionID: "session-1",
              assistantMessageID: "message-1",
              id: "call-1",
              text: JSON.stringify({ command: "git status", workdir: "/outside" }),
            },
            durable: { aggregateID: "session-1", seq: 2 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 2 },
        ]);
      }
      if (request.url.pathname === "/api/session/session-1/permission")
        return jsonResponse({ data: [{
          id: "pending-shell",
          sessionID: "session-1",
          action: "shell",
          resources: ["git status"],
          source: { type: "tool", messageID: "message-1", id: "call-1" },
        }] });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents("session-1", "/workspace");
    const iterator = subscription.events[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          event: {
            type: "permission",
            permission: "bash",
            permissionDirectory: resolve("/outside"),
          },
        },
      });
      expect(eventConnections).toBe(2);
    } finally {
      await iterator.return?.();
    }
  });

  it("keeps reconnect history gaps without retained-history proof sticky on later live events", async () => {
    let eventConnections = 0;
    const { transport, requests } = createTransport((request) => {
      if (request.url.pathname === "/api/event") {
        eventConnections += 1;
        return eventConnections < 3
          ? eventStream([{ type: "server.connected" }])
          : eventStream([
              { type: "server.connected" },
              {
                type: "session.execution.succeeded",
                data: { sessionID: "session-1" },
                durable: { aggregateID: "session-1", seq: 7 },
              },
            ]);
      }
      if (request.url.pathname.endsWith("/log")) {
        const after = request.url.searchParams.get("after");
        if (after === "4")
          return eventStream([
            { type: "log.synced", aggregateID: "session-1", seq: 6 },
          ]);
        return eventStream([
          {
            type: "log.synced",
            aggregateID: "session-1",
            seq: after === "6" ? 6 : 4,
          },
        ]);
      }
      if (request.url.pathname === "/api/session/session-1/permission") {
        return jsonResponse({
          data: [
            {
              id: "per-1",
              sessionID: "session-1",
              action: "read",
              resources: ["/workspace/file.ts"],
            },
          ],
        });
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    const next = await iterator.next();

    expect(next).toMatchObject({
      done: false,
      value: {
        cursor: 7,
        coverageGap: true,
        event: { type: "execution_terminal", outcome: "succeeded" },
      },
    });
    await iterator.return?.();
    expect(
      requests.some(
        (request) =>
          request.url.pathname === "/api/session/session-1/permission",
      ),
    ).toBe(true);
  });

  it("marks session history incomplete when a durable event cannot be mapped", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname.endsWith("/log")) {
        return eventStream([
          {
            type: "session.inbox.enqueued",
            data: { sessionID: "session-1", inboxID: "inbox-1" },
            durable: { aggregateID: "session-1", seq: 5 },
          },
          {
            type: "session.instructions.updated",
            data: { sessionID: "session-1", delta: {} },
            durable: { aggregateID: "session-1", seq: 6 },
          },
          {
            type: "session.future.event",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 7 },
          },
          {
            type: "session.execution.succeeded",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 8 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 8 },
        ]);
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    await expect(
      transport.readSessionLog("session-1", 4),
    ).resolves.toMatchObject({
      cursor: 8,
      coverageComplete: false,
      events: [
        { cursor: 5, event: { type: "inbox_enqueued" } },
        { cursor: 6 },
        { cursor: 8, event: { type: "execution_terminal" } },
      ],
    });
  });

  it("keeps live coverage gaps sticky when a new durable event type arrives", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([
          { type: "server.connected" },
          {
            type: "session.future.event",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 1 },
          },
          {
            type: "session.execution.succeeded",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 2 },
          },
        ]);
      if (request.url.pathname.endsWith("/log"))
        return eventStream([
          { type: "log.synced", aggregateID: "session-1", seq: 0 },
        ]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: {
        cursor: 2,
        coverageGap: true,
        event: { type: "execution_terminal", outcome: "succeeded" },
      },
    });
    await iterator.return?.();
  });

  it("certifies public live coverage beyond a hidden watermark and keeps subsequent cursors ordered", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([
          { type: "server.connected" },
          {
            type: "session.created",
            data: { sessionID: "other" },
            durable: { aggregateID: "other", seq: 100 },
          },
          {
            type: "session.created",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 5 },
          },
          {
            type: "session.renamed",
            data: { sessionID: "session-1", title: "New title" },
            durable: { aggregateID: "session-1", seq: 7 },
          },
          {
            type: "session.execution.started",
            data: { sessionID: "other" },
            durable: { aggregateID: "other", seq: 8 },
          },
          {
            type: "session.execution.started",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 8 },
          },
        ]);
      if (request.url.pathname.endsWith("/log"))
        return eventStream([
          { type: "log.synced", aggregateID: "session-1", seq: 6 },
        ]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
      undefined,
      undefined,
      4,
    );
    expect(subscription).toMatchObject({
      cursor: 7,
      coverageComplete: true,
      initialEvents: [{ cursor: 5 }, { cursor: 7, observedAfter: 5 }],
    });
    const iterator = subscription.events[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { cursor: 5 },
    });
    await expect(iterator.next()).resolves.toMatchObject({
      value: { cursor: 7, observedAfter: 5 },
    });
    const next = await iterator.next();
    expect(next.value).toEqual({
      cursor: 8,
      event: { type: "execution_started", sessionId: "session-1" },
    });
    await iterator.return?.();
  });

  it("refuses to certify a first live jump across events that could predate the connection", async () => {
    const { transport } = publicEventTransport(
      [
        {
          type: "session.execution.succeeded",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 7 },
        },
      ],
      7,
    );

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
      undefined,
      undefined,
      4,
    );

    expect(subscription.coverageComplete).toBe(false);
    expect(subscription.initialEvents).not.toContainEqual(
      expect.objectContaining({ observedAfter: 4 }),
    );
    await subscription.close?.();
  });

  it.each([
    {
      reason: "missing durable metadata",
      raw: {
        type: "session.inbox.enqueued",
        data: { sessionID: "other", inboxID: "other-inbox" },
      },
    },
    {
      reason: "an invalid sequence",
      raw: {
        type: "session.renamed",
        data: { sessionID: "other", title: "Other title" },
        durable: { aggregateID: "other", seq: 2.5 },
      },
    },
    {
      reason: "a scoped form",
      raw: {
        type: "session.inbox.enqueued",
        data: { form: { sessionID: "other" } },
        durable: null,
      },
    },
    {
      reason: "only an aggregate route",
      raw: { type: "session.future.event", durable: { aggregateID: "other" } },
    },
  ])(
    "ignores other-session events with $reason in initial and ongoing coverage",
    async ({ raw }) => {
      const events = [
        raw,
        {
          type: "session.created",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 1 },
        },
        raw,
        {
          type: "session.renamed",
          data: { sessionID: "session-1", title: "Own title" },
          durable: { aggregateID: "session-1", seq: 3 },
        },
      ];
      const initial = publicEventTransport(events, 3);
      const certified = await initial.transport.subscribeToEvents(
        "session-1",
        "/workspace",
        undefined,
        undefined,
        0,
      );
      expect(certified).toMatchObject({
        coverageComplete: true,
        initialEvents: [{ cursor: 1 }, { cursor: 3, observedAfter: 1 }],
      });
      await certified.close?.();

      const following = publicEventTransport(events, 0);
      const subscription = await following.transport.subscribeToEvents(
        "session-1",
        "/workspace",
      );
      const iterator = subscription.events[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({
        value: { cursor: 1 },
      });
      expect((await iterator.next()).value).toEqual({
        cursor: 3,
        observedAfter: 1,
      });
      await iterator.return?.();
    },
  );

  it("flags a late public event inside a gap certified during initial live coverage", async () => {
    const { transport } = publicEventTransport(
      [
        {
          type: "session.created",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 5 },
        },
        {
          type: "session.renamed",
          data: { sessionID: "session-1", title: "Own title" },
          durable: { aggregateID: "session-1", seq: 7 },
        },
        {
          type: "session.inbox.enqueued",
          data: { sessionID: "session-1", inboxID: "late-inbox" },
          durable: { aggregateID: "session-1", seq: 6 },
        },
        {
          type: "session.execution.succeeded",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 8 },
        },
      ],
      6,
    );
    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
      undefined,
      undefined,
      4,
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    await expect(iterator.next()).resolves.toMatchObject({
      value: {
        cursor: 6,
        coverageGap: true,
        event: { type: "inbox_enqueued", inboxID: "late-inbox" },
      },
    });
    await expect(iterator.next()).resolves.toMatchObject({
      value: { cursor: 8, coverageGap: true },
    });
    await iterator.return?.();
  });

  it("does not turn an earlier private gap into replayed history after reconnecting", async () => {
    let connections = 0;
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([
          { type: "server.connected" },
          ...(connections++ === 0
            ? [
                {
                  type: "session.created",
                  data: { sessionID: "session-1" },
                  durable: { aggregateID: "session-1", seq: 5 },
                },
                {
                  type: "session.renamed",
                  data: { sessionID: "session-1", title: "Own title" },
                  durable: { aggregateID: "session-1", seq: 7 },
                },
              ]
            : [
                {
                  type: "session.inbox.enqueued",
                  data: { sessionID: "session-1", inboxID: "late-inbox" },
                  durable: { aggregateID: "session-1", seq: 6 },
                },
                {
                  type: "session.execution.succeeded",
                  data: { sessionID: "session-1" },
                  durable: { aggregateID: "session-1", seq: 8 },
                },
              ]),
        ]);
      if (request.url.pathname.endsWith("/permission"))
        return jsonResponse({ data: [] });
      if (request.url.pathname.endsWith("/log"))
        return eventStream([
          {
            type: "log.synced",
            aggregateID: "session-1",
            seq: request.url.searchParams.get("after") === "4" ? 6 : 7,
          },
        ]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });
    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
      undefined,
      undefined,
      4,
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { cursor: 6, coverageGap: true },
    });
    await expect(iterator.next()).resolves.toMatchObject({
      value: { cursor: 8, coverageGap: true },
    });
    await iterator.return?.();
  });

  it.each([
    { reason: "a previously observed duplicate", sequence: 5, complete: true },
    { reason: "an unseen backwards sequence", sequence: 6, complete: false },
  ])(
    "handles $reason while certifying initial live coverage",
    async ({ sequence, complete }) => {
      const { transport } = publicEventTransport(
        [
          {
            type: "session.created",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 5 },
          },
          {
            type: "session.renamed",
            data: { sessionID: "session-1", title: "Own title" },
            durable: { aggregateID: "session-1", seq: 7 },
          },
          {
            type: "session.renamed",
            data: { sessionID: "session-1", title: "Repeated title" },
            durable: { aggregateID: "session-1", seq: sequence },
          },
          {
            type: "session.renamed",
            data: { sessionID: "session-1", title: "Latest title" },
            durable: { aggregateID: "session-1", seq: 9 },
          },
        ],
        8,
      );
      const subscription = await transport.subscribeToEvents(
        "session-1",
        "/workspace",
        undefined,
        undefined,
        4,
      );
      expect(subscription.coverageComplete).toBe(complete);
      if (complete)
        expect(subscription.initialEvents).toEqual([
          { cursor: 5 },
          { cursor: 7, observedAfter: 5 },
          { cursor: 9, observedAfter: 7 },
        ]);
      await subscription.close?.();
    },
  );

  it("rejects an unseen backwards sequence on a public stream", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([
          { type: "server.connected" },
          {
            type: "session.renamed",
            data: { sessionID: "session-1", title: "New title" },
            durable: { aggregateID: "session-1", seq: 3 },
          },
          {
            type: "session.inbox.enqueued",
            data: { sessionID: "session-1", inboxID: "late-inbox" },
            durable: { aggregateID: "session-1", seq: 2 },
          },
        ]);
      if (request.url.pathname.endsWith("/log"))
        return eventStream([
          { type: "log.synced", aggregateID: "session-1", seq: 0 },
        ]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { cursor: 3, observedAfter: 0 },
    });
    await expect(iterator.next()).resolves.toMatchObject({
      value: { cursor: 2, coverageGap: true },
    });
    await iterator.return?.();
  });

  it.each([
    {
      reason: "a fractional sequence",
      raw: {
        type: "session.renamed",
        data: { sessionID: "session-1", title: "New title" },
        durable: { aggregateID: "session-1", seq: 2.5 },
      },
    },
    {
      reason: "a negative sequence",
      raw: {
        type: "session.renamed",
        data: { sessionID: "session-1", title: "New title" },
        durable: { aggregateID: "session-1", seq: -2 },
      },
    },
    {
      reason: "an unsafe integer sequence",
      raw: {
        type: "session.renamed",
        data: { sessionID: "session-1", title: "New title" },
        durable: { aggregateID: "session-1", seq: Number.MAX_SAFE_INTEGER + 1 },
      },
    },
    {
      reason: "missing durable routing",
      raw: { type: "session.inbox.enqueued" },
    },
    {
      reason: "an unknown event without an aggregate",
      raw: { type: "session.future.event", durable: { seq: 2 } },
    },
    {
      reason: "a null durable envelope",
      raw: { type: "session.future.event", durable: null },
    },
    {
      reason: "conflicting session routing",
      raw: {
        type: "session.inbox.enqueued",
        data: { sessionID: "other", inboxID: "inbox-1" },
        durable: { aggregateID: "session-1", seq: 2 },
      },
    },
    {
      reason: "a hidden conflicting form route",
      raw: {
        type: "session.inbox.enqueued",
        data: {
          sessionID: "other",
          form: { sessionID: "session-1" },
          inboxID: "inbox-1",
        },
        durable: { aggregateID: "other", seq: 2 },
      },
    },
    {
      reason: "an empty route hiding the current form",
      raw: {
        type: "session.inbox.enqueued",
        data: {
          sessionID: "",
          form: { sessionID: "session-1" },
          inboxID: "inbox-1",
        },
        durable: { aggregateID: "other", seq: 2 },
      },
    },
    {
      reason: "conflicting ephemeral form routing",
      raw: {
        type: "form.created",
        data: { sessionID: "other", form: { sessionID: "session-1" } },
      },
    },
  ])("does not certify public coverage across $reason", async ({ raw }) => {
    const publicEvents = publicEventsAround(raw);
    const initial = publicEventTransport(publicEvents, 3);
    const uncertified = await initial.transport.subscribeToEvents(
      "session-1",
      "/workspace",
      undefined,
      undefined,
      0,
    );
    expect(uncertified.coverageComplete).toBe(false);
    await uncertified.close?.();

    const following = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([{ type: "server.connected" }, ...publicEvents]);
      return eventStream([
        { type: "log.synced", aggregateID: "session-1", seq: 0 },
      ]);
    });

    const subscription = await following.transport.subscribeToEvents(
      "session-1",
      "/workspace",
    );
    const iterator = subscription.events[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { cursor: 1 },
    });
    const next = await iterator.next();
    expect(next.value).toMatchObject({ cursor: 3, coverageGap: true });
    expect(next.value).not.toHaveProperty("observedAfter");
    await iterator.return?.();
  });

  it.each([null, {}, { type: 23 }])(
    "requires complete replay after an invalid public event frame: %j",
    async (invalid) => {
      const publicEvents = publicEventsAround(invalid);
      const initial = publicEventTransport(publicEvents, 3);
      const uncertified = await initial.transport.subscribeToEvents(
        "session-1",
        "/workspace",
        undefined,
        undefined,
        0,
      );
      expect(uncertified.coverageComplete).toBe(false);
      await uncertified.close?.();

      const following = createTransport((request) => {
        if (request.url.pathname === "/api/event")
          return eventStream([{ type: "server.connected" }, ...publicEvents]);
        if (request.url.pathname.endsWith("/permission"))
          return jsonResponse({ data: [] });
        if (request.url.searchParams.get("after") === "1")
          return eventStream([
            publicEvents[2],
            { type: "log.synced", aggregateID: "session-1", seq: 3 },
          ]);
        return eventStream([
          { type: "log.synced", aggregateID: "session-1", seq: 0 },
        ]);
      });
      const subscription = await following.transport.subscribeToEvents(
        "session-1",
        "/workspace",
      );
      const iterator = subscription.events[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({
        value: { cursor: 1 },
      });
      await expect(iterator.next()).resolves.toMatchObject({
        value: { cursor: 3, coverageGap: true },
      });
      await iterator.return?.();
    },
  );

  it.each([
    {
      name: "a non-event response",
      response: () =>
        new Response("not an event stream", {
          headers: { "content-type": "text/plain" },
        }),
      error: "returned text/plain for an event stream",
    },
    {
      name: "an event stream without a body",
      response: () =>
        new Response(null, {
          headers: { "content-type": "text/event-stream" },
        }),
      error: "without a response body",
    },
    {
      name: "an event before server.connected",
      response: () => eventStream([{ type: "session.execution.started" }]),
      error: "did not start with server.connected",
    },
    {
      name: "malformed event JSON",
      response: () =>
        new Response("data: {bad json}\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
      error: "malformed JSON",
    },
  ])("rejects $name from an event endpoint", async ({ response, error }) => {
    const { transport } = createTransport(() => response());

    await expect(
      transport.subscribeToEvents("session-1", "/workspace"),
    ).rejects.toThrow(error);
  });

  it.each([
    ...[-1, 1.5].map((seq) => ({
      event: {
        type: "session.inbox.enqueued",
        data: { sessionID: "session-1", inboxID: "inbox-1" },
        durable: { aggregateID: "session-1", seq },
      },
      watermark: { type: "log.synced", aggregateID: "session-1", seq: 0 },
      error: "without its session cursor",
    })),
    {
      event: {
        type: "session.inbox.enqueued",
        data: { sessionID: "session-1", inboxID: "inbox-1" },
        durable: { aggregateID: "another-session", seq: 1 },
      },
      watermark: { type: "log.synced", aggregateID: "session-1", seq: 0 },
      error: "without its session cursor",
    },
    {
      event: {
        type: "session.inbox.enqueued",
        data: { sessionID: "session-1", inboxID: "inbox-1" },
        durable: { aggregateID: "session-1", seq: 1 },
      },
      watermark: { type: "log.synced", aggregateID: "another-session", seq: 1 },
      error: "watermark belongs to another session",
    },
  ])(
    "rejects session log events with mismatched cursors or watermarks",
    async ({ event, watermark, error }) => {
      const { transport } = createTransport(() =>
        eventStream([event, watermark]),
      );

      await expect(transport.readSessionLog("session-1")).rejects.toThrow(
        error,
      );
    },
  );

  it("marks every initial backlog event when the initial log scan is incomplete", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([{ type: "server.connected" }]);
      if (request.url.pathname.endsWith("/log")) {
        return eventStream([
          {
            type: "session.inbox.enqueued",
            data: { sessionID: "session-1", inboxID: "inbox-1" },
            durable: { aggregateID: "session-1", seq: 5 },
          },
          {
            type: "session.future.event",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 7 },
          },
          {
            type: "session.execution.succeeded",
            data: { sessionID: "session-1" },
            durable: { aggregateID: "session-1", seq: 8 },
          },
          { type: "log.synced", aggregateID: "session-1", seq: 8 },
        ]);
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const subscription = await transport.subscribeToEvents(
      "session-1",
      "/workspace",
      undefined,
      undefined,
      4,
    );
    expect(subscription.coverageComplete).toBe(false);
    const iterator = subscription.events[Symbol.asyncIterator]();
    const events = [await iterator.next(), await iterator.next()];
    await iterator.return?.();

    expect(events.map((next) => next.value)).toEqual([
      {
        cursor: 5,
        coverageGap: true,
        event: {
          type: "inbox_enqueued",
          sessionId: "session-1",
          inboxID: "inbox-1",
        },
      },
      {
        cursor: 8,
        coverageGap: true,
        event: {
          type: "execution_terminal",
          sessionId: "session-1",
          outcome: "succeeded",
        },
      },
    ]);
  });

  it.each([
    {
      cause: "an out-of-order durable sequence",
      logEvents: [
        {
          type: "session.inbox.enqueued",
          data: { sessionID: "session-1", inboxID: "inbox-own" },
          durable: { aggregateID: "session-1", seq: 5 },
        },
        {
          type: "session.inbox.delivered",
          data: { sessionID: "session-1", inboxID: "inbox-own" },
          durable: { aggregateID: "session-1", seq: 8 },
        },
        {
          type: "session.execution.succeeded",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 7 },
        },
      ],
    },
    {
      cause: "an unknown durable event",
      logEvents: [
        {
          type: "session.inbox.enqueued",
          data: { sessionID: "session-1", inboxID: "inbox-own" },
          durable: { aggregateID: "session-1", seq: 5 },
        },
        {
          type: "session.future.event",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 6 },
        },
        {
          type: "session.inbox.delivered",
          data: { sessionID: "session-1", inboxID: "inbox-own" },
          durable: { aggregateID: "session-1", seq: 7 },
        },
        {
          type: "session.execution.succeeded",
          data: { sessionID: "session-1" },
          durable: { aggregateID: "session-1", seq: 8 },
        },
      ],
    },
  ])(
    "never certifies delivery and success after $cause in an after-cursor scan",
    async ({ logEvents }) => {
      const { transport } = createTransport((request) => {
        if (request.url.pathname === "/api/event")
          return eventStream([{ type: "server.connected" }]);
        if (request.url.pathname.endsWith("/log")) {
          return eventStream([
            ...logEvents,
            { type: "log.synced", aggregateID: "session-1", seq: 8 },
          ]);
        }
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      });

      const subscription = await transport.subscribeToEvents(
        "session-1",
        "/workspace",
        undefined,
        undefined,
        4,
      );
      expect(subscription.coverageComplete).toBe(false);
      const iterator = subscription.events[Symbol.asyncIterator]();
      const events = [
        await iterator.next(),
        await iterator.next(),
        await iterator.next(),
      ];
      await iterator.return?.();

      expect(events.map((next) => next.value?.coverageGap)).toEqual([
        true,
        true,
        true,
      ]);
      expect(events.map((next) => next.value?.event?.type)).toEqual([
        "inbox_enqueued",
        "inbox_delivered",
        "execution_terminal",
      ]);
    },
  );

  it("lists every session id only when the server ends the paging itself", async () => {
    const pages = (handler: (cursor: string | null) => unknown) => createTransport((request) => {
      if (request.url.pathname === "/api/session" && request.method === "GET") {
        return jsonResponse(handler(request.url.searchParams.get("cursor")));
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    }).transport;

    const complete = pages((cursor) => cursor
      ? { data: [{ id: "session-2" }], cursor: {} }
      : { data: [{ id: "session-1" }], cursor: { next: "page-2" } });
    await expect(complete.listAllSessionIds()).resolves.toEqual(new Set(["session-1", "session-2"]));

    // A cursor the server already gave, or a page that is not a list, could hide
    // sessions; so could stopping at the cap.
    const looping = pages(() => ({ data: [{ id: "session-1" }], cursor: { next: "page-2" } }));
    await expect(looping.listAllSessionIds()).resolves.toBeNull();
    const malformed = pages(() => ({ data: { id: "session-1" }, cursor: {} }));
    await expect(malformed.listAllSessionIds()).resolves.toBeNull();
    let served = 0;
    const endless = pages(() => ({
      data: Array.from({ length: 100 }, () => ({ id: `session-${served++}` })),
      cursor: { next: `page-${served}` },
    }));
    await expect(endless.listAllSessionIds()).resolves.toBeNull();

    // A server that rotates cursors but serves nothing new would otherwise be
    // followed forever while startup waits.
    let rotated = 0;
    const stuck = pages(() => ({ data: [{ id: "session-1" }], cursor: { next: `page-${rotated++}` } }));
    await expect(stuck.listAllSessionIds()).resolves.toBeNull();
    expect(rotated).toBe(2);
    const emptyPages = pages(() => ({ data: [], cursor: { next: `page-${rotated++}` } }));
    await expect(emptyPages.listAllSessionIds()).resolves.toBeNull();
    // A cursor that is not a string, or no cursor object at all, cannot end paging.
    const numericCursor = pages(() => ({ data: [{ id: "session-1" }], cursor: { next: 2 } }));
    await expect(numericCursor.listAllSessionIds()).resolves.toBeNull();
    const noCursor = pages(() => ({ data: [{ id: "session-1" }] }));
    await expect(noCursor.listAllSessionIds()).resolves.toBeNull();
  });

  it("maps session, message pages, and health responses from v2 envelopes", async () => {
    const { transport, requests } = createTransport((request) => {
      if (
        request.url.pathname === "/api/session" &&
        request.method === "POST"
      ) {
        return jsonResponse({
          data: {
            id: "session-1",
            slug: "work",
            title: "Review",
            location: { directory: "/workspace" },
            time: { created: 1_700_000_000_000, updated: 1_700_000_001_000 },
          },
        });
      }
      if (request.url.pathname === "/api/session" && request.method === "GET") {
        const id = request.url.searchParams.has("cursor")
          ? "session-2"
          : "session-1";
        return jsonResponse({
          data: [{ id, location: { directory: "/workspace" } }],
          cursor: id === "session-1" ? { next: "sessions-2" } : {},
        });
      }
      if (request.url.pathname === "/api/session/session-1/message") {
        if (request.url.searchParams.has("cursor")) {
          return jsonResponse({
            data: [{ id: "user-1", type: "user", text: "Review" }],
            cursor: {},
          });
        }
        return jsonResponse({
          data: [
            {
              id: "assistant-1",
              type: "assistant",
              sessionID: "session-1",
              content: [{ type: "text", text: "Done." }],
              finish: "stop",
            },
          ],
          cursor: { next: "page-2" },
        });
      }
      if (request.url.pathname === "/api/info")
        return jsonResponse({
          version: "2.0.15",
          pid: 1,
          urls: [],
          paths: { tmp: "/tmp" },
        });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    const session = await transport.createSession("/workspace");
    const sessions = await transport.listSessions();
    const messages = await transport.getSessionMessages("session-1");
    const health = await transport.checkHealth();

    expect(session).toMatchObject({
      id: "session-1",
      projectPath: "/workspace",
      directory: "/workspace",
      title: "Review",
    });
    expect(sessions.map((value) => value.id)).toEqual([
      "session-1",
      "session-2",
    ]);
    expect(messages.map((message) => [message.id, message.role])).toEqual([
      ["user-1", "user"],
      ["assistant-1", "assistant"],
    ]);
    expect(messages[1]?.parts).toContainEqual(
      expect.objectContaining({ type: "step-finish", reason: "stop" }),
    );
    expect(health).toEqual({
      available: true,
      protocol: "v2",
      version: "2.0.15",
    });
    expect(requests[0]?.body).toEqual({
      location: { directory: "/workspace" },
      title: "LoopTroop",
    });
    expect(requests[1]?.url.searchParams.get("order")).toBe("desc");
    expect(requests[2]?.url.searchParams.get("cursor")).toBe("sessions-2");
    expect(requests[2]?.url.searchParams.has("order")).toBe(false);
    expect(requests[3]?.url.searchParams.get("order")).toBe("desc");
    expect(requests[4]?.url.searchParams.get("cursor")).toBe("page-2");
    expect(requests[4]?.url.searchParams.has("order")).toBe(false);
  });

  it("uses manual redirects and classifies forbidden health responses as authentication failures", async () => {
    const redirected = createTransport(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://other.example/session" },
        }),
    );
    await expect(
      redirected.transport.getSession("session-1"),
    ).rejects.toMatchObject({ status: 302 });
    expect(redirected.requests).toHaveLength(1);
    expect(redirected.requests[0]?.redirect).toBe("manual");

    const forbidden = createTransport(() =>
      jsonResponse({ message: "forbidden" }, 403),
    );
    await expect(forbidden.transport.checkHealth()).resolves.toMatchObject({
      available: false,
      failureKind: "authentication",
    });
    expect(forbidden.requests[0]?.redirect).toBe("manual");

    const eventRedirect = createTransport(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://other.example/events" },
        }),
    );
    await expect(
      eventRedirect.transport.subscribeToEvents("session-1", "/workspace"),
    ).rejects.toMatchObject({ status: 302 });
    expect(eventRedirect.requests).toHaveLength(1);
    expect(eventRedirect.requests[0]?.redirect).toBe("manual");
  });

  it("says on an authentication failure whether it sent a password", async () => {
    const forbidden = () => jsonResponse({ message: "forbidden" }, 401);
    await expect(
      createTransport(forbidden).transport.checkHealth(),
    ).resolves.toMatchObject({
      failureKind: "authentication",
      credentialsSent: false,
    });

    const signedIn = new V2OpenCodeTransport("http://127.0.0.1:4096", {
      fetch: async () => forbidden(),
      headers: {
        Authorization: `Basic ${Buffer.from("opencode:secret").toString("base64")}`,
      },
    });
    await expect(signedIn.checkHealth()).resolves.toMatchObject({
      failureKind: "authentication",
      credentialsSent: true,
    });
  });

  it("surfaces plain-text HTTP error bodies without losing their message", async () => {
    const { transport } = createTransport(
      () => new Response("upstream unavailable", { status: 502 }),
    );

    await expect(transport.getSession("session-1")).rejects.toMatchObject({
      name: "V2OpenCodeHttpError",
      status: 502,
      body: "upstream unavailable",
      message: "OpenCode v2 request failed (HTTP 502): upstream unavailable",
    });
  });

  it.each(['request', 'event stream'])('preserves the HTTP status and original body-read cause for an unsuccessful %s', async (operation) => {
    const cause = Object.assign(new TypeError('Response body stream failed'), { code: 'ECONNRESET' });
    const { transport } = createTransport(() => unreadableResponse(401, cause));
    const failure = await (operation === 'request'
      ? transport.getSession('session-1')
      : transport.subscribeToEvents('session-1', '/workspace')).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(V2OpenCodeHttpError);
    expect(failure).toMatchObject({ status: 401, body: undefined, cause, openCodeErrorSource: 'opencode_server' });
    const result = buildOpenCodeBlockedErrorDiagnostics({ error: failure, sessionId: 'session-1' });
    expect(result.diagnostics).toMatchObject({ kind: 'opencode_session', statusCode: 401, transportCode: 'ECONNRESET', causeMessage: cause.message });
  });

  it.each([false, true])('preserves failed prompt-body status and header-only server proof: %s', async (serverChallenge) => {
    const cause = new TypeError('Response body stream failed');
    const { transport } = createTransport((request) => request.url.pathname.endsWith('/prompt')
      ? unreadableResponse(401, cause, serverChallenge ? { 'www-authenticate': 'Basic realm="Secure Area"' } : undefined)
      : emptyResponse());
    const failure = await transport.dispatchPrompt(promptRequest()).catch((error: unknown) => error);
    const result = buildOpenCodeBlockedErrorDiagnostics({ error: failure, sessionId: 'session-1', modelId: 'openai/model-a' });

    expect(failure).toMatchObject({ name: 'V2OpenCodeHttpError', status: 401, cause });
    expect(result.diagnostics).toMatchObject({ kind: serverChallenge ? 'opencode_session' : 'runtime', statusCode: 401, causeMessage: cause.message });
    expect(result.diagnostics?.providerId).toBeUndefined();
    expect(result.errorCodes).toEqual([]);
    expect(isContinuableBlockedError(result)).toBe(serverChallenge);
  });

  it.each(['request', 'event stream'])('keeps body-read abort and timeout failures unchanged for an unsuccessful %s', async (operation) => {
    for (const name of ['AbortError', 'TimeoutError']) {
      const cause = new DOMException('Reading stopped', name);
      const { transport } = createTransport(() => unreadableResponse(401, cause));
      await expect(operation === 'request'
        ? transport.getSession('session-1')
        : transport.subscribeToEvents('session-1', '/workspace')).rejects.toBe(cause);
    }
  });

  it.each([new TypeError('Response body stream failed'), undefined])('does not turn an unreadable 404 lookup into a confirmed missing or stopped session: %s', async (cause) => {
    const { transport } = createTransport(() => unreadableResponse(404, cause));
    const adapter = new OpenCodeSDKAdapter('http://127.0.0.1:4096', undefined, async () => transport);

    const failure = await adapter.getSession('session-1').catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'V2OpenCodeHttpError', status: 404, cause });
    assert(failure instanceof Error);
    expect(Object.hasOwn(failure, 'cause')).toBe(true);
    await expect(adapter.abortSession('session-1')).resolves.toBe(false);
  });

  it('does not clear cached ownership when an interrupt 404 body cannot be read', async () => {
    const cause = new TypeError('Response body stream failed');
    const { transport, requests } = createTransport((request) => request.url.pathname.endsWith('/interrupt')
      ? unreadableResponse(404, cause)
      : jsonResponse({ data: { id: 'session-1', location: { directory: '/workspace' } } }));
    const adapter = new OpenCodeSDKAdapter('http://127.0.0.1:4096', undefined, async () => transport);
    await adapter.getSession('session-1');

    await expect(adapter.abortSession('session-1')).resolves.toBe(false);
    await expect(adapter.abortSession('session-1')).resolves.toBe(false);
    expect(requests.filter((request) => request.method === 'GET')).toHaveLength(1);
  });

  it("keeps adapter health available without requesting a slow or unavailable catalog", async () => {
    const catalogFetch = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal("fetch", catalogFetch);
    try {
      const { transport, requests } = createTransport((request) =>
        request.url.pathname === "/api/info"
          ? jsonResponse({ version: "2.0.16", pid: 1 })
          : jsonResponse({ message: "forbidden" }, 403),
      );
      const adapter = new OpenCodeSDKAdapter(
        "http://127.0.0.1:4096",
        undefined,
        () => Promise.resolve(transport),
      );

      await expect(adapter.checkHealth()).resolves.toEqual({
        available: true,
        protocol: "v2",
        version: "2.0.16",
      });
      expect(requests.map((request) => request.url.pathname)).toEqual([
        "/api/info",
      ]);
      expect(catalogFetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("checks health using its own server URL and authentication headers", async () => {
    const requests: { url: URL; authorization: string | null }[] = [];
    const transport = new V2OpenCodeTransport(
      "http://private-opencode.example:5111",
      {
        headers: { Authorization: "Bearer transport-secret" },
        fetch: (input, init) => {
          const url =
            input instanceof Request
              ? new URL(input.url)
              : new URL(String(input));
          requests.push({
            url,
            authorization: new Headers(init?.headers).get("authorization"),
          });
          if (url.pathname === "/api/info")
            return Promise.resolve(jsonResponse({ version: "2.0.16" }));
          return Promise.reject(
            new Error(`Unexpected transport request ${url}`),
          );
        },
      },
    );

    await expect(transport.checkHealth()).resolves.toEqual({
      available: true,
      protocol: "v2",
      version: "2.0.16",
    });
    expect(requests.map((request) => request.url.href)).toEqual([
      "http://private-opencode.example:5111/api/info",
    ]);
    expect(requests.map((request) => request.authorization)).toEqual([
      "Bearer transport-secret",
    ]);
  });

  it("verifies updated v2 permissions and confirms an interrupt only after the server is idle", async () => {
    const permissions = [
      { action: "shell", resource: "git status", effect: "deny" },
    ];
    const { transport, requests } = createTransport((request) => {
      if (request.url.pathname === "/api/session/session-1" && request.method === "PATCH")
        return emptyResponse();
      if (request.url.pathname === "/api/session/session-1" && request.method === "GET")
        return jsonResponse({ data: { id: "session-1", permissions } });
      if (request.url.pathname.endsWith("/interrupt"))
        return jsonResponse({ interrupted: true });
      if (request.url.pathname.endsWith("/wait")) return emptyResponse();
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    await transport.updateSession("session-1", "/workspace", {
      permission: [
        { permission: "bash", pattern: "git status", action: "deny" },
      ],
    });
    await expect(
      transport.interruptSession("session-1", "/workspace"),
    ).resolves.toBe(true);

    expect(
      requests.map((request) => `${request.method} ${request.url.pathname}`),
    ).toEqual([
      "PATCH /api/session/session-1",
      "GET /api/session/session-1",
      "POST /api/session/session-1/interrupt",
      "POST /api/experimental/session/session-1/wait",
    ]);
    expect(requests[0]?.body).toEqual({
      permissions: [
        { action: "shell", resource: "git status", effect: "deny" },
      ],
    });
    expect(requests[1]?.body).toBeUndefined();
    expect(requests[2]?.url.searchParams.get("resume")).toBe("false");
  });

  it("rejects a v2 permission update when session readback differs", async () => {
    const { transport, requests } = createTransport((request) => {
      if (request.url.pathname === "/api/session/session-1" && request.method === "PATCH")
        return emptyResponse();
      if (request.url.pathname === "/api/session/session-1" && request.method === "GET")
        return jsonResponse({ data: { id: "session-1", permissions: [] } });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    await expect(transport.updateSession("session-1", "/workspace", {
      permission: [
        { permission: "read", pattern: "evidence/**", action: "allow" },
      ],
    })).rejects.toThrow("did not confirm the requested session permissions");
    expect(requests.map((request) => request.method)).toEqual(["PATCH", "GET"]);
  });

  it("rejects extra trailing v2 rules that would override the requested last match", async () => {
    const requested = [
      { permission: "read", pattern: "*", action: "deny" as const },
      { permission: "read", pattern: "evidence/**", action: "allow" as const },
    ];
    const { transport, requests } = createTransport((request) => {
      if (request.url.pathname !== "/api/session/session-1")
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      if (request.method === "PATCH") return emptyResponse();
      return jsonResponse({
        data: {
          id: "session-1",
          permissions: [
            { action: "read", resource: "*", effect: "deny" },
            { action: "read", resource: "evidence/**", effect: "allow" },
            { action: "read", resource: "*", effect: "allow" },
          ],
        },
      });
    });

    await expect(transport.updateSession("session-1", "/workspace", {
      permission: requested,
    })).rejects.toThrow("did not confirm the requested session permissions");
    expect(requests.map((request) => request.method)).toEqual(["PATCH", "GET"]);
    expect(requests[0]?.body).toEqual({
      permissions: [
        { action: "read", resource: "*", effect: "deny" },
        { action: "read", resource: "evidence/**", effect: "allow" },
      ],
    });
  });

  it("treats an already-missing session as successfully interrupted", async () => {
    const { transport, requests } = createTransport(() =>
      jsonResponse({ _tag: "SessionNotFoundError" }, 404),
    );

    await expect(transport.interruptSession("missing")).resolves.toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url.pathname).toBe("/api/session/missing/interrupt");
  });

  it("keeps form and permission replies scoped to their session", async () => {
    const form = {
      id: "form-1",
      sessionID: "session-1",
      title: "Choose a target",
      metadata: { kind: "question" },
      fields: [
        {
          key: "q0",
          type: "string",
          title: "Target",
          options: [{ label: "Production", value: "prod" }],
        },
      ],
    };
    const { transport, requests } = createTransport((request) => {
      if (request.url.pathname === "/api/form")
        return jsonResponse({ data: [form] });
      if (request.url.pathname.endsWith("/form") && request.method === "GET")
        return jsonResponse({ data: [form] });
      if (
        request.url.pathname.endsWith("/form/form-1") &&
        request.method === "GET"
      )
        return jsonResponse({ data: form });
      if (request.url.pathname.endsWith("/form/form-1/reply"))
        return emptyResponse();
      if (
        request.url.pathname.endsWith("/permission/permission-1/reply") ||
        request.url.pathname.endsWith("/permission/permission-2/reply")
      )
        return emptyResponse();
      if (
        request.url.pathname.endsWith("/form/form-1") &&
        request.method === "DELETE"
      )
        return emptyResponse();
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });

    await expect(
      transport.listPendingQuestions("/project-root", undefined, "/workspace"),
    ).resolves.toMatchObject([{ id: "form-1", sessionID: "session-1" }]);
    await expect(
      transport.listPendingQuestions(undefined, "session-1"),
    ).resolves.toMatchObject([
      {
        id: "form-1",
        sessionID: "session-1",
        questions: [{ options: [{ label: "Production", value: "prod" }] }],
      },
    ]);
    await transport.replyQuestion(
      "session-1",
      "form-1",
      [["prod"]],
      "/workspace",
    );
    await transport.rejectQuestion("session-1", "form-1", "/workspace");
    await transport.replyPermission(
      "session-1",
      "permission-1",
      "once",
      "/workspace",
    );
    await transport.replyPermission(
      "session-1",
      "permission-2",
      "reject",
      "/workspace",
      undefined,
      "LoopTroop denied this guarded operation.",
    );

    expect(
      requests.map((request) => `${request.method} ${request.url.pathname}`),
    ).toEqual([
      "GET /api/form",
      "GET /api/session/session-1/form",
      "GET /api/session/session-1/form/form-1",
      "POST /api/session/session-1/form/form-1/reply",
      "GET /api/session/session-1/form/form-1",
      "DELETE /api/session/session-1/form/form-1",
      "POST /api/session/session-1/permission/permission-1/reply",
      "POST /api/session/session-1/permission/permission-2/reply",
    ]);
    expect(requests[0]?.url.searchParams.get("location[directory]")).toBe(
      "/workspace",
    );
    expect(requests[3]?.body).toEqual({ answer: { q0: "prod" } });
    expect(requests[6]?.body).toEqual({ decision: "once" });
    expect(requests[7]?.body).toEqual({ decision: "reject", message: "LoopTroop denied this guarded operation." });
  });

  it("refuses to reply to a question form owned by another session", async () => {
    const { transport, requests } = createTransport(() =>
      jsonResponse({
        data: {
          id: "form-1",
          sessionID: "another-session",
          title: "Choose a target",
          metadata: { kind: "question" },
          fields: [{ key: "q0", type: "string", title: "Target" }],
        },
      }),
    );

    await expect(
      transport.replyQuestion("session-1", "form-1", [["prod"]], "/workspace"),
    ).rejects.toThrow("belongs to another session");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("GET");
  });

  it("returns null only for the exact tagged session-not-found response", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname.endsWith("/missing")) {
        return jsonResponse(
          {
            _tag: "SessionNotFoundError",
            sessionID: "missing",
            message: "not found",
          },
          404,
        );
      }
      return jsonResponse(
        { _tag: "ValidationError", message: "bad request" },
        404,
      );
    });

    await expect(transport.getSession("missing")).resolves.toBeNull();
    await expect(transport.getSession("other")).rejects.toMatchObject({
      name: "V2OpenCodeHttpError",
      status: 404,
    } satisfies Partial<V2OpenCodeHttpError>);
  });

  it("preserves caller cancellation and never resubmits an accepted prompt", async () => {
    const controller = new AbortController();
    const reason = new DOMException("cancelled by caller", "AbortError");
    controller.abort(reason);
    const { transport, requests } = createTransport((_request, init) =>
      Promise.reject(init.signal?.reason),
    );
    await expect(
      transport.getSession("session-1", controller.signal),
    ).rejects.toBe(reason);
    expect(requests).toHaveLength(1);
  });

  it("allows cold session creation longer than the standard request budget", async () => {
    vi.useFakeTimers();
    try {
      let requestSignal: AbortSignal | null | undefined;
      const { transport } = createTransport(
        (_request, init) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = init.signal;
            init.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
          }),
      );
      const creation = transport.createSession("/workspace");
      const creationResult = expect(creation).rejects.toMatchObject({
        name: "TimeoutError",
      });

      await vi.advanceTimersByTimeAsync(120_000);
      expect(requestSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      await creationResult;
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps connect, first-event, and log-watermark deadlines with caller signals", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const connecting = createTransport(
        (_request, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
          }),
      );
      const open = connecting.transport.subscribeToEvents(
        "session-1",
        "/workspace",
        controller.signal,
      );
      let openSettled = false;
      open.catch(() => undefined).finally(() => { openSettled = true; });
      const openResult = expect(open).rejects.toMatchObject({
        name: "TimeoutError",
      });
      // A busy OpenCode can take longer than 5 s to send stream headers.
      await vi.advanceTimersByTimeAsync(29_999);
      expect(openSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await openResult;

      const waitingForFirstEvent = createTransport((request, init) => {
        if (request.url.pathname === "/api/event")
          return hangingEventStream(init.signal);
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      });
      const firstEvent = waitingForFirstEvent.transport.subscribeToEvents(
        "session-1",
        "/workspace",
        new AbortController().signal,
      );
      const firstEventResult = expect(firstEvent).rejects.toMatchObject({
        name: "TimeoutError",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await firstEventResult;

      const waitingForWatermark = createTransport((request, init) => {
        if (request.url.pathname === "/api/event")
          return eventStream([{ type: "server.connected" }]);
        if (request.url.pathname.endsWith("/log"))
          return hangingEventStream(init.signal);
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      });
      const logSync = waitingForWatermark.transport.subscribeToEvents(
        "session-1",
        "/workspace",
        new AbortController().signal,
      );
      const logSyncResult = expect(logSync).rejects.toMatchObject({
        name: "TimeoutError",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await logSyncResult;
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors a live caller signal beyond the fallback idle timeout and caller cancellation", async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      let requestSignal: AbortSignal | null | undefined;
      const { transport } = createTransport(
        (_request, init) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = init.signal;
            init.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
          }),
      );
      const idle = transport.waitForIdle(
        "session-1",
        "/workspace",
        caller.signal,
      );
      const idleResult = expect(idle).rejects.toMatchObject({
        name: "AbortError",
      });

      await vi.advanceTimersByTimeAsync(60_001);
      expect(requestSignal).toBe(caller.signal);
      expect(requestSignal?.aborted).toBe(false);
      caller.abort();
      await idleResult;
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps idle waits bounded when no caller signal is supplied", async () => {
    vi.useFakeTimers();
    try {
      let requestSignal: AbortSignal | null | undefined;
      const { transport } = createTransport(
        (_request, init) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = init.signal;
            init.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason),
              { once: true },
            );
          }),
      );
      const idle = transport.waitForIdle("session-1", "/workspace");
      const idleResult = expect(idle).rejects.toMatchObject({
        name: "TimeoutError",
      });

      await vi.advanceTimersByTimeAsync(60_000);
      await idleResult;
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes only proven descendant permission asks and binds shell workdir by source IDs", async () => {
    const child = "child-session";
    const unrelated = "unrelated-session";
    const events = [
      {
        type: "session.created",
        data: {
          sessionID: child,
          parentID: "session-1",
          location: { directory: "/worktree/child" },
        },
        durable: { aggregateID: child, seq: 1 },
      },
      {
        type: "session.created",
        data: {
          sessionID: unrelated,
          parentID: "another-root",
          location: { directory: "/other" },
        },
        durable: { aggregateID: unrelated, seq: 1 },
      },
      {
        type: "session.tool.input.started",
        data: { sessionID: child, assistantMessageID: "message-1", id: "call-1", name: "bash" },
        durable: { aggregateID: child, seq: 2 },
      },
      {
        type: "session.tool.input.ended",
        data: {
          sessionID: child,
          assistantMessageID: "message-1",
          id: "call-1",
          text: JSON.stringify({ command: "git status", workdir: "../other" }),
        },
        durable: { aggregateID: child, seq: 3 },
      },
      {
        type: "permission.asked",
        data: {
          sessionID: child,
          id: "child-permission",
          action: "shell",
          resources: ["git status"],
          source: { type: "tool", messageID: "message-1", id: "call-1" },
        },
      },
      {
        type: "session.text.delta",
        data: { sessionID: child, assistantMessageID: "child-answer", delta: "child output" },
      },
      {
        type: "permission.asked",
        data: {
          sessionID: unrelated,
          id: "unrelated-permission",
          action: "shell",
          source: { type: "tool", messageID: "message-x", id: "call-x" },
        },
      },
    ];
    const { transport } = publicEventTransport(events, 0);
    const subscription = await transport.subscribeToEvents("session-1", "/worktree");
    const iterator = subscription.events[Symbol.asyncIterator]();
    const observed: OpenCodeTransportEventEnvelope[] = [];
    try {
      for (let index = 0; index < 20; index++) {
        const next = await iterator.next();
        if (next.done) break;
        observed.push(next.value);
        if (next.value.event?.type === "permission") break;
      }
    } finally {
      await iterator.return?.();
    }

    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      event: {
        type: "permission",
        sessionId: child,
        action: "asked",
        permissionId: "child-permission",
        permission: "bash",
        permissionDirectory: resolve("/worktree/child", "../other"),
      },
    });
    expect(observed[0]?.cursor).toBeUndefined();
  });

  it("starts a restarted tool input from nothing instead of appending to the abandoned text", async () => {
    const child = "child-session";
    const call = { sessionID: child, assistantMessageID: "message-1", id: "call-1" };
    const { transport } = publicEventTransport([
      {
        type: "session.created",
        data: { sessionID: child, parentID: "session-1", location: { directory: "/worktree/child" } },
        durable: { aggregateID: child, seq: 1 },
      },
      { type: "session.tool.input.started", data: { ...call, name: "bash" }, durable: { aggregateID: child, seq: 2 } },
      { type: "session.tool.input.delta", data: { ...call, delta: '{"command":"git st' }, durable: { aggregateID: child, seq: 3 } },
      { type: "session.tool.input.started", data: { ...call, name: "bash" }, durable: { aggregateID: child, seq: 4 } },
      {
        type: "session.tool.input.delta",
        data: { ...call, delta: JSON.stringify({ command: "git status", workdir: "../other" }) },
        durable: { aggregateID: child, seq: 5 },
      },
      { type: "session.tool.input.ended", data: call, durable: { aggregateID: child, seq: 6 } },
      {
        type: "permission.asked",
        data: {
          sessionID: child,
          id: "restarted-permission",
          action: "shell",
          resources: ["git status"],
          source: { type: "tool", messageID: "message-1", id: "call-1" },
        },
      },
    ], 0);
    const subscription = await transport.subscribeToEvents("session-1", "/worktree");
    const iterator = subscription.events[Symbol.asyncIterator]();
    let permission: OpenCodeTransportEventEnvelope | undefined;
    try {
      for (let index = 0; index < 20 && !permission; index++) {
        const next = await iterator.next();
        if (next.done) break;
        if (next.value.event?.type === "permission") permission = next.value;
      }
    } finally {
      await iterator.return?.();
    }

    expect(permission?.event).toMatchObject({
      permissionId: "restarted-permission",
      permissionDirectory: resolve("/worktree/child", "../other"),
    });
    expect(permission?.event).not.toHaveProperty("permissionDirectoryUnverified");
  });

  it("marks a child shell permission unverified when it arrives before matching tool input", async () => {
    const child = "child-session";
    const { transport } = publicEventTransport(
      [
        {
          type: "session.created",
          data: {
            sessionID: child,
            parentID: "session-1",
            location: { directory: "/worktree/child" },
          },
          durable: { aggregateID: child, seq: 1 },
        },
        {
          type: "permission.asked",
          data: {
            sessionID: child,
            id: "early-permission",
            action: "shell",
            resources: ["git push origin feature"],
            source: { type: "tool", messageID: "message-1", id: "call-not-seen-yet" },
          },
        },
      ],
      0,
    );
    const subscription = await transport.subscribeToEvents("session-1", "/worktree");
    const iterator = subscription.events[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          event: {
            type: "permission",
            sessionId: child,
            permissionDirectory: "/worktree/child",
            permissionDirectoryUnverified: true,
          },
        },
      });
    } finally {
      await iterator.return?.();
    }
  });

  it("marks a shell ask without a tool source as directory-unverified", async () => {
    const { transport } = publicEventTransport([
      {
        type: "permission.asked",
        data: {
          sessionID: "session-1",
          id: "unlinked-shell-permission",
          action: "shell",
          resources: ["git push origin feature"],
        },
      },
    ], 0);
    const subscription = await transport.subscribeToEvents("session-1", "/workspace");
    const iterator = subscription.events[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          event: {
            type: "permission",
            permission: "bash",
            permissionDirectory: "/workspace",
            permissionDirectoryUnverified: true,
          },
        },
      });
    } finally {
      await iterator.return?.();
    }
  });

  it("marks a native permission without a known session directory as unverified", async () => {
    const { transport } = publicEventTransport([{
      type: "permission.asked",
      data: {
        sessionID: "session-1",
        id: "unlinked-edit-permission",
        action: "edit",
        resources: ["src/app.ts"],
      },
    }], 0);
    const subscription = await transport.subscribeToEvents("session-1", undefined);
    const iterator = subscription.events[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          event: {
            type: "permission",
            permission: "write",
            permissionDirectoryUnverified: true,
          },
        },
      });
    } finally {
      await iterator.return?.();
    }
  });

  it("routes permissions from child sessions that existed before subscription", async () => {
    const child = "existing-child";
    const { transport, requests } = publicEventTransport(
      [{
        type: "permission.asked",
        data: {
          sessionID: child,
          id: "existing-child-permission",
          action: "shell",
          resources: ["git push origin feature"],
          source: { type: "tool", messageID: "message-1", id: "call-1" },
        },
      }],
      0,
      { "session-1": [{ id: child, location: { directory: "/worktree/child" } }] },
    );
    const subscription = await transport.subscribeToEvents("session-1", "/worktree");
    const iterator = subscription.events[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          event: {
            type: "permission",
            sessionId: child,
            permissionId: "existing-child-permission",
            permissionDirectory: "/worktree/child",
            permissionDirectoryUnverified: true,
          },
        },
      });
      expect(requests.some((request) =>
        request.url.pathname === "/api/session" &&
        request.url.searchParams.get("parentID") === "session-1",
      )).toBe(true);
    } finally {
      await iterator.return?.();
    }
  });

  it("paginates child discovery through the v2 session list endpoint", async () => {
    const child = "child-100";
    const children = Array.from({ length: 101 }, (_, index) => ({ id: `child-${index}` }));
    const { transport, requests } = publicEventTransport(
      [{
        type: "permission.asked",
        data: { sessionID: child, id: "paged-child-permission", action: "read" },
      }],
      0,
      { "session-1": children },
    );
    const subscription = await transport.subscribeToEvents("session-1", "/worktree");
    const iterator = subscription.events[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          event: {
            type: "permission",
            sessionId: child,
            permissionId: "paged-child-permission",
          },
        },
      });
      const rootPages = requests.filter((request) =>
        request.url.pathname === "/api/session" &&
        request.url.searchParams.get("parentID") === "session-1",
      );
      expect(rootPages.map((request) => request.url.searchParams.get("cursor"))).toEqual([
        null,
        "100",
      ]);
      expect(rootPages.every((request) => request.method === "GET")).toBe(true);
    } finally {
      await iterator.return?.();
    }
  });

  it("discovers nested children on reconnect, prunes stale children, and skips a missing child permission list", async () => {
    const child = "existing-child";
    const staleChild = "stale-child";
    const grandchild = "new-grandchild";
    let rootReads = 0;
    let childReads = 0;
    let eventConnections = 0;
    const { transport, requests } = createTransport((request, init) => {
      if (request.url.pathname === "/api/event") {
        eventConnections++;
        return eventConnections === 1
          ? eventStream([{ type: "server.connected" }])
          : hangingEventStream(init.signal, [
              { type: "server.connected" },
              {
                type: "session.execution.started",
                data: { sessionID: "session-1" },
                durable: { aggregateID: "session-1", seq: 1 },
              },
            ]);
      }
      if (request.url.pathname.endsWith("/log"))
        return eventStream([{ type: "log.synced", aggregateID: "session-1", seq: 0 }]);
      if (request.url.pathname === "/api/session/session-1/permission")
        return jsonResponse({ data: [] });
      if (request.url.pathname === `/api/session/${child}/permission`)
        return jsonResponse({ _tag: "SessionNotFoundError" }, 404);
      if (request.url.pathname === `/api/session/${grandchild}/permission`)
        return jsonResponse({ data: [] });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    }, "http://127.0.0.1:4096", {
      "session-1": () => ({
        data: rootReads++ === 0
          ? [{ id: child }, { id: staleChild }]
          : [{ id: child }],
        cursor: {},
      }),
      [child]: () => ({
        data: childReads++ === 0 ? [] : [{ id: grandchild }],
        cursor: {},
      }),
      [staleChild]: [],
    });
    const subscription = await transport.subscribeToEvents("session-1", "/worktree");
    const iterator = subscription.events[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: { event: { type: "execution_started", sessionId: "session-1" } },
      });
      expect(requests.some((request) =>
        request.url.pathname === `/api/session/${grandchild}/permission`,
      )).toBe(true);
      expect(requests.some((request) =>
        request.url.pathname === `/api/session/${staleChild}/permission`,
      )).toBe(false);
      expect(requests.filter((request) =>
        request.url.pathname === "/api/session" &&
        request.url.searchParams.get("parentID") === child,
      )).toHaveLength(2);
    } finally {
      await iterator.return?.();
    }
  });

  it("fails closed when child discovery returns a malformed page", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([{ type: "server.connected" }]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    }, "http://127.0.0.1:4096", {
      "session-1": () => ({ data: {}, cursor: {} }),
    });

    await expect(transport.subscribeToEvents("session-1", "/worktree"))
      .rejects.toThrow("invalid child session list");
  });

  it.each([{}, { cursor: null }])(
    "fails closed when child discovery omits its pagination cursor (%o)",
    async (pagination) => {
      const { transport } = createTransport((request) => {
        if (request.url.pathname === "/api/event")
          return eventStream([{ type: "server.connected" }]);
        throw new Error(`Unexpected ${request.method} ${request.url}`);
      }, "http://127.0.0.1:4096", {
        "session-1": () => ({ data: [], ...pagination }),
      });

      await expect(transport.subscribeToEvents("session-1", "/worktree"))
        .rejects.toThrow("invalid child session cursor");
    },
  );

  it("fails closed when child discovery returns a non-string pagination cursor", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([{ type: "server.connected" }]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    }, "http://127.0.0.1:4096", {
      "session-1": () => ({ data: [], cursor: { next: 100 } }),
    });

    await expect(transport.subscribeToEvents("session-1", "/worktree"))
      .rejects.toThrow("invalid child session cursor");
  });

  it("fails closed when child discovery repeats its pagination cursor", async () => {
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([{ type: "server.connected" }]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    }, "http://127.0.0.1:4096", {
      "session-1": () => ({ data: [], cursor: { next: "same-page" } }),
    });

    await expect(transport.subscribeToEvents("session-1", "/worktree"))
      .rejects.toThrow("repeated child session cursor");
  });

  it("bounds child discovery when every page returns a new cursor", async () => {
    let pages = 0;
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([{ type: "server.connected" }]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    }, "http://127.0.0.1:4096", {
      "session-1": () => ({ data: [], cursor: { next: `page-${++pages}` } }),
    });

    await expect(transport.subscribeToEvents("session-1", "/worktree"))
      .rejects.toThrow("too many child session pages");
    expect(pages).toBe(Math.ceil(SESSION_LIST_LIMIT / 100));
  });

  it("bounds total child discovery across an endless parent chain", async () => {
    let childRequests = 0;
    const { transport } = createTransport((request) => {
      if (request.url.pathname === "/api/event")
        return eventStream([{ type: "server.connected" }]);
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    }, "http://127.0.0.1:4096", {
      "*": (request) => {
        childRequests++;
        const parentId = request.url.searchParams.get("parentID")!;
        return { data: [{ id: `child-${parentId}` }], cursor: {} };
      },
    });

    await expect(transport.subscribeToEvents("session-1", "/worktree"))
      .rejects.toThrow("too many related child sessions");
    expect(childRequests).toBe(SESSION_LIST_LIMIT + 1);
  });

  it("recovers pending permissions without an event stream, preserving child directory routing", async () => {
    const child = "existing-child";
    const directory = resolve("permission-worktree");
    const childDirectory = resolve(directory, "child");
    const { transport } = createTransport((request) => {
      if (request.url.pathname === `/api/session/${child}/permission`)
        return jsonResponse({ data: [{ id: "child-request", action: "shell", resources: ["git status"], source: { type: "tool", messageID: "child-message", id: "child-call" } }] });
      if (request.url.pathname === `/api/session/${child}/message`)
        return jsonResponse({ data: [{ id: "child-message", sessionID: child, type: "assistant", content: [{
          type: "tool", id: "child-call", name: "bash", state: { status: "running", input: { command: "git status", workdir: childDirectory } },
        }] }], cursor: {} });
      if (request.url.pathname === "/api/session/session-1/permission")
        return jsonResponse({ data: [{ id: "root-request", action: "read", resources: ["src/app.ts"] }] });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    }, "http://127.0.0.1:4096", {
      "session-1": [{ id: child, location: { directory: childDirectory } }],
    });
    const pending = await transport.getPendingPermissions("session-1", directory);
    expect(pending).toHaveLength(2);
    expect(pending.map(envelope => envelope.event)).toEqual([
      expect.objectContaining({ type: "permission", sessionId: "session-1", permissionId: "root-request", permissionDirectory: directory }),
      expect.objectContaining({ type: "permission", sessionId: child, permissionId: "child-request", permissionDirectory: childDirectory }),
    ]);
    expect(pending[1]?.event).not.toMatchObject({ permissionDirectoryUnverified: true });
  });

  it.each([{}, [{ id: "foreign", sessionID: "unrelated", action: "read" }]])("rejects malformed or foreign pending permission snapshots: %j", async data => {
    const { transport } = createTransport(() => jsonResponse({ data }));
    await expect(transport.getPendingPermissions("session-1", "/worktree")).rejects.toThrow("invalid pending permission");
  });

  it("re-fetches pending permissions for hydrated child sessions after reconnect", async () => {
    const child = "existing-child";
    let eventConnections = 0;
    const { transport, requests } = createTransport((request) => {
      if (request.url.pathname === "/api/event") {
        eventConnections++;
        return eventStream([{ type: "server.connected" }]);
      }
      if (request.url.pathname.endsWith("/log"))
        return eventStream([{ type: "log.synced", aggregateID: "session-1", seq: 0 }]);
      if (request.url.pathname === `/api/session/${child}/permission`)
        return jsonResponse({ data: [{ id: "pending-child-permission", action: "shell", resources: ["git status"] }] });
      if (request.url.pathname === "/api/session/session-1/permission")
        return jsonResponse({ data: [] });
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    }, "http://127.0.0.1:4096", {
      "session-1": [{ id: child, location: { directory: "/worktree/child" } }],
    });
    const subscription = await transport.subscribeToEvents("session-1", "/worktree");
    const iterator = subscription.events[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          event: {
            type: "permission",
            sessionId: child,
            permissionId: "pending-child-permission",
          },
        },
      });
      expect(eventConnections).toBe(2);
      expect(requests.some((request) => request.url.pathname === `/api/session/${child}/permission`)).toBe(true);
    } finally {
      await iterator.return?.();
    }
  });
});

describe("OpenCode v2 slow permission replies and prompts", () => {
  // Like a real fetch: answers after `ms` unless the request is aborted first.
  const answerAfter = (ms: number, init: RequestInit, response: () => Response) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(response()), ms);
    init.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal?.reason); }, { once: true });
  });
  const replyPath = "/api/session/session-1/permission/permission-1/reply";
  const listPath = "/api/session/session-1/permission";
  const hang = (init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
  const notFound = () => jsonResponse({ _tag: "PermissionNotFoundError", message: "Permission request not found: permission-1" }, 404);

  async function replyWith(
    replies: Array<"hang" | "ok" | "not_found" | "server_error">,
    pending: Array<boolean | "hang">,
    signal?: AbortSignal,
  ) {
    const replyQueue = [...replies];
    const pendingQueue = [...pending];
    const { transport, requests } = createTransport((request, init) => {
      if (request.url.pathname === replyPath) {
        const next = replyQueue.shift();
        if (next === "hang") return hang(init);
        if (next === "not_found") return notFound();
        if (next === "server_error") return jsonResponse({ message: "boom" }, 500);
        return emptyResponse();
      }
      if (request.url.pathname === listPath) {
        const next = pendingQueue.shift();
        if (next === "hang") return hang(init);
        return jsonResponse({ data: next ? [{ id: "permission-1", sessionID: "session-1" }] : [] });
      }
      throw new Error(`Unexpected ${request.method} ${request.url}`);
    });
    const result = transport.replyPermission("session-1", "permission-1", "once", "/workspace", signal)
      .then((value) => ({ value }), (error: unknown) => ({ error }));
    await vi.advanceTimersByTimeAsync(60_000);
    return { outcome: await result, calls: requests.map((request) => `${request.method} ${request.url.pathname}`) };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("waits longer than the old 5 s for a reply confirmation", async () => {
    const { transport } = createTransport((request, init) => {
      if (request.url.pathname !== replyPath) throw new Error("unexpected");
      return answerAfter(12_000, init, () => emptyResponse());
    });
    const result = transport.replyPermission("session-1", "permission-1", "once");
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(result).resolves.toEqual({ attempts: 1, confirmedBy: "response" });
  });

  it("treats a timed-out reply as applied when OpenCode no longer lists the request", async () => {
    const { outcome, calls } = await replyWith(["hang"], [false]);
    expect(outcome).toEqual({ value: { attempts: 1, confirmedBy: "pending_check" } });
    expect(calls).toEqual([`POST ${replyPath}`, `GET ${listPath}`]);
  });

  it("sends the reply again while the request is still pending", async () => {
    const { outcome, calls } = await replyWith(["hang", "ok"], [true]);
    expect(outcome).toEqual({ value: { attempts: 2, confirmedBy: "response" } });
    expect(calls).toEqual([`POST ${replyPath}`, `GET ${listPath}`, `POST ${replyPath}`]);
  });

  it("resends when the pending check itself times out, and accepts not-found on the resend", async () => {
    const { outcome, calls } = await replyWith(["hang", "not_found"], ["hang"]);
    expect(outcome).toEqual({ value: { attempts: 2, confirmedBy: "not_found_on_retry" } });
    expect(calls).toEqual([`POST ${replyPath}`, `GET ${listPath}`, `POST ${replyPath}`]);
  });

  it("gives up after three timed-out attempts on a request that stays pending", async () => {
    const { outcome, calls } = await replyWith(["hang", "hang", "hang"], [true, true, true]);
    expect(outcome).toMatchObject({ error: { name: "TimeoutError", message: `OpenCode did not answer POST ${replyPath} within 15 s` } });
    expect(calls.filter((call) => call === `POST ${replyPath}`)).toHaveLength(3);
    expect(calls.filter((call) => call === `GET ${listPath}`)).toHaveLength(3);
  });

  it("checks the pending list after the last timed-out attempt before giving up", async () => {
    const { outcome, calls } = await replyWith(["hang", "hang", "hang"], [true, true, false]);
    expect(outcome).toEqual({ value: { attempts: 3, confirmedBy: "pending_check" } });
    expect(calls.filter((call) => call === `POST ${replyPath}`)).toHaveLength(3);
  });

  it("marks a failed model, agent or instruction setup as not sent, but not a failed prompt POST", async () => {
    for (const failing of ["/model", "/agent", "/instructions/entries/looptroop"]) {
      const { transport, requests } = createTransport((request, init) =>
        request.url.pathname.endsWith(failing) ? hang(init) : emptyResponse());
      const dispatch = transport.dispatchPrompt(promptRequest()).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await dispatch;
      expect(error, failing).toMatchObject({ name: "TimeoutError" });
      expect(isPromptNotSent(error), failing).toBe(true);
      expect(requests.some((request) => request.url.pathname.endsWith("/prompt")), failing).toBe(false);
    }

    const { transport } = createTransport((request) =>
      request.url.pathname.endsWith("/prompt") ? jsonResponse({ message: "boom" }, 500) : emptyResponse());
    const error = await transport.dispatchPrompt(promptRequest()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(isPromptNotSent(error)).toBe(false);
  });

  it("does not treat a first-attempt not-found or a server error as success, and does not retry them", async () => {
    for (const reply of ["not_found", "server_error"] as const) {
      const { outcome, calls } = await replyWith([reply], []);
      expect(outcome).toMatchObject({ error: { name: "V2OpenCodeHttpError" } });
      expect(calls).toEqual([`POST ${replyPath}`]);
    }
  });

  it("does not retry after the caller cancels", async () => {
    const controller = new AbortController();
    const { transport, requests } = createTransport((_request, init) => hang(init));
    const result = transport.replyPermission("session-1", "permission-1", "once", undefined, controller.signal)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort(new DOMException("stopped", "AbortError"));
    await expect(result).resolves.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(1);
  });

  it("lets the first prompt wait while a cold OpenCode boots the folder's instance", async () => {
    const { transport } = createTransport((request, init) => {
      if (!request.url.pathname.endsWith("/prompt")) return emptyResponse();
      return answerAfter(10_000, init, () => jsonResponse({ data: { id: "inbox-1" } }));
    });
    const dispatch = transport.dispatchPrompt(promptRequest());
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(dispatch).resolves.toMatchObject({ kind: "accepted", receipt: { inboxID: "inbox-1" } });
  });
});
