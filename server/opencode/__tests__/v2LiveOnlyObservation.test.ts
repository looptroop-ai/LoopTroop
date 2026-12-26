import { describe, expect, it, vi } from "vitest";
import { OpenCodeSDKAdapter } from "../adapter";
import { V2OpenCodeTransport } from "../v2Transport";

const encoder = new TextEncoder();
const startCursor = 73;

type LiveEvent = { type: string; seq?: number; data: Record<string, unknown> };

interface LiveOnlyServerOptions {
  historicalEvents?: LiveEvent[];
  onConnect?: (emit: (event: LiveEvent) => void) => void;
  onWait?: (
    emit: (event: LiveEvent) => void,
    setPending: (ids: string[]) => void,
  ) => void;
  onPrompt?: (emit: (event: LiveEvent) => void) => void;
  replayRecoveries?: LiveEvent[];
  streamFailure?: "invalid-json" | "invalid-event";
  autoTitleAfterTerminal?: boolean;
  omitWatermarkAt?: "pre-wait" | "post-terminal";
  stallAfterCursorLog?: boolean;
}

function inboxLifecycle(firstSequence: number, inboxID: string): LiveEvent[] {
  return [
    {
      type: "session.inbox.enqueued",
      seq: firstSequence,
      data: { sessionID: "session-1", inboxID },
    },
    {
      type: "session.execution.started",
      seq: firstSequence + 1,
      data: { sessionID: "session-1" },
    },
    {
      type: "session.inbox.delivered",
      seq: firstSequence + 2,
      data: { sessionID: "session-1", inboxID },
    },
  ];
}

function emitSuccessfulPrompt(
  emit: (event: LiveEvent) => void,
  firstSequence: number,
  inboxID: string,
) {
  inboxLifecycle(firstSequence, inboxID).forEach(emit);
  emit({
    type: "session.execution.succeeded",
    seq: firstSequence + 3,
    data: { sessionID: "session-1" },
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}

function emptyResponse(): Response {
  return new Response(null, { status: 204 });
}

function sseResponse(events: unknown[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(encodeEvent(event));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function encodeEvent(event: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new Error(`operation did not settle within ${timeoutMs} ms`),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function createLiveOnlyServer(options: LiveOnlyServerOptions = {}) {
  const requestOrder: string[] = [];
  let eventController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let eventSignal: AbortSignal | undefined;
  let eventSignalAborted = false;
  let eventConnections = 0;
  let logSignalAborted = false;
  let currentWatermark = startCursor;
  let pendingInboxes: string[] = [];
  let inboxReads = 0;
  let promptPosted = false;
  let promptPostCount = 0;
  let sessionCreateCount = 0;
  let createdTitle: string | undefined;
  let hiddenTitleUsageCount = 0;
  let logPayloadCount = 0;
  let logReads = 0;
  const connected = deferred();
  const stalledLogOpened = deferred();
  const waitStarted = deferred();
  const recoveredEvents: LiveEvent[] = [];

  const interruptEventStream = () => {
    if (options.streamFailure === "invalid-json")
      eventController?.enqueue(encoder.encode("data: invalid-json\n\n"));
    if (options.streamFailure === "invalid-event")
      eventController?.enqueue(encodeEvent({ type: 23 }));
    eventController?.close();
  };

  const emit = (event: LiveEvent) => {
    if (event.seq !== undefined)
      currentWatermark = Math.max(currentWatermark, event.seq);
    eventController?.enqueue(
      encodeEvent({
        type: event.type,
        data: event.data,
        ...(event.seq !== undefined
          ? { durable: { aggregateID: "session-1", seq: event.seq } }
          : {}),
      }),
    );
  };

  const fetcher: typeof fetch = async (input, init = {}) => {
    const url =
      input instanceof Request ? new URL(input.url) : new URL(String(input));
    const method =
      init.method ?? (input instanceof Request ? input.method : "GET");

    if (url.pathname === "/api/session" && method === "POST") {
      requestOrder.push("create");
      sessionCreateCount++;
      const body = JSON.parse(String(init.body)) as { title?: string };
      createdTitle = body.title;
      return jsonResponse({
        data: {
          id: "session-1",
          title: createdTitle,
          location: { directory: "/workspace" },
        },
      });
    }

    if (url.pathname === "/api/session/session-1" && method === "GET") {
      requestOrder.push("session");
      return jsonResponse({
        data: { id: "session-1", location: { directory: "/workspace" } },
      });
    }

    if (url.pathname === "/api/session" && method === "GET" && url.searchParams.get("parentID") === "session-1")
      return jsonResponse({ data: [], cursor: {} });

    if (url.pathname === "/api/session/session-1/children" && method === "GET")
      return jsonResponse({ data: [] });

    if (url.pathname === "/api/event" && method === "GET") {
      requestOrder.push("event");
      eventConnections++;
      // Keep a broken unbounded retry implementation from starving the test timeout.
      if (
        options.replayRecoveries &&
        eventConnections > options.replayRecoveries.length + 4
      )
        throw new Error("test reconnect limit exceeded");
      const recovered = options.replayRecoveries?.[eventConnections - 2];
      if (recovered) {
        recoveredEvents.push(recovered);
        if (recovered.seq !== undefined)
          currentWatermark = Math.max(currentWatermark, recovered.seq);
      }
      eventSignal = init.signal ?? undefined;
      eventSignal?.addEventListener(
        "abort",
        () => {
          eventSignalAborted = true;
        },
        { once: true },
      );
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            eventController = controller;
            controller.enqueue(encodeEvent({ type: "server.connected" }));
            connected.resolve();
            options.onConnect?.(emit);
            const failEventStream = () => {
              eventSignalAborted = true;
              try {
                controller.error(eventSignal?.reason);
              } catch {
                /* already closed */
              }
            };
            if (eventSignal?.aborted) failEventStream();
            else
              eventSignal?.addEventListener("abort", failEventStream, {
                once: true,
              });
            if (eventConnections > 1 && options.replayRecoveries !== undefined)
              interruptEventStream();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }

    if (url.pathname.endsWith("/log") && method === "GET") {
      const after = url.searchParams.get("after");
      requestOrder.push(`log:${after ?? "full"}`);
      // Preserve the bootstrap and subscription markers, then remove the fresh
      // marker before the wait or after a completed accepted execution.
      const omitWatermark =
        (options.omitWatermarkAt === "pre-wait" && logReads === 2) ||
        (options.omitWatermarkAt === "post-terminal" && promptPosted);
      logReads++;
      if (after !== null && options.stallAfterCursorLog) {
        const signal = init.signal;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stalledLogOpened.resolve();
              signal?.addEventListener(
                "abort",
                () => {
                  logSignalAborted = true;
                  try {
                    controller.error(signal.reason);
                  } catch {
                    /* already closed */
                  }
                },
                { once: true },
              );
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      const events: unknown[] = [
        ...(options.historicalEvents ?? []),
        ...recoveredEvents,
      ]
        .filter(
          (event) =>
            after === null ||
            (event.seq !== undefined && event.seq > Number(after)),
        )
        .map((event) => ({
          type: event.type,
          data: event.data,
          durable: { aggregateID: "session-1", seq: event.seq },
        }));
      logPayloadCount += events.length;
      return sseResponse([
        ...events,
        {
          type: "log.synced",
          aggregateID: "session-1",
          ...(omitWatermark ? {} : { seq: currentWatermark }),
        },
      ]);
    }

    if (url.pathname.endsWith("/inbox") && method === "GET") {
      requestOrder.push(`inbox:${inboxReads++}`);
      return jsonResponse({
        data: pendingInboxes.map((id) => ({
          id,
          sessionID: "session-1",
          type: "prompt",
          delivery: "queue",
        })),
      });
    }

    if (url.pathname.endsWith("/permission") && method === "GET")
      return jsonResponse({ data: [] });

    if (url.pathname.endsWith("/wait") && method === "POST") {
      requestOrder.push("wait");
      waitStarted.resolve();
      options.onWait?.(emit, (ids) => {
        pendingInboxes = ids;
      });
      return emptyResponse();
    }

    if (url.pathname === "/api/session/session-1/message" && method === "GET") {
      requestOrder.push(`messages:${promptPosted ? "after" : "before"}`);
      return jsonResponse({
        data: promptPosted
          ? [
              {
                id: "assistant-own",
                type: "assistant",
                sessionID: "session-1",
                content: [{ type: "text", text: "live answer" }],
                finish: "stop",
              },
            ]
          : [],
      });
    }

    if (url.pathname.endsWith("/instructions/entries/looptroop"))
      return emptyResponse();

    if (url.pathname === "/api/session/session-1/prompt" && method === "POST") {
      requestOrder.push("prompt");
      promptPosted = true;
      promptPostCount++;
      options.onPrompt?.(emit);
      if (options.replayRecoveries !== undefined) interruptEventStream();
      if (
        options.autoTitleAfterTerminal &&
        sessionCreateCount > 0 &&
        createdTitle === undefined
      ) {
        // The separate title fiber can bill usage after the execution ends and
        // produce an empty title, leaving no public durable event after it.
        currentWatermark++;
        hiddenTitleUsageCount++;
        emit({
          type: "session.usage.updated",
          data: {
            sessionID: "session-1",
            cost: 0,
            tokens: { input: 1298, output: 14 },
          },
        });
      }
      return jsonResponse({
        data: { id: "inbox-own", sessionID: "session-1" },
      });
    }

    throw new Error(`Unexpected ${method} ${url}`);
  };

  const transport = new V2OpenCodeTransport("http://127.0.0.1:4096", {
    fetch: fetcher,
  });
  const adapter = new OpenCodeSDKAdapter(
    "http://127.0.0.1:4096",
    undefined,
    async () => transport,
  );
  return {
    adapter,
    transport,
    requestOrder,
    connected: connected.promise,
    stalledLogOpened: stalledLogOpened.promise,
    waitStarted: waitStarted.promise,
    get eventSignalAborted() {
      return eventSignalAborted || Boolean(eventSignal?.aborted);
    },
    get logSignalAborted() {
      return logSignalAborted;
    },
    get logPayloadCount() {
      return logPayloadCount;
    },
    get promptPostCount() {
      return promptPostCount;
    },
    get eventConnections() {
      return eventConnections;
    },
    get sessionCreateCount() {
      return sessionCreateCount;
    },
    get createdTitle() {
      return createdTitle;
    },
    get hiddenTitleUsageCount() {
      return hiddenTitleUsageCount;
    },
    get currentWatermark() {
      return currentWatermark;
    },
  };
}

const promptParts = [{ type: "text" as const, content: "prompt" }];

describe("OpenCode v2 live-only event coverage", () => {
  it.each(["live", "replay"])(
    "counts first-token timing before text output through %s",
    async (source) => {
      const step = { sessionID: "session-1", assistantMessageID: "assistant-own" };
      const textPart = { ...step, ordinal: 0 };
      const events: LiveEvent[] = [
        ...inboxLifecycle(startCursor + 1, "inbox-own"),
        { type: "session.step.started", seq: startCursor + 4, data: step },
        { type: "session.step.first-token", seq: startCursor + 5, data: step },
        { type: "session.text.started", seq: startCursor + 6, data: textPart },
        {
          type: "session.text.ended",
          seq: startCursor + 7,
          data: { ...textPart, text: "live answer" },
        },
        { type: "session.step.streamed", seq: startCursor + 8, data: step },
        {
          type: "session.step.ended",
          seq: startCursor + 9,
          data: { ...step, finish: "stop" },
        },
        {
          type: "session.execution.succeeded",
          seq: startCursor + 10,
          data: { sessionID: step.sessionID },
        },
      ];
      const server = createLiveOnlyServer(
        source === "live"
          ? { onPrompt: (emit) => events.forEach(emit) }
          : { replayRecoveries: events },
      );

      const controller = new AbortController();
      const completedText: string[] = [];
      const prompt = server.adapter.promptSession(
        "session-1",
        promptParts,
        controller.signal,
        {
          onEvent(event) {
            if (event.type === "text" && event.complete) completedText.push(event.text);
          },
        },
      );
      try {
        await expect(settleWithin(prompt, 1_000)).resolves.toBe("live answer");
        expect(completedText).toContain("live answer");
        expect(server.promptPostCount).toBe(1);
        expect(server.currentWatermark).toBe(startCursor + events.length);
        expect(server.logPayloadCount).toBe(source === "live" ? 0 : events.length);
      } finally {
        controller.abort(new DOMException("test cleanup", "AbortError"));
        await settleWithin(prompt.catch(() => undefined), 1_000);
      }
    },
  );

  it("does not finish a turn on idle signals that arrive before the answer and execution end", async () => {
    const step = { sessionID: "session-1", assistantMessageID: "assistant-own" };
    const textPart = { ...step, ordinal: 0 };
    const server = createLiveOnlyServer({
      onPrompt(emit) {
        inboxLifecycle(startCursor + 1, "inbox-own").forEach(emit);
        emit({ type: "session.step.started", seq: startCursor + 4, data: step });
        emit({ type: "session.text.started", seq: startCursor + 5, data: textPart });
        // Idle signals carry no sequence number. They come first so that ending on one loses the answer.
        emit({
          type: "session.status",
          data: { sessionID: "session-1", status: { type: "idle" } },
        });
        emit({ type: "session.idle", data: { sessionID: "session-1" } });
        emit({
          type: "session.text.ended",
          seq: startCursor + 6,
          data: { ...textPart, text: "live answer" },
        });
        emit({
          type: "session.step.ended",
          seq: startCursor + 7,
          data: { ...step, finish: "stop" },
        });
        emit({
          type: "session.execution.succeeded",
          seq: startCursor + 8,
          data: { sessionID: "session-1" },
        });
      },
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).resolves.toBe("live answer");
    expect(server.promptPostCount).toBe(1);
    expect(server.logPayloadCount).toBe(0);
  });

  it("accepts first-token and archive history before unarchiving on dispatch", async () => {
    const data = { sessionID: "session-1" };
    const server = createLiveOnlyServer({
      historicalEvents: [
        {
          type: "session.step.first-token",
          seq: startCursor - 1,
          data: { ...data, assistantMessageID: "assistant-old" },
        },
        { type: "session.archived", seq: startCursor, data },
      ],
      onPrompt(emit) {
        emit({ type: "session.unarchived", seq: startCursor + 1, data });
        emitSuccessfulPrompt(emit, startCursor + 2, "inbox-own");
      },
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts, AbortSignal.timeout(5_000)),
    ).resolves.toBe("live answer");
    expect(server.promptPostCount).toBe(1);
    expect(server.logPayloadCount).toBe(2);
  });

  it.each([
    { failure: "EOF", streamFailure: undefined },
    { failure: "invalid JSON", streamFailure: "invalid-json" as const },
    { failure: "an invalid event", streamFailure: "invalid-event" as const },
  ])(
    "attributes more than three replay-only recoveries after $failure without reposting",
    async ({ streamFailure }) => {
      const replayRecoveries: LiveEvent[] = [
        ...inboxLifecycle(startCursor + 1, "inbox-own"),
        {
          type: "session.step.started",
          seq: startCursor + 4,
          data: { sessionID: "session-1", assistantMessageID: "assistant-own" },
        },
        {
          type: "session.text.started",
          seq: startCursor + 5,
          data: {
            sessionID: "session-1",
            assistantMessageID: "assistant-own",
            ordinal: 0,
          },
        },
        {
          type: "session.text.ended",
          seq: startCursor + 6,
          data: {
            sessionID: "session-1",
            assistantMessageID: "assistant-own",
            ordinal: 0,
            text: "live answer",
          },
        },
        {
          type: "session.step.ended",
          seq: startCursor + 7,
          data: {
            sessionID: "session-1",
            assistantMessageID: "assistant-own",
            finish: "stop",
          },
        },
        {
          type: "session.execution.succeeded",
          seq: startCursor + 8,
          data: { sessionID: "session-1" },
        },
      ];
      const server = createLiveOnlyServer({ replayRecoveries, streamFailure });
      const controller = new AbortController();
      const prompt = server.adapter.promptSession(
        "session-1",
        promptParts,
        controller.signal,
      );

      try {
        await expect(settleWithin(prompt, 1000)).resolves.toBe("live answer");
        expect(server.promptPostCount).toBe(1);
        expect(server.eventConnections).toBeGreaterThan(4);
        expect(server.currentWatermark).toBe(
          startCursor + replayRecoveries.length,
        );
        expect(server.logPayloadCount).toBe(replayRecoveries.length);
      } finally {
        controller.abort(new DOMException("test cleanup", "AbortError"));
        await settleWithin(
          prompt.catch(() => undefined),
          1000,
        );
      }
    },
  );

  it("bounds empty replay recoveries even when each reconnect handshake succeeds", async () => {
    const server = createLiveOnlyServer({ replayRecoveries: [] });
    const controller = new AbortController();
    const subscription = await server.transport.subscribeToEvents(
      "session-1",
      "/workspace",
      controller.signal,
      undefined,
      startCursor,
    );
    await server.transport.dispatchPrompt(
      { sessionId: "session-1", parts: promptParts },
      controller.signal,
    );
    const events = subscription.events;
    const createIterator = events[Symbol.asyncIterator];
    const iterator = createIterator.call(events);
    const event = iterator.next();

    try {
      await expect(settleWithin(event, 1000)).rejects.toThrow(
        "could not reconnect",
      );
      expect(server.eventConnections).toBe(4);
      expect(server.promptPostCount).toBe(1);
      expect(server.logPayloadCount).toBe(0);
      expect(server.eventSignalAborted).toBe(true);
    } finally {
      controller.abort(new DOMException("test cleanup", "AbortError"));
      await subscription.close?.();
      await settleWithin(
        event.catch(() => undefined),
        1000,
      );
    }
  });

  it("survives more than three disconnects of an idle stream when each connection was long-lived", async () => {
    const idle: LiveEvent = { type: "session.idle", data: {} };
    const server = createLiveOnlyServer({
      replayRecoveries: [
        idle, idle, idle, idle, idle,
        {
          type: "session.inbox.enqueued",
          seq: startCursor + 1,
          data: { sessionID: "session-1", inboxID: "inbox-own" },
        },
      ],
    });
    // Every reading is a minute later, so each connection counts as long-lived.
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => (clock += 60_000));
    const controller = new AbortController();
    const subscription = await server.transport.subscribeToEvents(
      "session-1",
      "/workspace",
      controller.signal,
      undefined,
      startCursor,
    );
    try {
      await server.transport.dispatchPrompt(
        { sessionId: "session-1", parts: promptParts },
        controller.signal,
      );
      const received = await settleWithin(
        subscription.events[Symbol.asyncIterator]().next(),
        2000,
      );
      expect(received.value).toMatchObject({ cursor: startCursor + 1 });
      expect(received.value).not.toHaveProperty("coverageGap");
      expect(server.eventConnections).toBe(7);
      expect(server.promptPostCount).toBe(1);
    } finally {
      now.mockRestore();
      controller.abort(new DOMException("test cleanup", "AbortError"));
      await subscription.close?.();
    }
  });

  it("rejects an invalid JSON frame when durable replay cannot account for the missing sequence", async () => {
    const server = createLiveOnlyServer({
      streamFailure: "invalid-json",
      replayRecoveries: [
        {
          type: "session.inbox.enqueued",
          seq: startCursor + 2,
          data: { sessionID: "session-1", inboxID: "inbox-own" },
        },
      ],
    });
    const controller = new AbortController();
    const prompt = server.adapter.promptSession(
      "session-1",
      promptParts,
      controller.signal,
    );

    try {
      await expect(settleWithin(prompt, 1000)).rejects.toThrow(
        "durable sequence gap",
      );
      expect(server.promptPostCount).toBe(1);
    } finally {
      controller.abort(new DOMException("test cleanup", "AbortError"));
      await settleWithin(
        prompt.catch(() => undefined),
        1000,
      );
    }
  });

  it("creates a named session so title accounting cannot trail a completed prompt", async () => {
    const server = createLiveOnlyServer({
      autoTitleAfterTerminal: true,
      onPrompt(emit) {
        emitSuccessfulPrompt(emit, startCursor + 1, "inbox-own");
      },
    });
    const controller = new AbortController();
    const session = await server.adapter.createSession(
      "/workspace",
      controller.signal,
    );
    const prompt = server.adapter.promptSession(
      session.id,
      promptParts,
      controller.signal,
    );

    try {
      await expect(settleWithin(prompt, 1000)).resolves.toBe("live answer");
      expect(server.createdTitle).toBe("LoopTroop");
      expect(server.hiddenTitleUsageCount).toBe(0);
      expect(server.sessionCreateCount).toBe(1);
      expect(server.promptPostCount).toBe(1);
      expect(server.currentWatermark).toBe(startCursor + 4);
      expect(server.logPayloadCount).toBe(0);
    } finally {
      controller.abort(new DOMException("test cleanup", "AbortError"));
      await settleWithin(
        prompt.catch(() => undefined),
        1000,
      );
    }
  });

  it("refuses a first live sequence that skips activity before the connection opened", async () => {
    const server = createLiveOnlyServer({
      onConnect(emit) {
        // +1 was a public event emitted before registration; seeing +2 first
        // cannot certify it as internal bookkeeping.
        emit({
          type: "session.renamed",
          seq: startCursor + 2,
          data: { sessionID: "session-1", title: "Previous turn" },
        });
      },
      onPrompt(emit) {
        emitSuccessfulPrompt(emit, startCursor + 3, "inbox-own");
      },
    });
    const controller = new AbortController();
    const prompt = server.adapter.promptSession(
      "session-1",
      promptParts,
      controller.signal,
    );

    try {
      await expect(settleWithin(prompt, 1000)).rejects.toThrow(
        "certifiable event cursor",
      );
      expect(server.promptPostCount).toBe(0);
      expect(server.requestOrder).not.toContain("prompt");
    } finally {
      controller.abort(new DOMException("test cleanup", "AbortError"));
      await settleWithin(
        prompt.catch(() => undefined),
        1000,
      );
    }
  });

  it.each([
    {
      phase: "pre-wait" as const,
      expectedPosts: 0,
      purpose: "before waiting for the session",
    },
    {
      phase: "post-terminal" as const,
      expectedPosts: 1,
      purpose: "while certifying the accepted prompt snapshot",
    },
  ])(
    "rejects a missing fresh $phase watermark instead of assuming unchanged history",
    async ({ phase, expectedPosts, purpose }) => {
      const server = createLiveOnlyServer({
        omitWatermarkAt: phase,
        onPrompt(emit) {
          emitSuccessfulPrompt(emit, startCursor + 1, "inbox-own");
        },
      });
      const controller = new AbortController();
      const prompt = server.adapter.promptSession(
        "session-1",
        promptParts,
        controller.signal,
      );

      try {
        await expect(settleWithin(prompt, 1000)).rejects.toThrow(
          `history watermark is unavailable ${purpose}`,
        );
        expect(server.promptPostCount).toBe(expectedPosts);
        expect(server.logPayloadCount).toBe(0);
        if (phase === "pre-wait")
          expect(server.requestOrder).not.toContain("wait");
      } finally {
        controller.abort(new DOMException("test cleanup", "AbortError"));
        await settleWithin(
          prompt.catch(() => undefined),
          1000,
        );
      }
    },
  );

  it("attributes a scan across internal title-usage sequences omitted from the public stream", async () => {
    const server = createLiveOnlyServer({
      onPrompt(emit) {
        inboxLifecycle(startCursor + 1, "inbox-own").forEach(emit);
        // Title usage consumes +4 internally; only the ephemeral totals and title reach clients.
        emit({
          type: "session.usage.updated",
          data: {
            sessionID: "session-1",
            cost: 0,
            tokens: { input: 1298, output: 14 },
          },
        });
        emit({
          type: "session.renamed",
          seq: startCursor + 5,
          data: { sessionID: "session-1", title: "Planning the scan" },
        });
        emit({
          type: "session.step.started",
          seq: startCursor + 6,
          data: { sessionID: "session-1", assistantMessageID: "assistant-own" },
        });
        emit({
          type: "session.step.ended",
          seq: startCursor + 7,
          data: {
            sessionID: "session-1",
            assistantMessageID: "assistant-own",
            finish: "stop",
          },
        });
        emit({
          type: "session.execution.succeeded",
          seq: startCursor + 8,
          data: { sessionID: "session-1" },
        });
      },
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).resolves.toBe("live answer");
    expect(server.promptPostCount).toBe(1);
    expect(server.logPayloadCount).toBe(0);
  });

  it("keeps preflight coverage across hidden usage while an earlier prompt drains", async () => {
    const server = createLiveOnlyServer({
      onConnect(emit) {
        inboxLifecycle(startCursor + 1, "inbox-old").forEach(emit);
        emit({
          type: "session.renamed",
          seq: startCursor + 5,
          data: { sessionID: "session-1", title: "Previous turn" },
        });
      },
      onWait(emit) {
        emit({
          type: "session.execution.succeeded",
          seq: startCursor + 6,
          data: { sessionID: "session-1" },
        });
      },
      onPrompt(emit) {
        emitSuccessfulPrompt(emit, startCursor + 7, "inbox-own");
      },
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).resolves.toBe("live answer");
    expect(server.promptPostCount).toBe(1);
    expect(server.logPayloadCount).toBe(0);
  });

  it("rejects a durable lifecycle event without its envelope instead of treating it as hidden accounting", async () => {
    const server = createLiveOnlyServer({
      onPrompt(emit) {
        emit({
          type: "session.inbox.enqueued",
          seq: startCursor + 1,
          data: { sessionID: "session-1", inboxID: "inbox-own" },
        });
        emit({
          type: "session.execution.started",
          data: { sessionID: "session-1" },
        });
        emit({
          type: "session.inbox.delivered",
          seq: startCursor + 3,
          data: { sessionID: "session-1", inboxID: "inbox-own" },
        });
        emit({
          type: "session.execution.succeeded",
          seq: startCursor + 4,
          data: { sessionID: "session-1" },
        });
      },
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).rejects.toThrow("durable sequence gap");
    expect(server.promptPostCount).toBe(1);
  });

  it("uses contiguous live events through a positive watermark when a reused session has empty replay", async () => {
    const server = createLiveOnlyServer({
      onConnect(emit) {
        inboxLifecycle(startCursor + 1, "inbox-old").forEach(emit);
      },
      onWait(emit) {
        emit({
          type: "session.execution.succeeded",
          seq: startCursor + 4,
          data: { sessionID: "session-1" },
        });
      },
      onPrompt(emit) {
        emitSuccessfulPrompt(emit, startCursor + 5, "inbox-own");
      },
    });

    const historicalScan = await server.transport.readSessionLog("session-1");
    expect(historicalScan).toMatchObject({
      events: [],
      cursor: startCursor,
      coverageComplete: false,
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).resolves.toBe("live answer");

    expect(server.promptPostCount).toBe(1);
    expect(server.logPayloadCount).toBe(0);
    expect(server.currentWatermark).toBe(startCursor + 8);
    expect(server.requestOrder.indexOf("event")).toBeLessThan(
      server.requestOrder.indexOf("wait"),
    );
  });

  it("blocks a queued inbox observed before the idle baseline even when log replay is empty", async () => {
    const server = createLiveOnlyServer({
      onWait(emit, setPending) {
        setPending(["inbox-other"]);
        emit({
          type: "session.inbox.enqueued",
          seq: startCursor + 1,
          data: { sessionID: "session-1", inboxID: "inbox-other" },
        });
      },
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).rejects.toThrow();

    expect(server.promptPostCount).toBe(0);
    expect(server.requestOrder.indexOf("event")).toBeLessThan(
      server.requestOrder.indexOf("wait"),
    );
    const waitIndex = server.requestOrder.indexOf("wait");
    const pendingCheckAfterWait = server.requestOrder.findIndex(
      (item, index) => index > waitIndex && item.startsWith("inbox:"),
    );
    expect(pendingCheckAfterWait).toBeGreaterThan(waitIndex);
    expect(server.requestOrder).not.toContain("prompt");
  });

  it("uses a nonempty reserved historical prefix only as a boundary before continuous live coverage", async () => {
    const server = createLiveOnlyServer({
      historicalEvents: [
        {
          type: "session.inbox.enqueued",
          seq: 1,
          data: { sessionID: "session-1", inboxID: "inbox-old-1" },
        },
        {
          type: "session.inbox.enqueued",
          seq: 3,
          data: { sessionID: "session-1", inboxID: "inbox-old-2" },
        },
      ],
      onConnect(emit) {
        inboxLifecycle(startCursor + 1, "inbox-prior").forEach(emit);
      },
      onWait(emit) {
        emit({
          type: "session.execution.succeeded",
          seq: startCursor + 4,
          data: { sessionID: "session-1" },
        });
      },
      onPrompt(emit) {
        emitSuccessfulPrompt(emit, startCursor + 5, "inbox-own");
      },
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).resolves.toBe("live answer");

    expect(server.requestOrder).toContain("log:full");
    expect(server.requestOrder).toContain(`log:${startCursor}`);
    expect(server.promptPostCount).toBe(1);
  });

  it("refuses unmapped public activity after a nonempty reserved historical boundary", async () => {
    const server = createLiveOnlyServer({
      historicalEvents: [
        {
          type: "session.inbox.enqueued",
          seq: 1,
          data: { sessionID: "session-1", inboxID: "inbox-old-1" },
        },
        {
          type: "session.inbox.enqueued",
          seq: 3,
          data: { sessionID: "session-1", inboxID: "inbox-old-2" },
        },
      ],
      onConnect(emit) {
        emit({
          type: "session.unrecognized",
          seq: startCursor + 1,
          data: { sessionID: "session-1" },
        });
        emit({
          type: "session.inbox.enqueued",
          seq: startCursor + 2,
          data: { sessionID: "session-1", inboxID: "inbox-gap" },
        });
      },
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).rejects.toThrow();

    expect(server.promptPostCount).toBe(0);
    expect(server.requestOrder).toContain(`log:${startCursor}`);
    expect(server.requestOrder).toContain("event");
    expect(server.requestOrder).not.toContain("prompt");
  });

  it("rejects a malformed post-boundary durable event before posting a prompt", async () => {
    const server = createLiveOnlyServer({
      onConnect(emit) {
        emit({
          type: "session.inbox.enqueued",
          seq: startCursor + 1,
          data: { sessionID: "session-1" },
        });
      },
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).rejects.toThrow();

    expect(server.promptPostCount).toBe(0);
    expect(server.requestOrder).not.toContain("prompt");
  });

  it("rejects unmapped old history instead of treating it as a trusted boundary", async () => {
    const server = createLiveOnlyServer({
      historicalEvents: [
        {
          type: "session.unrecognized",
          seq: 1,
          data: { sessionID: "session-1" },
        },
      ],
    });

    await expect(
      server.adapter.promptSession("session-1", promptParts),
    ).rejects.toThrow();

    expect(server.promptPostCount).toBe(0);
    expect(server.requestOrder).not.toContain("event");
    expect(server.requestOrder).not.toContain("prompt");
  });

  it("settles caller cancellation while waiting for an empty-log live watermark", async () => {
    const server = createLiveOnlyServer({ stallAfterCursorLog: true });
    const controller = new AbortController();
    const prompt = server.adapter.promptSession(
      "session-1",
      promptParts,
      controller.signal,
    );

    await settleWithin(server.stalledLogOpened, 1000);
    controller.abort(new DOMException("caller cancelled", "AbortError"));

    await expect(settleWithin(prompt, 500)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(server.promptPostCount).toBe(0);
    expect(server.logSignalAborted).toBe(true);
    expect(server.eventSignalAborted).toBe(true);
  });
});
