import { describe, expect, it, vi } from 'vitest'
import { OpenCodeSDKAdapter } from '../adapter'
import type { OpenCodeInboxItem, OpenCodePendingInbox, OpenCodePromptRequest, OpenCodeTransport, OpenCodeTransportEventEnvelope, PromptDispatch } from '../transport'
import type { Message, StreamEvent } from '../types'
import { OpenCodeV1Transport, type OpenCodeV1Client } from '../v1Transport'
import { V2OpenCodeHttpError, V2OpenCodeTransport } from '../v2Transport'
import { markPromptNotSent, OpenCodePromptReceiptUnavailableError } from '../transport'
import { buildOpenCodeBlockedErrorDiagnostics } from '../blockedErrorDiagnostics'
import { isContinuableBlockedError } from '../sessionContinuation'
import { OPENCODE_PROVIDER_AUTH_FAILED, OPENCODE_PROVIDER_ERROR } from '@shared/errorCodes'

const realSetTimeout = globalThis.setTimeout.bind(globalThis)
const realClearTimeout = globalThis.clearTimeout.bind(globalThis)

async function settleWithin<T>(promise: Promise<T>, description: string, timeoutMs = 1_000): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = realSetTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), timeoutMs)
      }),
    ])
  } finally {
    if (timeout !== undefined) realClearTimeout(timeout)
  }
}

function message(id: string, content: string): Message {
  return {
    id,
    role: 'assistant',
    content,
    parts: [{ id: `${id}-part`, messageID: id, sessionID: 'session-1', type: 'text', text: content }],
  }
}

function v1Message(id: string, content: string) {
  return {
    info: { id, role: 'assistant', sessionID: 'session-1' },
    parts: [{ id: `${id}-part`, messageID: id, sessionID: 'session-1', type: 'text', text: content }],
  }
}

function createEventSource() {
  const queue: OpenCodeTransportEventEnvelope[] = []
  let failure: unknown
  let closed = false
  let wake: (() => void) | undefined

  return {
    push(...events: OpenCodeTransportEventEnvelope[]) {
      queue.push(...events)
      wake?.()
    },
    fail(error: unknown) {
      failure = error
      wake?.()
    },
    async *events(signal?: AbortSignal): AsyncGenerator<OpenCodeTransportEventEnvelope> {
      const onAbort = () => {
        closed = true
        wake?.()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        while (!closed && !signal?.aborted) {
          const next = queue.shift()
          if (next) {
            yield next
            continue
          }
          if (failure) throw failure
          await new Promise<void>(resolve => { wake = resolve })
          wake = undefined
        }
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
  }
}

function createV2Transport(overrides: Partial<OpenCodeTransport> = {}) {
  const source = createEventSource()
  let dispatched = false
  const baseline = [message('old-assistant', 'stale answer')]
  const transport = {
    protocol: 'v2' as const,
    createSession: vi.fn(),
    updateSession: vi.fn(async () => undefined),
    getSession: vi.fn(async () => ({ id: 'session-1', directory: '/worktree' })),
    listSessions: vi.fn(async () => []),
    getSessionMessages: vi.fn(async () => dispatched ? [ ...baseline, message('new-assistant', 'current answer') ] : baseline),
    subscribeToEvents: vi.fn(async (_sessionId, _directory, signal) => ({ events: source.events(signal), cursor: 50, coverageComplete: true })),
    waitForIdle: vi.fn(async () => undefined),
    readSessionLog: vi.fn(async (_sessionId, after?: number) => ({
      events: [],
      cursor: after ?? 50,
      coverageComplete: after !== undefined,
    })),
    listPendingInboxes: vi.fn(async () => []),
    getPendingPermissions: vi.fn(async () => []),
    dispatchPrompt: vi.fn(async () => {
      dispatched = true
      return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
    }),
    listPendingQuestions: vi.fn(async () => []),
    replyQuestion: vi.fn(async () => undefined),
    rejectQuestion: vi.fn(async () => undefined),
    replyPermission: vi.fn(async () => undefined),
    interruptSession: vi.fn(async () => true),
    checkHealth: vi.fn(async () => ({ available: true, protocol: 'v2' as const, models: [] })),
    ...overrides,
  } as unknown as OpenCodeTransport
  return { transport, source, markDispatched: () => { dispatched = true } }
}

function createV1Transport(overrides: Partial<OpenCodeTransport> = {}): OpenCodeTransport {
  return {
    ...createV2Transport().transport,
    protocol: 'v1' as const,
    getSessionMessages: vi.fn(async () => []),
    subscribeToEvents: vi.fn(async () => ({ events: (async function* () {})() })),
    dispatchPrompt: vi.fn(async () => ({ kind: 'completed' as const, message: message('assistant-1', '') })),
    ...overrides,
  } as unknown as OpenCodeTransport
}

function createAdapter(transport: OpenCodeTransport): OpenCodeSDKAdapter {
  return new OpenCodeSDKAdapter('http://127.0.0.1:4096', undefined, async () => transport)
}

const inboxEvent = (
  type: 'inbox_enqueued' | 'inbox_delivered',
  inboxID: string,
  cursor: number,
  item?: OpenCodeInboxItem,
  sessionId = 'session-1',
): OpenCodeTransportEventEnvelope => ({
  cursor,
  event: type === 'inbox_enqueued'
    ? { type, sessionId, inboxID, ...(item ? { item } : {}) }
    : { type, sessionId, inboxID },
})

const inboxChangedEvent = (inboxID: string, cursor: number): OpenCodeTransportEventEnvelope => ({
  cursor,
  event: { type: 'inbox_delivery_changed', sessionId: 'session-1', inboxID, delivery: 'steer' },
})

const executionEvent = (type: 'execution_started' | 'execution_terminal', cursor: number): OpenCodeTransportEventEnvelope => ({
  cursor,
  event: type === 'execution_started'
    ? { type, sessionId: 'session-1' }
    : { type, sessionId: 'session-1', outcome: 'succeeded' },
})

function shellCompletionItem(
  shellID: string,
  options: {
    jobID?: string
    type?: string
    delivery?: 'steer' | 'queue'
  } = {},
): OpenCodeInboxItem {
  return {
    type: options.type ?? 'synthetic',
    delivery: options.delivery ?? 'steer',
    shellCompletion: {
      shellID,
      jobID: options.jobID ?? shellID,
      state: 'completed',
    },
  }
}

function shellToolEvent(
  shellID: string,
  cursor: number,
  status: 'running' | 'completed' = 'running',
  includeShellID = true,
  tool: 'shell' | 'bash' = 'shell',
): OpenCodeTransportEventEnvelope {
  return {
    cursor,
    event: {
      type: 'tool',
      sessionId: 'session-1',
      messageId: 'root-assistant',
      partId: `shell-part-${shellID}`,
      tool,
      callId: `shell-call-${shellID}`,
      status,
      ...(includeShellID ? { metadata: { shellID } } : {}),
      complete: status === 'completed',
    },
  }
}

function runningShellMessage(
  shellID: string,
  options: {
    infoSessionID?: string
    partSessionID?: string
    metadata?: Record<string, unknown>
    tool?: 'shell' | 'bash'
  } = {},
): Message {
  const messageID = 'root-assistant'
  return {
    id: messageID,
    role: 'assistant',
    info: {
      id: messageID,
      role: 'assistant',
      sessionID: options.infoSessionID ?? 'session-1',
    },
    content: '',
    parts: [{
      id: `shell-part-${shellID}`,
      messageID,
      sessionID: options.partSessionID ?? 'session-1',
      type: 'tool',
      callID: `shell-call-${shellID}`,
      tool: options.tool ?? 'shell',
      state: {
        status: 'running',
        metadata: options.metadata ?? { status: 'running', shellID },
      },
    }],
  }
}

const idleStatusEvent = (cursor: number): OpenCodeTransportEventEnvelope => ({
  cursor,
  event: { type: 'session_status', sessionId: 'session-1', status: 'idle' },
})

function withCertifiedPrefix(events: OpenCodeTransportEventEnvelope[]): OpenCodeTransportEventEnvelope[] {
  const firstCursor = events[0]?.cursor
  if (firstCursor === undefined || !Number.isSafeInteger(firstCursor) || firstCursor <= 0) return events
  return [...Array.from({ length: firstCursor }, (_, cursor) => idleStatusEvent(cursor)), ...events]
}

describe('OpenCode adapter transport orchestration', () => {
  it('preserves a connection cause and identifies an idle-wait failure before dispatch', async () => {
    const cause = Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
    const fetchError = new TypeError('fetch failed', { cause })
    const { transport } = createV2Transport({
      waitForIdle: vi.fn(async () => { throw fetchError }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1', [{ type: 'text', content: 'prompt' }], undefined,
      { model: { providerID: 'provider', modelID: 'model' } },
    )).rejects.toMatchObject({
      cause: fetchError,
      blockedErrorDiagnostics: {
        kind: 'transport',
        modelId: 'provider/model',
        sessionId: 'session-1',
        operation: 'waiting for the session to become idle before sending the prompt',
        transportCode: 'ECONNRESET',
        causeMessage: 'socket closed',
        summary: expect.stringContaining('LoopTroop could not communicate with OpenCode while waiting for the session to become idle before sending the prompt'),
      },
    })
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it('does not claim whether a v1 prompt was accepted when its blocking request fails', async () => {
    const fetchError = new TypeError('fetch failed')
    const transport = createV1Transport({ dispatchPrompt: vi.fn(async () => { throw fetchError }) })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toMatchObject({
        cause: fetchError,
        blockedErrorDiagnostics: {
          kind: 'transport',
          operation: 'sending the prompt or waiting for its response',
          summary: expect.stringContaining('The exact connection cause was not reported.'),
        },
      })
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
  })

  it('keeps nested causes when accepted-prompt recovery cannot read session history', async () => {
    const fetchError = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
    })
    const { transport, source, markDispatched } = createV2Transport({
      readSessionLog: vi.fn(async (_id, after?: number) => {
        if (after === 53) throw fetchError
        return { events: [], cursor: after ?? 50, coverageComplete: after !== undefined }
      }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
        )
        source.fail(new Error('stream disconnected'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toMatchObject({
        cause: { cause: fetchError },
        blockedErrorDiagnostics: {
          operation: 'waiting for the accepted prompt to finish',
          transportCode: 'ECONNREFUSED',
          causeMessage: 'connection refused',
        },
      })
  })

  it('retains the original connection cause when creating a session fails', async () => {
    const fetchError = new TypeError('fetch failed', {
      cause: Object.assign(new Error('address lookup failed'), { code: 'ENOTFOUND' }),
    })
    const transport = createV1Transport({ createSession: vi.fn(async () => { throw fetchError }) })

    const error = await createAdapter(transport).createSession('/workspace').catch((failure: unknown) => failure)
    expect(error).toMatchObject({
      cause: fetchError,
      blockedErrorDiagnostics: {
        operation: 'creating an OpenCode session',
        transportCode: 'ENOTFOUND',
        causeMessage: 'address lookup failed',
      },
    })
    const outerDiagnostics = buildOpenCodeBlockedErrorDiagnostics({ error, modelId: 'winner/model' })
    expect(outerDiagnostics.diagnostics?.modelId).toBe('winner/model')
    expect(outerDiagnostics.diagnostics?.sessionId).toBeUndefined()
  })

  it.each([401, 403])('keeps a real session-create HTTP %s failure attributed to the OpenCode server', async (status) => {
    const transport = new V2OpenCodeTransport('http://127.0.0.1:4096', {
      fetch: vi.fn(async () => new Response(JSON.stringify({ message: 'Configured server password rejected' }), {
        status, headers: { 'content-type': 'application/json' },
      })),
    })

    const error = await createAdapter(transport).createSession('/workspace').catch((failure: unknown) => failure)
    const result = buildOpenCodeBlockedErrorDiagnostics({ error: new Error('Coding could not start', { cause: error }), modelId: 'openai/model-a' })

    expect(result.errorCodes).toEqual([])
    expect(result.diagnostics).toMatchObject({ kind: 'opencode_session', source: 'opencode', statusCode: status, operation: 'creating an OpenCode session', modelId: 'openai/model-a' })
    expect(result.diagnostics?.providerId).toBeUndefined()
    expect(result.diagnostics?.providerModelId).toBeUndefined()
  })

  it('keeps HTTP failures during prompt dispatch attributed to the OpenCode server', async () => {
    const failure = new V2OpenCodeHttpError(401, { message: 'Configured server password rejected' }, 'opencode_server')
    const { transport } = createV2Transport({ dispatchPrompt: vi.fn(async () => { throw failure }) })

    const error = await createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }], undefined, { modelRef: 'openai/model-a' })
      .catch((failure: unknown) => failure)
    const result = buildOpenCodeBlockedErrorDiagnostics({ error })

    expect(result.errorCodes).toEqual([])
    expect(result.diagnostics).toMatchObject({ kind: 'opencode_session', source: 'opencode', statusCode: 401, sessionId: 'session-1', modelId: 'openai/model-a' })
    expect(result.diagnostics?.providerId).toBeUndefined()
  })

  it.each([
    { status: 401, body: { error: { name: 'ProviderAuthError', message: 'Invalid API key provided for provider anthropic' } }, code: OPENCODE_PROVIDER_AUTH_FAILED, continuable: false },
    { status: 403, body: { error: { type: 'authentication_error', message: 'Provider credentials rejected' } }, code: OPENCODE_PROVIDER_AUTH_FAILED, continuable: false },
    { status: 402, body: { error: { type: 'billing_error', message: 'Payment required' } }, code: OPENCODE_PROVIDER_ERROR, continuable: true },
    { status: 429, body: { error: { type: 'rate_limit_error', message: 'Rate limit exceeded' } }, code: OPENCODE_PROVIDER_ERROR, continuable: true },
  ])('retains provider classification through the actual v2 prompt HTTP $status response and adapter wrapper', async ({ status, body, code, continuable }) => {
    const httpTransport = new V2OpenCodeTransport('http://127.0.0.1:4096', {
      fetch: vi.fn(async (input) => {
        const url = input instanceof Request ? new URL(input.url) : new URL(String(input))
        return url.pathname.endsWith('/prompt')
          ? new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
          : new Response(null, { status: 204 })
      }),
    })
    const { transport } = createV2Transport({ dispatchPrompt: (request, signal) => httpTransport.dispatchPrompt(request, signal) })
    const error = await createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }], undefined, { modelRef: 'anthropic/model-a' })
      .catch((failure: unknown) => failure)
    const result = buildOpenCodeBlockedErrorDiagnostics({ error })

    expect(result.errorCodes).toEqual([code])
    expect(result.diagnostics).toMatchObject({ kind: 'opencode_provider', source: 'provider', statusCode: status, providerId: 'anthropic', modelId: 'anthropic/model-a', sessionId: 'session-1' })
    expect(result.diagnostics?.responseBodyPreview).toBeDefined()
    expect(isContinuableBlockedError(result)).toBe(continuable)
  })

  it.each([401, 403])('keeps an ambiguous prompt HTTP %s rejection neutral and Retry-only', async (status) => {
    const httpTransport = new V2OpenCodeTransport('http://127.0.0.1:4096', {
      fetch: vi.fn(async (input) => {
        const url = input instanceof Request ? new URL(input.url) : new URL(String(input))
        return url.pathname.endsWith('/prompt')
          ? new Response(status === 401 ? 'Unauthorized' : 'Forbidden', { status })
          : new Response(null, { status: 204 })
      }),
    })
    const { transport } = createV2Transport({ dispatchPrompt: (request, signal) => httpTransport.dispatchPrompt(request, signal) })
    const error = await createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }], undefined, { modelRef: 'openai/model-a' })
      .catch((failure: unknown) => failure)
    const result = buildOpenCodeBlockedErrorDiagnostics({ error })

    expect(result.errorCodes).toEqual([])
    expect(result.diagnostics).toMatchObject({ kind: 'runtime', statusCode: status, modelId: 'openai/model-a', sessionId: 'session-1', responseBodyPreview: status === 401 ? 'Unauthorized' : 'Forbidden' })
    expect(result.diagnostics?.providerId).toBeUndefined()
    expect(result.diagnostics?.providerModelId).toBeUndefined()
    expect(isContinuableBlockedError(result)).toBe(false)
  })

  it('keeps pre-prompt HTTP idle-wait failures attributed to the server without a transport marker', async () => {
    const { transport } = createV2Transport({ waitForIdle: vi.fn(async () => { throw Object.assign(new Error('OpenCode idle check failed with HTTP 401'), { statusCode: 401 }) }) })

    const error = await createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }], undefined, { modelRef: 'openai/model-a' })
      .catch((failure: unknown) => failure)
    const result = buildOpenCodeBlockedErrorDiagnostics({ error })

    expect(result.errorCodes).toEqual([])
    expect(result.diagnostics).toMatchObject({ kind: 'opencode_session', source: 'opencode', operation: 'waiting for the session to become idle before sending the prompt', statusCode: 401 })
    expect(result.diagnostics?.providerId).toBeUndefined()
  })

  it('accepts a stock v2 live turn through the HTTP transport when post-snapshot history is empty', async () => {
    const encoder = new TextEncoder()
    let eventController: ReadableStreamDefaultController<Uint8Array> | undefined
    let promptPosted = false
    let promptPostCount = 0
    const eventSignals: AbortSignal[] = []
    const logCursors: Array<string | null> = []
    const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
    })
    const emptyResponse = () => new Response(null, { status: 204 })
    const sseResponse = (events: unknown[]) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        controller.close()
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
    const fetcher: typeof fetch = async (input, init = {}) => {
      const url = input instanceof Request ? new URL(input.url) : new URL(String(input))
      const method = init.method ?? (input instanceof Request ? input.method : 'GET')
      if (method === 'GET' && url.pathname === '/api/session' && url.searchParams.get('parentID') === 'session-1')
        return jsonResponse({ data: [], cursor: {} })
      if (url.pathname === '/api/session/session-1') {
        return jsonResponse({ data: { id: 'session-1', location: { directory: '/workspace' } } })
      }
      if (url.pathname === '/api/session/session-1/inbox') return jsonResponse({ data: [] })
      if (url.pathname.endsWith('/wait')) return emptyResponse()
      if (url.pathname === '/api/event') {
        if (init.signal) eventSignals.push(init.signal)
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            eventController = controller
            controller.enqueue(encoder.encode('data: {"type":"server.connected"}\n\n'))
          },
        }), { headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.pathname.endsWith('/log')) {
        logCursors.push(url.searchParams.get('after'))
        const seq = Number(url.searchParams.get('after') ?? 40)
        return sseResponse([{ type: 'log.synced', aggregateID: 'session-1', seq }])
      }
      if (url.pathname === '/api/session/session-1/message') {
        return jsonResponse({ data: promptPosted ? [{
          id: 'assistant-own',
          type: 'assistant',
          sessionID: 'session-1',
          content: [{ type: 'text', text: 'real v2 answer' }],
          finish: 'stop',
        }] : [] })
      }
      if (url.pathname.endsWith('/instructions/entries/looptroop')) return emptyResponse()
      if (url.pathname === '/api/session/session-1/children') return jsonResponse({ data: [] })
      if (url.pathname === '/api/session/session-1/prompt') {
        promptPosted = true
        promptPostCount += 1
        const events = [
          ['session.inbox.enqueued', 41, { sessionID: 'session-1', inboxID: 'inbox-own' }],
          ['session.execution.started', 42, { sessionID: 'session-1' }],
          ['session.inbox.delivered', 43, { sessionID: 'session-1', inboxID: 'inbox-own' }],
          ['session.execution.succeeded', 44, { sessionID: 'session-1' }],
        ] as const
        for (const [type, seq, data] of events) {
          eventController?.enqueue(encoder.encode(`data: ${JSON.stringify({
            type,
            data,
            durable: { aggregateID: 'session-1', seq },
          })}\n\n`))
        }
        return jsonResponse({ data: { id: 'inbox-own', sessionID: 'session-1' } })
      }
      throw new Error(`Unexpected ${init.method ?? 'GET'} ${url}`)
    }
    const transport = new V2OpenCodeTransport('http://127.0.0.1:4096', { fetch: fetcher })
    const adapter = createAdapter(transport)

    await expect(adapter.promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('real v2 answer')
    expect(promptPostCount).toBe(1)
    expect(logCursors).toEqual([null, '40', '40', '40', '40', '40', '44'])
    expect(eventSignals).toHaveLength(1)
    expect(eventSignals[0]?.aborted).toBe(true)
  })

  it('accepts a normally observed v2 turn when the empty log watermark has no gap', async () => {
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
    expect(transport.readSessionLog).toHaveBeenCalledWith('session-1', 54, undefined)
  })

  it('accepts a shell completion delivered during its root execution using the earlier shell-ID progress event', async () => {
    const shellID = 'shell-background-1'
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51, { type: 'user', delivery: 'steer' }),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          shellToolEvent(shellID, 54),
          shellToolEvent(shellID, 55, 'completed', false),
          inboxEvent('inbox_enqueued', 'inbox-shell', 56, shellCompletionItem(shellID)),
          inboxEvent('inbox_delivered', 'inbox-shell', 57),
          executionEvent('execution_terminal', 58),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
  })

  it('lets one terminal complete multiple owned shell notifications from the same root execution', async () => {
    const shellIDs = ['shell-background-a', 'shell-background-b']
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          shellToolEvent(shellIDs[0]!, 54),
          shellToolEvent(shellIDs[1]!, 55),
          inboxEvent('inbox_enqueued', 'inbox-shell-a', 56, shellCompletionItem(shellIDs[0]!)),
          inboxEvent('inbox_enqueued', 'inbox-shell-b', 57, shellCompletionItem(shellIDs[1]!)),
          inboxEvent('inbox_delivered', 'inbox-shell-a', 58),
          inboxEvent('inbox_delivered', 'inbox-shell-b', 59),
          executionEvent('execution_terminal', 60),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
  })

  it.each([
    { label: 'running-status metadata', shellID: 'shell-continue-status', metadata: { status: 'running', shellID: 'shell-continue-status' } },
    { label: 'shell-ID-only progress metadata', shellID: 'shell-continue-progress', metadata: { shellID: 'shell-continue-progress' } },
    { label: 'bash alias metadata', shellID: 'shell-continue-bash', metadata: { status: 'running', shellID: 'shell-continue-bash' }, tool: 'bash' as const },
  ])('continues when a pending shell notification matches the root tool part with $label', async ({ shellID, metadata, tool }) => {
    let dispatched = false
    const rootMessage = runningShellMessage(shellID, { metadata, tool })
    const pendingShell: OpenCodePendingInbox = {
      id: 'inbox-shell-pending',
      sessionID: 'session-1',
      item: shellCompletionItem(shellID),
    }
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => dispatched
        ? [rootMessage, message('continued-assistant', 'current answer')]
        : [rootMessage]),
      listPendingInboxes: vi.fn(async () => [pendingShell]),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51, { type: 'user', delivery: 'steer' }),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', pendingShell.id, 53),
          inboxEvent('inbox_delivered', 'inbox-own', 54),
          executionEvent('execution_terminal', 55),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'continue' }]))
      .resolves.toBe('current answer')
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
  })

  it.each([
    { label: 'one consumed notice', notificationIDs: ['delivered-notice'] },
    { label: 'conflicting consumed notices', notificationIDs: ['delivered-notice', 'duplicate-notice'] },
  ])('rejects a new pending notification for a shell job with $label', async ({ notificationIDs }) => {
    const shellID = 'shell-already-consumed'
    const baseline: Message[] = [
      runningShellMessage(shellID),
      ...notificationIDs.map((id): Message => ({
        id,
        role: 'system',
        info: {
          id,
          sessionID: 'session-1',
          role: 'system',
          metadata: { source: 'shell', shellID, jobID: shellID, state: 'completed' },
        },
        parts: [],
      })),
    ]
    const pending: OpenCodePendingInbox = {
      id: 'new-notification',
      sessionID: 'session-1',
      item: shellCompletionItem(shellID),
    }
    const { transport } = createV2Transport({
      getSessionMessages: vi.fn(async () => baseline),
      listPendingInboxes: vi.fn(async () => [pending]),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'continue' }]))
      .rejects.toThrow(/background shell/)
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'the root message belongs to another session',
      baseline: runningShellMessage('shell-pending-foreign-message', { infoSessionID: 'session-other' }),
      pending: [{ id: 'inbox-shell-pending', sessionID: 'session-1', item: shellCompletionItem('shell-pending-foreign-message') }],
    },
    {
      label: 'the root tool part has no session identity',
      baseline: runningShellMessage('shell-pending-foreign-part', { partSessionID: 'session-other' }),
      pending: [{ id: 'inbox-shell-pending', sessionID: 'session-1', item: shellCompletionItem('shell-pending-foreign-part') }],
    },
    {
      label: 'the pending inbox belongs to another session',
      baseline: runningShellMessage('shell-pending-session'),
      pending: [{ id: 'inbox-shell-pending', sessionID: 'session-other', item: shellCompletionItem('shell-pending-session') }],
    },
    {
      label: 'the pending shell item has incomplete job identity',
      baseline: runningShellMessage('shell-pending-partial'),
      pending: [{ id: 'inbox-shell-pending', sessionID: 'session-1', item: shellCompletionItem('shell-pending-partial', { jobID: '' }) }],
    },
    {
      label: 'a user inbox is mixed with a valid shell notification',
      baseline: runningShellMessage('shell-pending-mixed'),
      pending: [
        { id: 'inbox-shell-pending', sessionID: 'session-1', item: shellCompletionItem('shell-pending-mixed') },
        { id: 'inbox-user', sessionID: 'session-1', item: { type: 'user', delivery: 'steer' } },
      ],
    },
  ] satisfies Array<{ label: string; baseline: Message; pending: OpenCodePendingInbox[] }>)('refuses to dispatch with pending work when $label', async ({ baseline, pending }) => {
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => [baseline]),
      listPendingInboxes: vi.fn(async () => pending),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'continue' }]))
      .rejects.toThrow()
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'a user inbox', item: { type: 'user', delivery: 'steer' } },
    { label: 'a user shell notice without a job identity', item: { type: 'synthetic', delivery: 'steer' } },
    { label: 'an unknown synthetic shell job', item: shellCompletionItem('shell-unknown') },
    { label: 'partial shell identity', item: shellCompletionItem('shell-known', { jobID: '' }) },
    { label: 'a queued shell item', item: shellCompletionItem('shell-known', { delivery: 'queue' }) },
  ] satisfies Array<{ label: string; item: OpenCodeInboxItem }>)('still rejects $label after observing a native shell tool', async ({ item }) => {
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          shellToolEvent('shell-known', 53),
          inboxEvent('inbox_enqueued', 'inbox-external', 54, item),
          inboxEvent('inbox_delivered', 'inbox-own', 55),
          inboxEvent('inbox_delivered', 'inbox-external', 56),
          executionEvent('execution_terminal', 57),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('Another prompt entered the OpenCode session during result attribution')
  })

  it('rejects an owned shell notification whose delivery mode changes during the execution', async () => {
    const shellID = 'shell-delivery-change'
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          shellToolEvent(shellID, 53),
          inboxEvent('inbox_enqueued', 'inbox-shell', 54, shellCompletionItem(shellID)),
          {
            cursor: 55,
            event: { type: 'inbox_delivery_changed', sessionId: 'session-1', inboxID: 'inbox-shell', delivery: 'queue' },
          },
          inboxEvent('inbox_delivered', 'inbox-own', 56),
          inboxEvent('inbox_delivered', 'inbox-shell', 57),
          executionEvent('execution_terminal', 58),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('changed the delivery mode')
  })

  it('rejects cancellation of an owned shell completion inbox', async () => {
    const shellID = 'shell-cancelled'
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          shellToolEvent(shellID, 53),
          inboxEvent('inbox_enqueued', 'inbox-shell', 54, shellCompletionItem(shellID)),
          {
            cursor: 55,
            event: { type: 'inbox_cancelled', sessionId: 'session-1', inboxID: 'inbox-shell' },
          },
          inboxEvent('inbox_delivered', 'inbox-own', 56),
          executionEvent('execution_terminal', 57),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow()
  })

  it('rejects multiple inboxes claiming completion for the same shell job', async () => {
    const shellID = 'shell-duplicate'
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          shellToolEvent(shellID, 53),
          inboxEvent('inbox_enqueued', 'inbox-shell-a', 54, shellCompletionItem(shellID)),
          inboxEvent('inbox_enqueued', 'inbox-shell-b', 55, shellCompletionItem(shellID)),
          inboxEvent('inbox_delivered', 'inbox-own', 56),
          inboxEvent('inbox_delivered', 'inbox-shell-a', 57),
          inboxEvent('inbox_delivered', 'inbox-shell-b', 58),
          executionEvent('execution_terminal', 59),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('more than one inbox')
  })

  it('accepts the existing receipt enqueue, delivery, execution-start, terminal order', async () => {
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          inboxEvent('inbox_delivered', 'inbox-own', 52),
          executionEvent('execution_started', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
  })

  it('completes a prompt receipt steered into an execution already handling its owned shell notification', async () => {
    const shellID = 'shell-existing-execution'
    let dispatched = false
    const rootMessage = runningShellMessage(shellID)
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => dispatched ? [rootMessage, message('new-assistant', 'current answer')] : [rootMessage]),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-shell', 51, shellCompletionItem(shellID)),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_enqueued', 'inbox-own', 53, { type: 'user', delivery: 'steer' }),
          inboxEvent('inbox_delivered', 'inbox-own', 54),
          inboxEvent('inbox_delivered', 'inbox-shell', 55),
          executionEvent('execution_terminal', 56),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'continue' }]))
      .resolves.toBe('current answer')
  })

  it('recognizes a bash provider tool event as owned shell progress', async () => {
    const shellID = 'shell-bash-progress'
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          shellToolEvent(shellID, 54, 'running', true, 'bash'),
          inboxEvent('inbox_enqueued', 'inbox-shell', 55, shellCompletionItem(shellID)),
          inboxEvent('inbox_delivered', 'inbox-shell', 56),
          executionEvent('execution_terminal', 57),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
  })

  it('reconciles a shell notification when its tool metadata arrives only in the post-terminal snapshot', async () => {
    const shellID = 'shell-late-metadata'
    let dispatched = false
    const rootMessage = runningShellMessage(shellID)
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => dispatched
        ? [rootMessage, message('new-assistant', 'current answer')]
        : [message('old-assistant', 'stale answer')]),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          inboxEvent('inbox_enqueued', 'inbox-shell', 54, shellCompletionItem(shellID)),
          inboxEvent('inbox_delivered', 'inbox-shell', 55),
          executionEvent('execution_terminal', 56),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
  })

  it('keeps a proved shell completion that arrived before the message baseline out of the competitor set', async () => {
    const shellID = 'shell-before-baseline'
    let idleWaits = 0
    let dispatched = false
    let markShellEnqueued: (() => void) | undefined
    let markShellCompleted: (() => void) | undefined
    const shellEnqueued = new Promise<void>(resolve => { markShellEnqueued = resolve })
    const shellCompleted = new Promise<void>(resolve => { markShellCompleted = resolve })
    const rootMessage = runningShellMessage(shellID)
    const { transport, source, markDispatched } = createV2Transport({
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, _safetyMs, afterCursor) => {
        const events = source.events(signal)
        return {
          events: (async function* () {
            for await (const envelope of events) {
              yield envelope
              if (envelope.cursor === 51) markShellEnqueued?.()
              if (envelope.cursor === 54) markShellCompleted?.()
            }
          })(),
          cursor: afterCursor,
          coverageComplete: true,
        }
      }),
      waitForIdle: vi.fn(async () => {
        idleWaits += 1
        if (idleWaits === 1) {
          source.push(inboxEvent('inbox_enqueued', 'inbox-shell', 51, shellCompletionItem(shellID)))
          await settleWithin(shellEnqueued, 'shell inbox enqueue')
        } else if (idleWaits === 2) {
          source.push(
            executionEvent('execution_started', 52),
            inboxEvent('inbox_delivered', 'inbox-shell', 53),
            executionEvent('execution_terminal', 54),
          )
          await settleWithin(shellCompleted, 'shell execution completion')
        }
      }),
      getSessionMessages: vi.fn(async () => dispatched
        ? [rootMessage, message('continued-assistant', 'current answer')]
        : [rootMessage]),
      listPendingInboxes: vi.fn(async () => []),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 55),
          executionEvent('execution_started', 56),
          inboxEvent('inbox_delivered', 'inbox-own', 57),
          executionEvent('execution_terminal', 58),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'continue' }]))
      .resolves.toBe('current answer')
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
  })

  it('opens and consumes v2 coverage from the original cursor before waiting idle', async () => {
    const { transport, source, markDispatched } = createV2Transport()
    const order: string[] = []
    vi.mocked(transport.readSessionLog).mockImplementation(async (_sessionId, after) => {
      if (after === undefined) {
        order.push('cursor')
        return { events: [], cursor: 50, coverageComplete: true }
      }
      order.push(`history:${after}`)
      return { events: [], cursor: after, coverageComplete: true }
    })
    vi.mocked(transport.waitForIdle).mockImplementation(async () => { order.push('idle') })
    vi.mocked(transport.subscribeToEvents).mockImplementation(async (_sessionId, _directory, signal, _safetyMs, afterCursor) => {
      order.push(`subscribe:${afterCursor}`)
      return { events: source.events(signal), cursor: afterCursor, coverageComplete: true }
    })
    vi.mocked(transport.dispatchPrompt).mockImplementation(async () => {
      order.push('dispatch')
      markDispatched()
      source.push(
        inboxEvent('inbox_enqueued', 'inbox-own', 51),
        executionEvent('execution_started', 52),
        inboxEvent('inbox_delivered', 'inbox-own', 53),
        executionEvent('execution_terminal', 54),
      )
      return { kind: 'accepted', receipt: { inboxID: 'inbox-own' } }
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')

    expect(order.slice(0, 6)).toEqual(['cursor', 'subscribe:50', 'history:50', 'idle', 'history:50', 'idle'])
    expect(order.filter(entry => entry === 'history:50')).toHaveLength(4)
    expect(order.indexOf('dispatch')).toBeGreaterThan(order.indexOf('idle'))
    expect(order).toContain('dispatch')
  })

  it('keeps a queued competitor after an earlier unrelated terminal across the idle boundary', async () => {
    const completedPriorTurn = withCertifiedPrefix([
      inboxEvent('inbox_enqueued', 'inbox-prior', 47),
      executionEvent('execution_started', 48),
      inboxEvent('inbox_delivered', 'inbox-prior', 49),
      executionEvent('execution_terminal', 50),
    ])
    const externalInbox = inboxEvent('inbox_enqueued', 'inbox-external', 51)
    let idleWaits = 0
    const { transport, source } = createV2Transport({
      waitForIdle: vi.fn(async () => {
        idleWaits += 1
        if (idleWaits === 2) source.push(externalInbox)
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: completedPriorTurn, cursor: 50, coverageComplete: true }
        return { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('Another OpenCode inbox remains uncompleted after the prior turn')
    expect(transport.waitForIdle).toHaveBeenCalledTimes(2)
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it('ignores an unresolved prior inbox contained in the verified idle baseline', async () => {
    const drainedMultipleInboxes = withCertifiedPrefix([
      inboxEvent('inbox_enqueued', 'inbox-first', 47),
      executionEvent('execution_started', 48),
      inboxEvent('inbox_delivered', 'inbox-first', 49),
      inboxEvent('inbox_enqueued', 'inbox-steered', 50),
      inboxEvent('inbox_delivered', 'inbox-steered', 51),
      executionEvent('execution_terminal', 52),
    ])
    const { transport, source, markDispatched } = createV2Transport({
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal) => ({
        events: source.events(signal), cursor: 52, coverageComplete: true,
      })),
      readSessionLog: vi.fn(async (_sessionId, after) => after === undefined
        ? { events: drainedMultipleInboxes, cursor: 52, coverageComplete: true }
        : { events: [], cursor: after ?? 52, coverageComplete: true }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 53),
          executionEvent('execution_started', 54),
          inboxEvent('inbox_delivered', 'inbox-own', 55),
          executionEvent('execution_terminal', 56),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
  })

  it('rejects activity to an old inbox after the verified idle baseline', async () => {
    const oldTurn = withCertifiedPrefix([
      inboxEvent('inbox_enqueued', 'inbox-old', 47),
      executionEvent('execution_started', 48),
      inboxEvent('inbox_delivered', 'inbox-old', 49),
      executionEvent('execution_terminal', 50),
    ])
    const activity = inboxChangedEvent('inbox-old', 51)
    let idleWaits = 0
    const { transport, source } = createV2Transport({
      readSessionLog: vi.fn(async (_sessionId, after) => after === undefined
        ? { events: oldTurn, cursor: 50, coverageComplete: true }
        : idleWaits < 2
          ? { events: [], cursor: after ?? 50, coverageComplete: true }
          : { events: after! < activity.cursor! ? [activity] : [], cursor: Math.max(after!, activity.cursor!), coverageComplete: true }),
      waitForIdle: vi.fn(async () => {
        idleWaits += 1
        if (idleWaits === 2) source.push(activity)
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('Another OpenCode inbox remains uncompleted after the prior turn')
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it('rejects a new competing inbox even when its execution finishes before dispatch', async () => {
    const oldTurn = withCertifiedPrefix([
      inboxEvent('inbox_enqueued', 'inbox-old', 47),
      executionEvent('execution_started', 48),
      inboxEvent('inbox_delivered', 'inbox-old', 49),
      executionEvent('execution_terminal', 50),
    ])
    const competitor = [
      inboxEvent('inbox_enqueued', 'inbox-competitor', 51),
      executionEvent('execution_started', 52),
      inboxEvent('inbox_delivered', 'inbox-competitor', 53),
      executionEvent('execution_terminal', 54),
    ]
    let idleWaits = 0
    const { transport, source } = createV2Transport({
      readSessionLog: vi.fn(async (_sessionId, after) => after === undefined
        ? { events: oldTurn, cursor: 50, coverageComplete: true }
        : { events: [], cursor: after ?? 50, coverageComplete: true }),
      waitForIdle: vi.fn(async () => {
        idleWaits += 1
        if (idleWaits === 2) source.push(...competitor)
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('Another OpenCode inbox remains uncompleted after the prior turn')
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it('rejects execution that starts between the first idle wait and watermark and finishes during the second wait', async () => {
    const workBeforeWatermark = [
      inboxEvent('inbox_enqueued', 'inbox-racing', 51),
      executionEvent('execution_started', 52),
      inboxEvent('inbox_delivered', 'inbox-racing', 53),
    ]
    const terminal = executionEvent('execution_terminal', 54)
    let logReads = 0
    let idleWaits = 0
    const { transport, source } = createV2Transport({
      readSessionLog: vi.fn(async (_sessionId, after) => {
        logReads += 1
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: true }
        if (logReads === 3) {
          source.push(...workBeforeWatermark)
          return { events: workBeforeWatermark, cursor: 53, coverageComplete: true }
        }
        if (after === 53) return { events: [terminal], cursor: 54, coverageComplete: true }
        return { events: [], cursor: after, coverageComplete: true }
      }),
      waitForIdle: vi.fn(async () => {
        idleWaits += 1
        if (idleWaits === 2) source.push(terminal)
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('execution terminal without its inbox lifecycle')
    expect(transport.waitForIdle).toHaveBeenCalledTimes(2)
    expect(transport.listPendingInboxes).toHaveBeenCalledTimes(2)
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it('allows a proven completed old turn to form the new prompt baseline', async () => {
    const completedOldTurn = withCertifiedPrefix([
      inboxEvent('inbox_enqueued', 'inbox-old', 47),
      executionEvent('execution_started', 48),
      inboxEvent('inbox_delivered', 'inbox-old', 49),
      executionEvent('execution_terminal', 50),
    ])
    const { transport, source, markDispatched } = createV2Transport({
      readSessionLog: vi.fn(async (_sessionId, after) => after === undefined
        ? { events: completedOldTurn, cursor: 50, coverageComplete: true }
        : { events: [], cursor: after, coverageComplete: true }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
  })

  it('ignores a pre-baseline orphan execution restart when attributing the new prompt', async () => {
    const interruptedHistory = withCertifiedPrefix([
      executionEvent('execution_started', 46),
      inboxEvent('inbox_enqueued', 'inbox-orphan', 47),
      inboxEvent('inbox_delivered', 'inbox-orphan', 48),
      executionEvent('execution_started', 49),
      executionEvent('execution_terminal', 50),
    ])
    const { transport, source, markDispatched } = createV2Transport({
      readSessionLog: vi.fn(async (_sessionId, after) => after === undefined
        ? { events: interruptedHistory, cursor: 50, coverageComplete: true }
        : { events: [], cursor: after, coverageComplete: true }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
  })

  it('does not continue or approve a v2 prompt whose POST has no verifiable receipt', async () => {
    const { transport, source } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        source.push({ event: {
          type: 'permission',
          sessionId: 'session-1',
          action: 'asked',
          permissionId: 'permission-after-uncertain-post',
          permission: 'read',
        } })
        throw new OpenCodePromptReceiptUnavailableError('session-1')
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      { autoApprovePermissions: true },
    )).rejects.toMatchObject({
      name: 'OpenCodePromptReceiptUnavailableError',
      blockedErrorDiagnostics: { kind: 'runtime', summary: expect.stringContaining('did not confirm that it received the prompt') },
    })
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
    expect(transport.replyPermission).not.toHaveBeenCalled()
  })

  it('replies to a descendant permission in that child session and applies unknown-cwd guard state', async () => {
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          {
            event: {
              type: 'permission',
              sessionId: 'child-session',
              action: 'asked',
              permissionId: 'child-permission',
              permission: 'bash',
              patterns: ['rm -rf tickets'],
              permissionDirectory: '/worktree/child',
              permissionDirectoryUnverified: true,
            },
          },
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      {
        permission: [{ permission: 'bash', pattern: '*', action: 'ask' }],
        permissionGuard: true,
        autoApprovePermissions: true,
      },
    )).resolves.toBe('current answer')

    expect(transport.replyPermission).toHaveBeenCalledOnce()
    expect(transport.replyPermission).toHaveBeenCalledWith(
      'child-session',
      'child-permission',
      'reject',
      '/worktree/child',
      undefined,
      expect.stringContaining('working directory cannot be verified'),
    )
  })

  it('replies to a certified owned-continuation permission before the preflight idle wait returns', async () => {
    const shellID = 'shell-preflight-permission'
    const pendingShell: OpenCodePendingInbox = {
      id: 'inbox-shell-pending',
      sessionID: 'session-1',
      item: shellCompletionItem(shellID),
    }
    let dispatched = false
    let idleWaits = 0
    let pendingInboxReads = 0
    let resolvePermissionReply: (() => void) | undefined
    const permissionReplied = new Promise<void>(resolve => { resolvePermissionReply = resolve })
    const order: string[] = []
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => [
        runningShellMessage(shellID),
        ...(dispatched ? [message('new-assistant', 'current answer')] : []),
      ]),
      listPendingInboxes: vi.fn(async () => pendingInboxReads++ === 0 ? [pendingShell] : []),
      waitForIdle: vi.fn(async () => {
        idleWaits += 1
        order.push(`idle:${idleWaits}`)
        if (idleWaits === 1) {
          source.push(
            inboxEvent('inbox_delivered', pendingShell.id, 51),
            executionEvent('execution_started', 52),
            {
              cursor: 53,
              event: {
                type: 'permission',
                sessionId: 'session-1',
                action: 'asked',
                permissionId: 'preflight-owned-permission',
                permission: 'read',
              },
            },
          )
          await settleWithin(permissionReplied, 'the owned preflight permission reply', 500)
          source.push(executionEvent('execution_terminal', 54))
        }
      }),
      replyPermission: vi.fn(async () => {
        order.push('permission')
        resolvePermissionReply?.()
      }),
      readSessionLog: vi.fn(async (_sessionId, after?: number) => {
        const cursor = after ?? 50
        return { events: [], cursor: cursor === 50 && idleWaits > 0 ? 54 : cursor, coverageComplete: after !== undefined }
      }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        order.push('dispatch')
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 55),
          executionEvent('execution_started', 56),
          inboxEvent('inbox_delivered', 'inbox-own', 57),
          executionEvent('execution_terminal', 58),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'continue' }],
      undefined,
      { autoApprovePermissions: true },
    )).resolves.toBe('current answer')
    expect(transport.replyPermission).toHaveBeenCalledWith('session-1', 'preflight-owned-permission', 'once', '/worktree', undefined)
    expect(order.indexOf('permission')).toBeLessThan(order.indexOf('dispatch'))
  })

  it('reports a failed preflight permission reply without waiting for idle or dispatching a new prompt', async () => {
    const shellID = 'shell-preflight-refusal'
    const controller = new AbortController()
    let waits = 0
    const { transport, source } = createV2Transport({
      getSessionMessages: vi.fn(async () => [runningShellMessage(shellID)]),
      listPendingInboxes: vi.fn(async () => [{ id: 'owned', sessionID: 'session-1', item: shellCompletionItem(shellID) }]),
      waitForIdle: vi.fn(async (_id, _directory, signal) => {
        if (++waits === 1) source.push(
          executionEvent('execution_started', 51), inboxEvent('inbox_delivered', 'owned', 52),
          { cursor: 53, event: { type: 'permission', sessionId: 'session-1', action: 'asked', permissionId: 'refused', permission: 'read' } },
        )
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }),
      replyPermission: vi.fn(async () => { throw new Error('permission reply rejected') }),
    })
    await expect(settleWithin(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'continue' }], controller.signal, { autoApprovePermissions: true }), 'preflight permission failure'))
      .rejects.toThrow('permission reply rejected')
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
    expect(transport.interruptSession).toHaveBeenCalled()
    expect(vi.mocked(transport.waitForIdle).mock.calls[0]?.[2]?.aborted).toBe(true)
    expect(controller.signal.aborted).toBe(false)
  })

  it.each([
    { mixed: false, snapshot: false }, { mixed: true, snapshot: false },
    { mixed: false, snapshot: true }, { mixed: true, snapshot: true },
  ])('handles a bootstrap continuation permission (snapshot: $snapshot, mixed foreign work: $mixed)', async ({ mixed, snapshot }) => {
    const shellID = 'shell-bootstrap-active'
    let dispatched = false
    let waits = 0
    let resolvePermission: (() => void) | undefined
    const replied = new Promise<void>(resolve => { resolvePermission = resolve })
    const permission = { event: { type: 'permission' as const, sessionId: 'session-1', action: 'asked' as const, permissionId: 'bootstrap-permission', permission: 'read' } }
    const terminalCursor = snapshot ? 51 : 52
    const history = withCertifiedPrefix(mixed ? [
      inboxEvent('inbox_enqueued', 'owned', 46, shellCompletionItem(shellID)),
      executionEvent('execution_started', 47), inboxEvent('inbox_delivered', 'owned', 48),
      inboxEvent('inbox_enqueued', 'foreign', 49, { type: 'user', delivery: 'steer' }),
      inboxEvent('inbox_delivered', 'foreign', 50),
    ] : [
      inboxEvent('inbox_enqueued', 'owned', 48, shellCompletionItem(shellID)),
      executionEvent('execution_started', 49), inboxEvent('inbox_delivered', 'owned', 50),
    ])
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => [runningShellMessage(shellID), ...(dispatched ? [message('new', 'current answer')] : [])]),
      readSessionLog: vi.fn(async (_id, after) => after === undefined
        ? { events: history, cursor: 50, coverageComplete: true }
        : { events: [], cursor: after === 50 && waits > 0 ? terminalCursor : after, coverageComplete: true }),
      getPendingPermissions: vi.fn(async () => snapshot ? [permission] : []),
      waitForIdle: vi.fn(async () => {
        if (++waits !== 1) return
        if (!snapshot) source.push({ cursor: 51, ...permission })
        if (!mixed) await settleWithin(replied, 'bootstrap continuation permission')
        source.push(executionEvent('execution_terminal', terminalCursor))
      }),
      replyPermission: vi.fn(async () => { resolvePermission?.() }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(inboxEvent('inbox_enqueued', 'inbox-own', terminalCursor + 1), executionEvent('execution_started', terminalCursor + 2), inboxEvent('inbox_delivered', 'inbox-own', terminalCursor + 3), executionEvent('execution_terminal', terminalCursor + 4))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })
    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'continue' }], undefined, { autoApprovePermissions: true })).resolves.toBe('current answer')
    expect(transport.replyPermission).toHaveBeenCalledTimes(mixed ? 0 : 1)
  })

  it('answers an owned continuation permission before the new prompt receipt is enqueued', async () => {
    const shellID = 'shell-before-receipt'
    let dispatched = false
    let resolvePermission: (() => void) | undefined
    const replied = new Promise<void>(resolve => { resolvePermission = resolve })
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => [runningShellMessage(shellID), ...(dispatched ? [message('new', 'current answer')] : [])]),
      replyPermission: vi.fn(async () => { resolvePermission?.() }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(inboxEvent('inbox_enqueued', 'owned', 51, shellCompletionItem(shellID)), executionEvent('execution_started', 52), inboxEvent('inbox_delivered', 'owned', 53),
          { cursor: 54, event: { type: 'permission', sessionId: 'session-1', action: 'asked', permissionId: 'before-receipt', permission: 'read' } })
        await settleWithin(replied, 'permission before receipt enqueue')
        source.push(inboxEvent('inbox_enqueued', 'inbox-own', 55, { type: 'user', delivery: 'steer' }), inboxEvent('inbox_delivered', 'inbox-own', 56), executionEvent('execution_terminal', 57))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })
    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'continue' }], undefined, { autoApprovePermissions: true })).resolves.toBe('current answer')
    expect(transport.replyPermission).toHaveBeenCalledOnce()
  })

  it('continues after a rejection consumes sibling permission requests in the same session', async () => {
    const { transport, source, markDispatched } = createV2Transport({
      replyPermission: vi.fn(async (_sessionId, permissionId) => {
        if (permissionId === 'sibling-permission') {
          throw Object.assign(new Error('Permission request not found: sibling-permission'), { status: 404 })
        }
      }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          {
            cursor: 53,
            event: {
              type: 'permission',
              sessionId: 'session-1',
              action: 'asked',
              permissionId: 'rejected-permission',
              permission: 'bash',
              patterns: ['git push origin feature'],
            },
          },
          {
            cursor: 54,
            event: {
              type: 'permission',
              sessionId: 'session-1',
              action: 'asked',
              permissionId: 'sibling-permission',
              permission: 'bash',
              patterns: ['git status --short'],
            },
          },
          inboxEvent('inbox_delivered', 'inbox-own', 55),
          executionEvent('execution_terminal', 56),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      {
        permission: [{ permission: 'bash', pattern: '*', action: 'deny' }],
        autoApprovePermissions: true,
      },
    )).resolves.toBe('current answer')

    expect(transport.replyPermission).toHaveBeenNthCalledWith(
      1, 'session-1', 'rejected-permission', 'reject', '/worktree', undefined,
      expect.stringContaining('tool policy'),
    )
    expect(transport.replyPermission).toHaveBeenNthCalledWith(
      2, 'session-1', 'sibling-permission', 'reject', '/worktree', undefined,
      expect.stringContaining('tool policy'),
    )
  })

  it('does not treat a later auto-approval 404 as a consumed rejected permission', async () => {
    const { transport, source, markDispatched } = createV2Transport({
      replyPermission: vi.fn(async (_sessionId, permissionId) => {
        if (permissionId === 'later-approval') {
          throw Object.assign(new Error('Permission request not found: later-approval'), { status: 404 })
        }
      }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          {
            cursor: 53,
            event: {
              type: 'permission', sessionId: 'session-1', action: 'asked',
              permissionId: 'rejected-first', permission: 'bash', patterns: ['git push origin feature'],
            },
          },
          {
            cursor: 54,
            event: {
              type: 'permission', sessionId: 'session-1', action: 'asked',
              permissionId: 'later-approval', permission: 'read', patterns: ['README.md'],
            },
          },
          inboxEvent('inbox_delivered', 'inbox-own', 55),
          executionEvent('execution_terminal', 56),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      {
        permission: [{ permission: 'bash', pattern: '*', action: 'deny' }],
        autoApprovePermissions: true,
      },
    )).rejects.toThrow('Failed to auto-approve OpenCode permission read')
  })

  it.each([
    { label: 'a 404 without a successful reject', status: 404, rejectFirst: false, message: 'Permission request not found', body: undefined },
    { label: 'a session 404 after a successful reject', status: 404, rejectFirst: true, message: 'Session not found', body: { _tag: 'SessionNotFoundError' } },
    { label: 'a non-404 after a successful reject', status: 500, rejectFirst: true, message: 'Permission request not found', body: undefined },
  ])('does not swallow $label', async ({ status, rejectFirst, message, body }) => {
    const { transport, source, markDispatched } = createV2Transport({
      replyPermission: vi.fn(async (_sessionId, permissionId) => {
        if (permissionId === 'second-permission') {
          throw Object.assign(new Error(message), { status, body })
        }
      }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          {
            cursor: 53,
            event: {
              type: 'permission',
              sessionId: 'session-1',
              action: 'asked',
              permissionId: 'first-permission',
              permission: 'bash',
            },
          },
          {
            cursor: 54,
            event: {
              type: 'permission',
              sessionId: 'session-1',
              action: 'asked',
              permissionId: 'second-permission',
              permission: 'bash',
            },
          },
          inboxEvent('inbox_delivered', 'inbox-own', 55),
          executionEvent('execution_terminal', 56),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    const permissionAction = rejectFirst ? 'deny' : 'ask'
    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      {
        permission: [{ permission: 'bash', pattern: '*', action: permissionAction }],
        autoApprovePermissions: true,
      },
    )).rejects.toThrow('Failed to')
  })

  it.each(['v1', 'v2'] as const)(
    'rejects a guarded remote write with feedback, then approves a safe next call once on %s',
    async (protocol) => {
      const source = createEventSource()
      let dispatched = false
      const replies: unknown[][] = []
      const permissionEvents = (firstCursor: number) => [
        {
          cursor: firstCursor,
          event: {
            type: 'permission' as const,
            sessionId: 'session-1',
            action: 'asked' as const,
            permissionId: 'permission-unsafe',
            permission: 'bash',
            patterns: ['git push origin feature'],
          },
        },
        {
          cursor: firstCursor + 1,
          event: {
            type: 'permission' as const,
            sessionId: 'session-1',
            action: 'asked' as const,
            permissionId: 'permission-safe',
            permission: 'bash',
            patterns: ['git status --short'],
          },
        },
      ]
      const replyPermission = vi.fn(async (...args: unknown[]) => {
        replies.push(args)
      })

      const transport = protocol === 'v2'
        ? createV2Transport({
            getSessionMessages: vi.fn(async () => dispatched
              ? [message('old-assistant', 'stale answer'), message('new-assistant', 'prompt completed')]
              : [message('old-assistant', 'stale answer')]),
            subscribeToEvents: vi.fn(async (_sessionId, _directory, signal) => ({
              events: source.events(signal),
              cursor: 50,
              coverageComplete: true,
            })),
            replyPermission,
            dispatchPrompt: vi.fn(async () => {
              dispatched = true
              source.push(
                inboxEvent('inbox_enqueued', 'inbox-own', 51),
                executionEvent('execution_started', 52),
                ...permissionEvents(53),
                inboxEvent('inbox_delivered', 'inbox-own', 55),
                executionEvent('execution_terminal', 56),
              )
              return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
            }),
          }).transport
        : createV1Transport({
            subscribeToEvents: vi.fn(async (_sessionId, _directory, signal) => ({ events: source.events(signal) })),
            replyPermission,
            dispatchPrompt: vi.fn(async () => {
              source.push(...permissionEvents(1))
              await settleWithin((async () => {
                while (replies.length < 2) await new Promise(resolve => realSetTimeout(resolve, 0))
              })(), 'two permission replies')
              return { kind: 'completed' as const, message: message('assistant-1', 'prompt completed') }
            }),
          })

      await expect(createAdapter(transport).promptSession(
        'session-1',
        [{ type: 'text', content: 'prompt' }],
        undefined,
        {
          permission: [
            { permission: 'bash', pattern: '*', action: 'ask' },
            { permission: 'edit', pattern: '*', action: 'ask' },
            { permission: 'write', pattern: '*', action: 'ask' },
          ],
          permissionGuard: true,
          autoApprovePermissions: true,
        },
      )).resolves.toBe('prompt completed')

      expect(replyPermission).toHaveBeenCalledTimes(2)
      expect(replyPermission).toHaveBeenNthCalledWith(
        1,
        'session-1',
        'permission-unsafe',
        'reject',
        '/worktree',
        undefined,
        expect.stringContaining('remote repository'),
      )
      expect(replyPermission).toHaveBeenNthCalledWith(
        2,
        'session-1',
        'permission-safe',
        'once',
        '/worktree',
        undefined,
      )
      expect(replies[0]?.[2]).toBe('reject')
      expect(replies[1]?.[2]).toBe('once')
    },
  )

  it('preserves caller cancellation when an aborted v2 POST has no verifiable receipt', async () => {
    const controller = new AbortController()
    let markDispatchStarted: (() => void) | undefined
    const dispatchStarted = new Promise<void>(resolve => { markDispatchStarted = resolve })
    const { transport } = createV2Transport({
      dispatchPrompt: vi.fn((_request: OpenCodePromptRequest, signal?: AbortSignal) => {
        markDispatchStarted?.()
        return new Promise<PromptDispatch>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new OpenCodePromptReceiptUnavailableError('session-1')), { once: true })
        })
      }),
    })
    const prompt = createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }], controller.signal)
    await dispatchStarted
    controller.abort()

    await expect(prompt).rejects.toMatchObject({
      name: 'AbortError',
      openCodePromptReceiptUnavailable: true,
      blockedErrorDiagnostics: { kind: 'runtime', summary: expect.stringContaining('did not confirm that it received the prompt') },
    })
    expect(transport.replyPermission).not.toHaveBeenCalled()
  })

  it('opens v2 event coverage before changing permissions and consumes its cursor-only update', async () => {
    const { transport, source, markDispatched } = createV2Transport()
    const order: string[] = []
    let markPermissionCursorObserved: (() => void) | undefined
    const permissionCursorObserved = new Promise<void>(resolve => { markPermissionCursorObserved = resolve })
    vi.mocked(transport.readSessionLog).mockImplementation(async (_sessionId, after) => {
      order.push(after === undefined ? 'cursor' : `history:${after}`)
      return { events: [], cursor: after ?? 50, coverageComplete: true }
    })
    vi.mocked(transport.waitForIdle).mockImplementation(async () => { order.push('idle') })
    vi.mocked(transport.subscribeToEvents).mockImplementation(async (_sessionId, _directory, signal, _safetyMs, afterCursor) => {
      order.push(`subscribe:${afterCursor}`)
      const events = source.events(signal)
      return {
        events: (async function* () {
          for await (const envelope of events) {
            yield envelope
            if (envelope.cursor === 51) markPermissionCursorObserved?.()
          }
        })(),
        cursor: afterCursor,
        coverageComplete: true,
      }
    })
    vi.mocked(transport.updateSession).mockImplementation(async () => {
      if (!order.some(entry => entry.startsWith('subscribe:'))) {
        throw new Error('Session update started before the v2 event subscription')
      }
      order.push('permissions')
      source.push({ cursor: 51 })
      await settleWithin(permissionCursorObserved, 'permission cursor event')
    })
    vi.mocked(transport.dispatchPrompt).mockImplementation(async () => {
      order.push('dispatch')
      markDispatched()
      source.push(
        inboxEvent('inbox_enqueued', 'inbox-own', 52),
        executionEvent('execution_started', 53),
        inboxEvent('inbox_delivered', 'inbox-own', 54),
        executionEvent('execution_terminal', 55),
      )
      return { kind: 'accepted', receipt: { inboxID: 'inbox-own' } }
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      { permission: [{ permission: 'read', pattern: '*', action: 'allow' }] },
    )).resolves.toBe('current answer')

    expect(order.slice(0, 9)).toEqual([
      'cursor',
      'subscribe:50',
      'history:50',
      'idle',
      'history:50',
      'idle',
      'history:50',
      'permissions',
      'history:51',
    ])
    expect(order).toContain('dispatch')
    expect(transport.readSessionLog).toHaveBeenCalledWith('session-1', 55, undefined)
  })

  it('fails closed when a prior execution has no certified inbox lifecycle', async () => {
    const { transport, source } = createV2Transport()
    source.push(
      executionEvent('execution_started', 51),
      executionEvent('execution_terminal', 52),
    )
    vi.mocked(transport.readSessionLog).mockImplementation(async (_sessionId, after) => after === undefined
      ? { events: [], cursor: 50, coverageComplete: false }
      : { events: [], cursor: after, coverageComplete: true })
    vi.mocked(transport.subscribeToEvents).mockImplementation(async (_sessionId, _directory, signal, _safetyMs, afterCursor) => ({
      events: source.events(signal),
      cursor: afterCursor,
      coverageComplete: true,
    }))
    vi.mocked(transport.dispatchPrompt).mockImplementation(async () => {
      source.push(
        inboxEvent('inbox_enqueued', 'inbox-own', 53),
        inboxEvent('inbox_delivered', 'inbox-own', 54),
      )
      return { kind: 'accepted', receipt: { inboxID: 'inbox-own' } }
    })
    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'new prompt' }],
    )).rejects.toThrow('execution without a certified inbox enqueue')
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it('refuses to dispatch when the v2 subscription cannot certify its history cursor', async () => {
    const { transport } = createV2Transport({
      subscribeToEvents: vi.fn(async () => ({
        events: (async function* () {})(),
        cursor: 51,
        coverageComplete: false,
      })),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('history is unavailable or incomplete')
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
    expect(transport.getSessionMessages).not.toHaveBeenCalled()
  })

  it('reports unavailable v2 history before waiting idle when it has no trusted cursor', async () => {
    const { transport } = createV2Transport({
      readSessionLog: vi.fn(async () => ({ events: [] })),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('OpenCode v2 history is unavailable')
    expect(transport.waitForIdle).not.toHaveBeenCalled()
    expect(transport.subscribeToEvents).not.toHaveBeenCalled()
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it.each([
    { stage: 'before waiting for the session', idleCalls: 0, failingRead: 1 },
    { stage: 'after waiting for the session', idleCalls: 1, failingRead: 2 },
  ])('fails closed when v2 history becomes unavailable $stage', async ({ stage, idleCalls, failingRead }) => {
    let cursorReads = 0
    const { transport } = createV2Transport({
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        cursorReads += 1
        if (cursorReads === failingRead) throw new Error('history backend unavailable')
        return { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow(`OpenCode v2 history is unavailable ${stage}: history backend unavailable`)
    expect(transport.waitForIdle).toHaveBeenCalledTimes(idleCalls)
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it('does not retry durable recovery after an automatic permission reply fails', async () => {
    const { transport, source } = createV2Transport({
      replyPermission: vi.fn(async () => { throw new Error('permission endpoint unavailable') }),
      dispatchPrompt: vi.fn(async () => {
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          {
            event: {
              type: 'permission',
              sessionId: 'session-1',
              action: 'asked',
              permissionId: 'permission-1',
              permission: 'read',
            },
          },
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      { autoApprovePermissions: true },
    )).rejects.toThrow('Failed to auto-approve OpenCode permission read: permission endpoint unavailable')
    expect(transport.readSessionLog).toHaveBeenCalledTimes(5)
  })

  it('reconciles an ephemeral permission ask after its inbox was accepted', async () => {
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          {
            event: {
              type: 'permission',
              sessionId: 'session-1',
              action: 'asked',
              permissionId: 'permission-1',
              permission: 'read',
            },
          },
        )
        source.fail(new Error('SSE disconnected'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: true }
        if (after === 51) return {
          events: [
            executionEvent('execution_started', 52),
            inboxEvent('inbox_delivered', 'inbox-own', 53),
            executionEvent('execution_terminal', 54),
          ],
          cursor: 54,
          coverageComplete: true,
        }
        return { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      { autoApprovePermissions: true },
    )).resolves.toBe('current answer')
    expect(transport.replyPermission).toHaveBeenCalledWith('session-1', 'permission-1', 'once', '/worktree', undefined)
  })

  it('recovers a pending permission from the endpoint after the event stream ends', async () => {
    let dispatched = false
    let permissionReplied = false
    const pendingPermission = {
      event: {
        type: 'permission' as const,
        sessionId: 'session-1',
        action: 'asked' as const,
        permissionId: 'permission-from-endpoint',
        permission: 'read',
      },
    }
    const { transport, source, markDispatched } = createV2Transport({
      getPendingPermissions: vi.fn(async () => !dispatched || permissionReplied ? [] : [pendingPermission]),
      replyPermission: vi.fn(async () => { permissionReplied = true }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.fail(new Error('SSE disconnected'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after?: number) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (dispatched && after === 50) return {
          events: [
            inboxEvent('inbox_enqueued', 'inbox-own', 51),
            executionEvent('execution_started', 52),
            inboxEvent('inbox_delivered', 'inbox-own', 53),
          ],
          cursor: 53,
          coverageComplete: true,
        }
        if (dispatched && after === 53 && permissionReplied) return {
          events: [executionEvent('execution_terminal', 54)],
          cursor: 54,
          coverageComplete: true,
        }
        return { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      { autoApprovePermissions: true },
    )).resolves.toBe('current answer')
    expect(transport.getPendingPermissions).toHaveBeenCalled()
    expect(transport.replyPermission).toHaveBeenCalledWith('session-1', 'permission-from-endpoint', 'once', '/worktree', undefined)
  })

  it('does not auto-approve a pending ask after replay finds a competing inbox', async () => {
    let dispatched = false
    const { transport, source } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        source.push({
          event: {
            type: 'permission',
            sessionId: 'session-1',
            action: 'asked',
            permissionId: 'permission-1',
            permission: 'read',
          },
        })
        source.fail(new Error('SSE disconnected'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: true }
        if (!dispatched) return { events: [], cursor: after, coverageComplete: true }
        if (after === 50) return {
          events: [
          inboxEvent('inbox_enqueued', 'inbox-prior', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-prior', 53),
          executionEvent('execution_terminal', 54),
          inboxEvent('inbox_enqueued', 'inbox-external', 55),
        ],
        cursor: 55,
          coverageComplete: true,
        }
        return { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      { autoApprovePermissions: true },
    )).rejects.toThrow('Another prompt entered the OpenCode session during result attribution')
    expect(transport.replyPermission).not.toHaveBeenCalled()
  })

  it.each([
    { outcome: 'succeeded' as const, expected: { type: 'done' } },
    { outcome: 'failed' as const, error: 'provider failed', expected: { type: 'session_error', error: 'provider failed' } },
    { outcome: 'interrupted' as const, expected: { type: 'session_error', error: 'OpenCode execution was interrupted' } },
  ])('maps v2 $outcome terminals for public event subscribers', async ({ outcome, error, expected }) => {
    const transport = createV2Transport({
      subscribeToEvents: vi.fn(async () => ({
        events: (async function* () {
          yield {
            event: {
              type: 'execution_terminal' as const,
              sessionId: 'session-1',
              outcome,
              ...(error ? { error } : {}),
            },
          }
        })(),
      })),
    }).transport
    const events: StreamEvent[] = []
    for await (const event of createAdapter(transport).subscribeToEvents('session-1')) events.push(event)

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject(expected)
  })

  it('reports a v1 event stream failure as a session error after a completed empty dispatch', async () => {
    const transport = createV1Transport({
      subscribeToEvents: vi.fn(async () => ({
        events: (async function* () {
          yield { event: { type: 'session_status' as const, sessionId: 'session-1', status: 'idle' as const } }
          throw new Error('SSE disconnected')
        })(),
      })),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toMatchObject({
        name: 'OpenCodeSessionError',
        sessionError: 'SSE disconnected',
      })
  })

  it('fails an accepted v1 prompt when the event stream ends before its terminal event', async () => {
    const transport = createV1Transport({
      dispatchPrompt: vi.fn(async () => ({ kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } })),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('OpenCode event stream ended before the accepted prompt completed')
    expect(transport.dispatchPrompt).toHaveBeenCalledTimes(1)
  })

  it('keeps streamed v1 text when echo recovery cannot read the message snapshot', async () => {
    const echoedPrompt = 'CRITICAL OUTPUT RULE:\nCONTEXT REFRESH:\nwork the task'
    const transport = createV1Transport({
      subscribeToEvents: vi.fn(async () => ({
        events: (async function* () {
          yield {
            event: {
              type: 'text' as const,
              sessionId: 'session-1',
              messageId: 'assistant-1',
              partId: 'part-1',
              text: 'actual streamed answer',
              streaming: false,
              complete: true,
            },
          }
        })(),
      })),
      getSessionMessages: vi.fn(async () => { throw new Error('message snapshot unavailable') }),
      dispatchPrompt: vi.fn(async () => ({
        kind: 'completed' as const,
        message: message('assistant-1', echoedPrompt),
      })),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: echoedPrompt }]))
      .resolves.toBe('actual streamed answer')
  })

  it('uses the most recently updated v1 message for streamed text fallback', async () => {
    const transport = createV1Transport({
      subscribeToEvents: vi.fn(async () => ({
        events: (async function* () {
          yield { event: { type: 'text' as const, sessionId: 'session-1', messageId: 'assistant-old', partId: 'old-part', text: 'old initial', streaming: true, complete: false } }
          yield { event: { type: 'text' as const, sessionId: 'session-1', messageId: 'assistant-new', partId: 'new-part', text: 'newer message', streaming: true, complete: false } }
          yield { event: { type: 'text' as const, sessionId: 'session-1', messageId: 'assistant-old', partId: 'old-part', text: 'old corrected answer', streaming: false, complete: true } }
        })(),
      })),
      getSessionMessages: vi.fn(async () => []),
      dispatchPrompt: vi.fn(async () => ({
        kind: 'completed' as const,
        message: message('assistant-dispatch', ''),
      })),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('old corrected answer')
  })

  it('does not reuse a pre-prompt v1 assistant snapshot as the new response', async () => {
    const echoedPrompt = 'CRITICAL OUTPUT RULE:\nReturn strict machine-readable output.'
    const transport = createV1Transport({
      getSessionMessages: vi.fn(async () => [message('old-assistant', echoedPrompt)]),
      dispatchPrompt: vi.fn(async () => ({
        kind: 'completed' as const,
        message: message('old-assistant', echoedPrompt),
      })),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: echoedPrompt }]))
      .resolves.toBe('')
    expect(transport.getSessionMessages).toHaveBeenCalled()
  })

  it('keeps provider diagnostics when cancellation races with a provider error', async () => {
    const controller = new AbortController()
    const transport = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        controller.abort()
        throw new Error('Provider returned error')
      }),
    }).transport

    await expect(createAdapter(transport).promptSession(
      'session-diagnostic-abort',
      [{ type: 'text', content: 'prompt' }],
      controller.signal,
    )).rejects.toMatchObject({
      message: expect.stringContaining('LOOPTROOP_OPENCODE_LOG_DIR'),
    })
  })

  it('emits synthetic v1 completion after event-stream EOF and cleans up the iterator and timer', async () => {
    vi.useFakeTimers()
    let iteratorClosed = false
    let streamSignal: AbortSignal | undefined
    const client = {
      global: {
        event: vi.fn(async (options?: { signal?: AbortSignal }) => {
          streamSignal = options?.signal
          return {
            stream: (async function* () {
              try {
                yield {
                  type: 'message.part.updated',
                  properties: {
                    part: {
                      id: 'step-1',
                      type: 'step-finish',
                      reason: 'stop',
                      sessionID: 'session-1',
                      messageID: 'message-1',
                    },
                  },
                }
              } finally {
                iteratorClosed = true
              }
            })(),
          }
        }),
      },
    } as unknown as OpenCodeV1Client
    const transport = new OpenCodeV1Transport('http://127.0.0.1:4096', client)

    try {
      const subscription = await transport.subscribeToEvents('session-1', undefined, undefined, 1_000)
      const events: NonNullable<OpenCodeTransportEventEnvelope['event']>[] = []
      for await (const envelope of subscription.events) {
        if (envelope.event) events.push(envelope.event)
      }

      expect(events.map(event => event.type)).toEqual(['step', 'done'])
      expect(iteratorClosed).toBe(true)
      expect(streamSignal?.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps synthetic v1 completion when the iterator close rejects', async () => {
    let returnCalls = 0
    let nextCalls = 0
    const stepFinish = {
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'step-1',
          type: 'step-finish',
          reason: 'stop',
          sessionID: 'session-1',
          messageID: 'message-1',
        },
      },
    }
    const stream = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (nextCalls++ === 0) return { value: stepFinish, done: false } as const
            return { value: undefined, done: true } as const
          },
          async return() {
            returnCalls += 1
            throw new Error('iterator close failed')
          },
        }
      },
    }
    const client = {
      global: { event: vi.fn(async () => ({ stream })) },
    } as unknown as OpenCodeV1Client
    const transport = new OpenCodeV1Transport('http://127.0.0.1:4096', client)
    const subscription = await transport.subscribeToEvents('session-1', undefined)
    const events = []
    for await (const envelope of subscription.events) events.push(envelope.event)

    expect(events.map(event => event?.type)).toEqual(['step', 'done'])
    expect(returnCalls).toBe(1)
  })

  it('preserves the original v1 stream error when iterator cleanup also rejects', async () => {
    const streamError = new Error('v1 stream failed')
    const stream = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            throw streamError
          },
          async return() {
            throw new Error('iterator close failed')
          },
        }
      },
    }
    const client = {
      global: { event: vi.fn(async () => ({ stream })) },
    } as unknown as OpenCodeV1Client
    const transport = new OpenCodeV1Transport('http://127.0.0.1:4096', client)
    const subscription = await transport.subscribeToEvents('session-1', undefined)

    await expect((async () => {
      for await (const _event of subscription.events) { /* consume */ }
    })()).rejects.toBe(streamError)
  })

  it('emits synthetic v1 completion when the safety timer expires and closes the pending iterator', async () => {
    vi.useFakeTimers()
    let iteratorClosed = false
    let streamSignal: AbortSignal | undefined
    let startSecondNext!: () => void
    const secondNextStarted = new Promise<void>(resolve => { startSecondNext = resolve })
    let nextCalls = 0
    const stepFinish = {
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'step-1',
          type: 'step-finish',
          reason: 'stop',
          sessionID: 'session-1',
          messageID: 'message-1',
        },
      },
    }
    const stream = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (nextCalls++ === 0) return Promise.resolve({ value: stepFinish, done: false } as const)
            startSecondNext()
            return new Promise<IteratorResult<typeof stepFinish>>(resolve => {
              streamSignal?.addEventListener('abort', () => resolve({ value: undefined, done: true }), { once: true })
            })
          },
          async return() {
            iteratorClosed = true
            return { value: undefined, done: true } as const
          },
        }
      },
    }
    const client = {
      global: {
        event: vi.fn(async (options?: { signal?: AbortSignal }) => {
          streamSignal = options?.signal
          return { stream }
        }),
      },
    } as unknown as OpenCodeV1Client
    const transport = new OpenCodeV1Transport('http://127.0.0.1:4096', client)

    try {
      const subscription = await transport.subscribeToEvents('session-1', undefined, undefined, 1_000)
      const collectedEvents = (async () => {
        const events = []
        for await (const envelope of subscription.events) events.push(envelope.event)
        return events
      })()
      await secondNextStarted
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)

      await expect(collectedEvents).resolves.toEqual([
        expect.objectContaining({ type: 'step', step: 'finish' }),
        { type: 'done', sessionId: 'session-1' },
      ])
      expect(iteratorClosed).toBe(true)
      expect(streamSignal?.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves caller cancellation when cleanup aborts the v1 stream signal', async () => {
    vi.useFakeTimers()
    let iteratorClosed = false
    let streamSignal: AbortSignal | undefined
    let startSecondNext!: () => void
    const secondNextStarted = new Promise<void>(resolve => { startSecondNext = resolve })
    let nextCalls = 0
    const stepFinish = {
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'step-1',
          type: 'step-finish',
          reason: 'stop',
          sessionID: 'session-1',
          messageID: 'message-1',
        },
      },
    }
    const stream = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (nextCalls++ === 0) return Promise.resolve({ value: stepFinish, done: false } as const)
            startSecondNext()
            return new Promise<IteratorResult<typeof stepFinish>>(resolve => {
              streamSignal?.addEventListener('abort', () => resolve({ value: undefined, done: true }), { once: true })
            })
          },
          async return() {
            iteratorClosed = true
            return { value: undefined, done: true } as const
          },
        }
      },
    }
    const client = {
      global: {
        event: vi.fn(async (options?: { signal?: AbortSignal }) => {
          streamSignal = options?.signal
          return { stream }
        }),
      },
    } as unknown as OpenCodeV1Client
    const transport = new OpenCodeV1Transport('http://127.0.0.1:4096', client)
    const caller = new AbortController()

    try {
      const subscription = await transport.subscribeToEvents('session-1', undefined, caller.signal, 1_000)
      const collectedEvents = (async () => {
        const events = []
        for await (const envelope of subscription.events) events.push(envelope.event)
        return events
      })()
      await secondNextStarted
      expect(vi.getTimerCount()).toBe(1)
      caller.abort()

      await expect(collectedEvents).resolves.toEqual([
        expect.objectContaining({ type: 'step', step: 'finish' }),
      ])
      expect(iteratorClosed).toBe(true)
      expect(streamSignal?.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not treat idle status or stale streamed output as completion of an accepted prompt', async () => {
    vi.useFakeTimers()
    let markStaleOutputObserved: (() => void) | undefined
    const staleOutputObserved = new Promise<void>(resolve => { markStaleOutputObserved = resolve })
    const { transport, source } = createV2Transport({
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, _safetyMs, afterCursor) => {
        const events = source.events(signal)
        return {
          events: (async function* () {
            for await (const envelope of events) {
              yield envelope
              if (envelope.event?.type === 'text' && envelope.event.messageId === 'old-assistant') {
                markStaleOutputObserved?.()
              }
            }
          })(),
          cursor: afterCursor ?? 50,
          coverageComplete: true,
        }
      }),
      dispatchPrompt: vi.fn(async () => {
        source.push(
          { event: { type: 'session_status', sessionId: 'session-1', status: 'idle' } },
          { event: { type: 'text', sessionId: 'session-1', messageId: 'old-assistant', partId: 'old-part', text: 'stale answer', streaming: false, complete: true } },
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })
    const controller = new AbortController()
    try {
      const prompt = createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'new prompt' }], controller.signal)
      let settled = false
      void prompt.finally(() => { settled = true }).catch(() => undefined)
      await settleWithin(staleOutputObserved, 'stale streamed output')
      source.fail(new Error('SSE disconnected after stale output'))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(transport.readSessionLog).toHaveBeenCalledWith('session-1', 50, expect.any(AbortSignal))
      expect(settled).toBe(false)
      controller.abort()
      await vi.advanceTimersByTimeAsync(200)
      await expect(prompt).rejects.toMatchObject({ name: 'AbortError' })
      expect(transport.dispatchPrompt).toHaveBeenCalledTimes(1)
    } finally {
      controller.abort()
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('recovers an accepted prompt from the durable log without resubmitting it', async () => {
    let dispatched = false
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.fail(new Error('SSE disconnected'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (!dispatched) return { events: [], cursor: after, coverageComplete: true }
        return after < 54 ? {
          events: [
            inboxEvent('inbox_enqueued', 'inbox-own', 51),
            executionEvent('execution_started', 52),
            inboxEvent('inbox_delivered', 'inbox-own', 53),
            executionEvent('execution_terminal', 54),
          ],
          cursor: 54,
          coverageComplete: true,
        } : { events: [], cursor: after, coverageComplete: true }
      }),
    })
    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
    expect(transport.readSessionLog).toHaveBeenCalledWith('session-1', 50, undefined)
    expect(transport.dispatchPrompt).toHaveBeenCalledTimes(1)
  })

  it('recovers through retained replay gaps and an accounted watermark tail without resubmitting', async () => {
    let dispatched = false
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.fail(new Error('SSE disconnected before retained replay'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (!dispatched) return { events: [], cursor: after, coverageComplete: true }
        return after === 50 ? {
          events: [
            inboxEvent('inbox_enqueued', 'inbox-own', 51),
            { ...executionEvent('execution_started', 53), observedAfter: 51 },
            inboxEvent('inbox_delivered', 'inbox-own', 54),
            { ...executionEvent('execution_terminal', 56), observedAfter: 54 },
            { cursor: 58, observedAfter: 56 },
          ],
          cursor: 58,
          coverageComplete: true,
          hasRetainedHistory: true as const,
        } : { events: [], cursor: after, coverageComplete: true, hasRetainedHistory: true as const }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
    expect(transport.readSessionLog).toHaveBeenCalledWith('session-1', 50, undefined)
    expect(transport.dispatchPrompt).toHaveBeenCalledTimes(1)
  })

  it('rejects the same replay gaps without retained-history evidence', async () => {
    let dispatched = false
    const { transport, source } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        source.fail(new Error('SSE disconnected before unproved replay'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (!dispatched) return { events: [], cursor: after, coverageComplete: true }
        return {
          events: [
            inboxEvent('inbox_enqueued', 'inbox-own', 51),
            { ...executionEvent('execution_started', 53), observedAfter: 51 },
            inboxEvent('inbox_delivered', 'inbox-own', 54),
            { ...executionEvent('execution_terminal', 56), observedAfter: 54 },
            { cursor: 58, observedAfter: 56 },
          ],
          cursor: 58,
          coverageComplete: true,
        }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('OpenCode v2 history is incomplete; durable event sequences cannot certify accepted prompt completion')
    expect(transport.dispatchPrompt).toHaveBeenCalledTimes(1)
  })

  it('rejects a terminal snapshot if another prompt arrives while that snapshot is loading', async () => {
    let reads = 0
    let markSnapshotStarted: (() => void) | undefined
    let releaseSnapshot: (() => void) | undefined
    let markExternalInboxObserved: (() => void) | undefined
    const snapshotStarted = new Promise<void>(resolve => { markSnapshotStarted = resolve })
    const delayedSnapshot = new Promise<void>(resolve => { releaseSnapshot = resolve })
    const externalInboxObserved = new Promise<void>(resolve => { markExternalInboxObserved = resolve })
    const { transport, source } = createV2Transport({
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, _safetyMs, afterCursor) => {
        const events = source.events(signal)
        return {
          events: (async function* () {
            for await (const envelope of events) {
              yield envelope
              if (envelope.event?.type === 'inbox_enqueued' && envelope.event.inboxID === 'inbox-external') {
                markExternalInboxObserved?.()
              }
            }
          })(),
          cursor: afterCursor ?? 50,
          coverageComplete: true,
        }
      }),
      getSessionMessages: vi.fn(async () => {
        reads += 1
        if (reads === 1) return [message('old-assistant', 'stale answer')]
        markSnapshotStarted?.()
        await delayedSnapshot
        return [
          message('own-assistant', 'own answer'),
          message('external-assistant', 'external answer'),
        ]
      }),
      dispatchPrompt: vi.fn(async () => {
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    const controller = new AbortController()
    const prompt = createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }], controller.signal)
    void prompt.catch(() => undefined)
    try {
      await settleWithin(snapshotStarted, 'terminal snapshot load')
      source.push(inboxEvent('inbox_enqueued', 'inbox-external', 55))
      await settleWithin(externalInboxObserved, 'external inbox event')
      releaseSnapshot?.()

      await expect(prompt).rejects.toThrow('Another prompt entered the OpenCode session during result attribution')
    } finally {
      releaseSnapshot?.()
      controller.abort()
    }
  })

  it('waits for a late owned shell execution and returns a snapshot read after its terminal', async () => {
    let reads = 0
    let settled = false
    let markSnapshotStarted: (() => void) | undefined
    let releaseSnapshot: (() => void) | undefined
    let markLateDeliveryObserved: (() => void) | undefined
    let markPendingSnapshotRead: (() => void) | undefined
    let markLateTerminalObserved: (() => void) | undefined
    const snapshotStarted = new Promise<void>(resolve => { markSnapshotStarted = resolve })
    const delayedSnapshot = new Promise<void>(resolve => { releaseSnapshot = resolve })
    const lateDeliveryObserved = new Promise<void>(resolve => { markLateDeliveryObserved = resolve })
    const pendingSnapshotRead = new Promise<void>(resolve => { markPendingSnapshotRead = resolve })
    const lateTerminalObserved = new Promise<void>(resolve => { markLateTerminalObserved = resolve })
    const { transport, source, markDispatched } = createV2Transport({
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, _safetyMs, afterCursor) => {
        const events = source.events(signal)
        return {
          events: (async function* () {
            for await (const envelope of events) {
              yield envelope
              if (envelope.cursor === 58) markLateDeliveryObserved?.()
              if (envelope.cursor === 59) markLateTerminalObserved?.()
            }
          })(),
          cursor: afterCursor ?? 50,
          coverageComplete: true,
        }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (after === 58) markPendingSnapshotRead?.()
        return { events: [], cursor: after, coverageComplete: true }
      }),
      getSessionMessages: vi.fn(async () => {
        reads += 1
        if (reads === 1) return [message('old-assistant', 'stale answer')]
        if (reads === 2) {
          markSnapshotStarted?.()
          await delayedSnapshot
          return [message('first-terminal-assistant', 'intermediate answer')]
        }
        return [message('final-assistant', 'final answer')]
      }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          shellToolEvent('shell-late', 53),
          inboxEvent('inbox_delivered', 'inbox-own', 54),
          executionEvent('execution_terminal', 55),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    const prompt = createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }])
    void prompt.then(() => { settled = true }, () => { settled = true })
    try {
      await settleWithin(snapshotStarted, 'first terminal snapshot')
      source.push(
        inboxEvent('inbox_enqueued', 'inbox-shell-late', 56, shellCompletionItem('shell-late')),
        executionEvent('execution_started', 57),
        inboxEvent('inbox_delivered', 'inbox-shell-late', 58),
      )
      await settleWithin(lateDeliveryObserved, 'owned shell delivery')
      releaseSnapshot?.()
      await settleWithin(pendingSnapshotRead, 'snapshot with an unfinished owned continuation')
      await new Promise<void>(resolve => realSetTimeout(resolve, 0))
      expect(settled).toBe(false)
      expect(transport.getSessionMessages).toHaveBeenCalledTimes(2)
      source.push(executionEvent('execution_terminal', 59))
      await settleWithin(lateTerminalObserved, 'owned shell terminal')

      await expect(prompt).resolves.toBe('final answer')
      expect(transport.getSessionMessages).toHaveBeenCalledTimes(3)
    } finally {
      releaseSnapshot?.()
    }
  })

  it('recovers a permission after the stream ends during an owned continuation, tolerating one failed log read', async () => {
    let dispatched = false
    let replied = false
    let injectedFailure = false
    const events: OpenCodeTransportEventEnvelope[] = [
      inboxEvent('inbox_enqueued', 'inbox-own', 51), executionEvent('execution_started', 52),
      shellToolEvent('shell-replayed-permission', 53), inboxEvent('inbox_delivered', 'inbox-own', 54), executionEvent('execution_terminal', 55),
      inboxEvent('inbox_enqueued', 'owned', 56, shellCompletionItem('shell-replayed-permission')),
      executionEvent('execution_started', 57), inboxEvent('inbox_delivered', 'owned', 58),
    ]
    const { transport, source, markDispatched } = createV2Transport({
      subscribeToEvents: vi.fn(async (_id, _directory, signal) => ({
        cursor: 50, coverageComplete: true,
        events: (async function* () {
          for await (const envelope of source.events(signal)) {
            yield envelope
            if (envelope.cursor === 58) return
          }
        })(),
      })),
      getSessionMessages: vi.fn(async () => !dispatched ? [message('old', 'old answer')]
        : [message(replied ? 'final' : 'intermediate', replied ? 'final answer' : 'intermediate answer')]),
      readSessionLog: vi.fn(async (_id, after) => {
        if (!dispatched) return { events: [], cursor: after ?? 50, coverageComplete: after !== undefined }
        if ((after ?? 0) >= 58 && !injectedFailure) {
          injectedFailure = true
          throw new TypeError('temporary log connection failure')
        }
        const history = replied ? [...events, executionEvent('execution_terminal', 59)] : events
        return { events: history.filter(event => (event.cursor ?? 0) > (after ?? 0)), cursor: replied ? 59 : 58, coverageComplete: true }
      }),
      getPendingPermissions: vi.fn(async (): Promise<OpenCodeTransportEventEnvelope[]> => !dispatched || replied ? [] : [{ event: {
        type: 'permission', sessionId: 'session-1', action: 'asked', permissionId: 'recovered', permission: 'bash',
      } }]),
      replyPermission: vi.fn(async () => { replied = true }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(...events)
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })
    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }], undefined, { autoApprovePermissions: true })).resolves.toBe('final answer')
    expect(injectedFailure).toBe(true)
    expect(transport.replyPermission).toHaveBeenCalledOnce()
  })

  it('auto-approves a permission from a late owned shell execution before accepting its final snapshot', async () => {
    let reads = 0
    let dispatched = false
    let markSnapshotStarted: (() => void) | undefined
    let releaseSnapshot: (() => void) | undefined
    let markPermissionReplied: (() => void) | undefined
    let markLateTerminalObserved: (() => void) | undefined
    const snapshotStarted = new Promise<void>(resolve => { markSnapshotStarted = resolve })
    const delayedSnapshot = new Promise<void>(resolve => { releaseSnapshot = resolve })
    const permissionReplied = new Promise<void>(resolve => { markPermissionReplied = resolve })
    const lateTerminalObserved = new Promise<void>(resolve => { markLateTerminalObserved = resolve })
    const { transport, source, markDispatched } = createV2Transport({
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, _safetyMs, afterCursor) => {
        const events = source.events(signal)
        return {
          events: (async function* () {
            for await (const envelope of events) {
              yield envelope
              if (envelope.cursor === 60) markLateTerminalObserved?.()
            }
          })(),
          cursor: afterCursor ?? 50,
          coverageComplete: true,
        }
      }),
      getSessionMessages: vi.fn(async () => {
        if (!dispatched) return [message('old-assistant', 'stale answer')]
        reads += 1
        if (reads === 1) {
          markSnapshotStarted?.()
          await delayedSnapshot
          return [message('first-terminal-assistant', 'intermediate answer')]
        }
        return [message('final-assistant', 'final answer')]
      }),
      replyPermission: vi.fn(async () => { markPermissionReplied?.() }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          shellToolEvent('shell-late-permission', 53),
          inboxEvent('inbox_delivered', 'inbox-own', 54),
          executionEvent('execution_terminal', 55),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    const prompt = createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      { autoApprovePermissions: true },
    )
    void prompt.catch(() => undefined)
    try {
      await settleWithin(snapshotStarted, 'first terminal snapshot')
      source.push(
        inboxEvent('inbox_enqueued', 'inbox-shell-late', 56, shellCompletionItem('shell-late-permission')),
        executionEvent('execution_started', 57),
        inboxEvent('inbox_delivered', 'inbox-shell-late', 58),
        {
          cursor: 59,
          event: {
            type: 'permission',
            sessionId: 'session-1',
            action: 'asked',
            permissionId: 'permission-late-shell',
            permission: 'bash',
          },
        },
      )
      await settleWithin(permissionReplied, 'late shell permission reply')
      expect(transport.replyPermission).toHaveBeenCalledWith(
        'session-1',
        'permission-late-shell',
        'once',
        '/worktree',
        undefined,
      )
      source.push(executionEvent('execution_terminal', 60))
      await settleWithin(lateTerminalObserved, 'late shell terminal')
      releaseSnapshot?.()

      await expect(prompt).resolves.toBe('final answer')
      expect(transport.getSessionMessages).toHaveBeenCalledTimes(4)
    } finally {
      releaseSnapshot?.()
    }
  })

  it('replays a late owned terminal after the event stream ends during snapshot collection', async () => {
    let reads = 0
    let emptyReplayReads = 0
    let terminalReady = false
    let markSnapshotStarted: (() => void) | undefined
    let releaseSnapshot: (() => void) | undefined
    let markOwnedDeliveryObserved: (() => void) | undefined
    let markTerminalReplayRead: (() => void) | undefined
    let markPendingReplayRead: (() => void) | undefined
    const snapshotStarted = new Promise<void>(resolve => { markSnapshotStarted = resolve })
    const delayedSnapshot = new Promise<void>(resolve => { releaseSnapshot = resolve })
    const ownedDeliveryObserved = new Promise<void>(resolve => { markOwnedDeliveryObserved = resolve })
    const terminalReplayRead = new Promise<void>(resolve => { markTerminalReplayRead = resolve })
    const pendingReplayRead = new Promise<void>(resolve => { markPendingReplayRead = resolve })
    const lateTerminal = executionEvent('execution_terminal', 59)
    const { transport, source, markDispatched } = createV2Transport({
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, _safetyMs, afterCursor) => {
        const events = source.events(signal)
        return {
          events: (async function* () {
            for await (const envelope of events) {
              yield envelope
              if (envelope.cursor === 58) markOwnedDeliveryObserved?.()
            }
          })(),
          cursor: afterCursor ?? 50,
          coverageComplete: true,
        }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (after === 58) {
          if (!terminalReady) {
            emptyReplayReads += 1
            if (emptyReplayReads > 3) throw new Error('Owned continuation replay polled without waiting')
            if (emptyReplayReads === 2) markPendingReplayRead?.()
            return { events: [], cursor: 58, coverageComplete: true }
          }
          markTerminalReplayRead?.()
          return { events: [lateTerminal], cursor: 59, coverageComplete: true }
        }
        return { events: [], cursor: after, coverageComplete: true }
      }),
      getSessionMessages: vi.fn(async () => {
        reads += 1
        if (reads === 1) return [message('old-assistant', 'stale answer')]
        if (reads === 2) {
          markSnapshotStarted?.()
          await delayedSnapshot
          return [message('first-terminal-assistant', 'intermediate answer')]
        }
        return [message('final-assistant', 'final answer')]
      }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          shellToolEvent('shell-replayed', 53),
          inboxEvent('inbox_delivered', 'inbox-own', 54),
          executionEvent('execution_terminal', 55),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    const prompt = createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }])
    void prompt.catch(() => undefined)
    try {
      await settleWithin(snapshotStarted, 'first terminal snapshot')
      source.push(
        inboxEvent('inbox_enqueued', 'inbox-shell-replayed', 56, shellCompletionItem('shell-replayed')),
        executionEvent('execution_started', 57),
        inboxEvent('inbox_delivered', 'inbox-shell-replayed', 58),
      )
      await settleWithin(ownedDeliveryObserved, 'owned shell delivery')
      source.fail(new Error('SSE disconnected during snapshot'))
      releaseSnapshot?.()
      await settleWithin(pendingReplayRead, 'owned continuation waiting on the durable log')
      await new Promise<void>(resolve => realSetTimeout(resolve, 0))
      terminalReady = true
      await settleWithin(terminalReplayRead, 'durable owned terminal replay', 2_000)

      await expect(prompt).resolves.toBe('final answer')
      expect(transport.readSessionLog).toHaveBeenCalledWith('session-1', 58, undefined)
      expect(transport.getSessionMessages).toHaveBeenCalledTimes(3)
    } finally {
      releaseSnapshot?.()
    }
  })

  it('rejects a terminal snapshot when a newer user turn follows its assistant message', async () => {
    let reads = 0
    const { transport, source } = createV2Transport({
      getSessionMessages: vi.fn(async () => {
        reads += 1
        if (reads === 1) return [message('old-assistant', 'stale answer')]
        return [
          message('own-assistant', 'answer from an earlier turn'),
          { id: 'newer-user', role: 'user', content: 'a later prompt', parts: [] },
        ]
      }),
      dispatchPrompt: vi.fn(async () => {
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('OpenCode completed the accepted prompt but the newest assistant snapshot is stale')
    expect(reads).toBe(2)
  })

  it('replays the durable log after a recovered snapshot when SSE closed during that snapshot', async () => {
    let reads = 0
    let logReads = 0
    let dispatched = false
    let snapshotReturned = false
    let markSnapshotStarted: (() => void) | undefined
    let releaseSnapshot: (() => void) | undefined
    const snapshotStarted = new Promise<void>(resolve => { markSnapshotStarted = resolve })
    const delayedSnapshot = new Promise<void>(resolve => { releaseSnapshot = resolve })
    const { transport, source } = createV2Transport({
      getSessionMessages: vi.fn(async () => {
        reads += 1
        if (reads === 1) return []
        markSnapshotStarted?.()
        await delayedSnapshot
        snapshotReturned = true
        return [
          message('own-answer', 'own answer'),
          message('external-answer', 'external answer'),
        ]
      }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        source.fail(new Error('SSE disconnected'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, cursor) => {
        if (cursor === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (!dispatched) return { events: [], cursor }
        logReads += 1
        if (logReads === 1) {
          return {
            events: [
              inboxEvent('inbox_enqueued', 'inbox-own', 51),
              executionEvent('execution_started', 52),
              inboxEvent('inbox_delivered', 'inbox-own', 53),
              executionEvent('execution_terminal', 54),
            ],
            cursor: 54,
          }
        }
        expect(snapshotReturned).toBe(true)
        expect(cursor).toBe(54)
        return { events: [inboxEvent('inbox_enqueued', 'inbox-external', 55)], cursor: 55, coverageComplete: true }
      }),
    })

    const prompt = createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'own prompt' }])
    await snapshotStarted
    releaseSnapshot?.()

    await expect(prompt).rejects.toThrow('Another prompt entered the OpenCode session during result attribution')
    expect(transport.dispatchPrompt).toHaveBeenCalledTimes(1)
    expect(logReads).toBe(2)
  })

  it('rejects a stable snapshot when the v2 watermark advanced without replayable history', async () => {
    let reads = 0
    let dispatched = false
    const { transport, source } = createV2Transport({
      getSessionMessages: vi.fn(async () => {
        reads += 1
        return reads === 1
          ? [message('old-assistant', 'stale answer')]
          : [message('own-answer', 'own answer'), message('external-answer', 'external answer')]
      }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        source.fail(new Error('SSE disconnected before missing sequence recovery'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        return dispatched
          ? { events: [], cursor: after + 1, coverageComplete: true }
          : { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'own prompt' }]))
      .rejects.toThrow('watermark is unavailable')
    expect(reads).toBe(2)
  })

  it('rejects a terminal event after reconnect replay advanced across a missing history gap', async () => {
    const { transport, source } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          { ...executionEvent('execution_terminal', 55), coverageGap: true },
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('unaccounted durable sequence gap')
  })

  it.each([
    {
      failure: 'history read error',
      expected: 'OpenCode v2 history is unavailable for accepted prompt recovery: history backend unavailable',
    },
    {
      failure: 'incomplete history segment',
      expected: 'OpenCode v2 history is incomplete; durable event sequences cannot certify accepted prompt completion',
    },
  ])('fails accepted-prompt recovery when durable history has a $failure', async ({ failure, expected }) => {
    let dispatched = false
    const { transport, source } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        source.fail(new Error('SSE disconnected'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId: string, after?: number) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (dispatched && failure === 'history read error') throw new Error('history backend unavailable')
        if (dispatched && failure === 'incomplete history segment') {
          return { events: [], cursor: after + 1, coverageComplete: true }
        }
        return { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow(expected)
    expect(transport.dispatchPrompt).toHaveBeenCalledTimes(1)
  })

  it('fails closed if an echo-refresh snapshot cannot be certified by durable replay', async () => {
    let reads = 0
    let logReads = 0
    let dispatched = false
    const { transport, source } = createV2Transport({
      getSessionMessages: vi.fn(async () => {
        reads += 1
        if (reads === 1) return []
        if (reads === 2) {
          return [message('echo', 'CRITICAL OUTPUT RULE:\n## Task\nRepeat the user prompt.')]
        }
        return [message('refreshed', 'refreshed answer')]
      }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, cursor) => {
        if (cursor === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (!dispatched) return { events: [], cursor }
        logReads += 1
        if (logReads === 1) return { events: [], cursor }
        throw new Error('session log unavailable')
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'own prompt' }],
    )).rejects.toThrow('session log unavailable')
    expect(reads).toBe(3)
    expect(logReads).toBe(5)
  })

  it('fails closed if an echo-refresh snapshot advances past missing durable history', async () => {
    let reads = 0
    let logReads = 0
    let dispatched = false
    const { transport, source } = createV2Transport({
      getSessionMessages: vi.fn(async () => {
        reads += 1
        if (reads === 1) return []
        if (reads === 2) return [message('echo', 'CRITICAL OUTPUT RULE:\n## Task\nRepeat the user prompt.')]
        return [message('refreshed', 'refreshed answer')]
      }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        source.fail(new Error('SSE disconnected before missing sequence recovery'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (!dispatched) return { events: [], cursor: after }
        logReads += 1
        return { events: [], cursor: after + (logReads === 1 ? 0 : 1), coverageComplete: false }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'own prompt' }],
    )).rejects.toThrow('history and live event stream are incomplete')
    expect(reads).toBe(3)
    expect(logReads).toBe(2)
  })

  it('checks owned continuation failures after an echo refresh snapshot', async () => {
    const shellID = 'shell-echo-refresh-failure'
    let dispatched = false
    let messageReads = 0
    let continuationEvents: OpenCodeTransportEventEnvelope[] = []
    const rootMessage = runningShellMessage(shellID)
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => {
        messageReads += 1
        if (!dispatched) return [rootMessage]
        if (messageReads === 3) {
          continuationEvents = [
            inboxEvent('inbox_enqueued', 'inbox-shell', 55, shellCompletionItem(shellID)),
            inboxEvent('inbox_delivered', 'inbox-shell', 56),
            executionEvent('execution_started', 57),
            { cursor: 58, event: { type: 'execution_terminal', sessionId: 'session-1', outcome: 'failed', error: 'shell continuation failed' } },
          ]
          source.push(...continuationEvents)
        }
        return messageReads === 2
          ? [rootMessage, message('echo', 'CRITICAL OUTPUT RULE:\n## Task\nRepeat the user prompt.')]
          : [rootMessage, message('refreshed', 'refreshed answer')]
      }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after?: number) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        if (continuationEvents.length > 0 && after === 54) return {
          events: continuationEvents,
          cursor: 58,
          coverageComplete: true,
        }
        return { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'own prompt' }]))
      .rejects.toThrow('shell continuation failed')
  })

  it('rejects a result when another inbox was coalesced into the same execution', async () => {
    const { transport, source } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-external', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_enqueued', 'inbox-own', 53),
          inboxEvent('inbox_delivered', 'inbox-own', 54),
          executionEvent('execution_terminal', 55),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })
    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('Another prompt entered the OpenCode session during result attribution')
    expect(transport.dispatchPrompt).toHaveBeenCalledTimes(1)
  })

  it('reports confirmed interruption instead of returning an assistant snapshot', async () => {
    const { transport, source } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          { cursor: 54, event: { type: 'execution_terminal', sessionId: 'session-1', outcome: 'interrupted' } },
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })
    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toMatchObject({ name: 'OpenCodeSessionInterrupted' })
  })

  it('rejects overlapping local prompts for one session while the first waits for idle', async () => {
    let releaseIdle: (() => void) | undefined
    let signalIdleStarted: (() => void) | undefined
    const idleStarted = new Promise<void>(resolve => { signalIdleStarted = resolve })
    const transport = {
      protocol: 'v1' as const,
      createSession: vi.fn(),
      updateSession: vi.fn(async () => undefined),
      getSession: vi.fn(async () => ({ id: 'session-1', directory: '/worktree' })),
      listSessions: vi.fn(async () => []),
      getSessionMessages: vi.fn(async () => []),
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal) => ({ events: createEventSource().events(signal) })),
      waitForIdle: vi.fn(() => new Promise<void>(resolve => {
        releaseIdle = resolve
        signalIdleStarted?.()
      })),
      readSessionLog: vi.fn(async () => ({ events: [] })),
      dispatchPrompt: vi.fn(async () => ({ kind: 'completed' as const, message: message('fresh', 'done') })),
      listPendingQuestions: vi.fn(async () => []),
      replyQuestion: vi.fn(async () => undefined),
      rejectQuestion: vi.fn(async () => undefined),
      replyPermission: vi.fn(async () => undefined),
      interruptSession: vi.fn(async () => true),
      checkHealth: vi.fn(async () => ({ available: true, protocol: 'v1' as const, models: [] })),
    } as unknown as OpenCodeTransport
    const adapter = createAdapter(transport)
    const first = adapter.promptSession('session-1', [{ type: 'text', content: 'first' }])
    await idleStarted
    await expect(adapter.promptSession('session-1', [{ type: 'text', content: 'second' }]))
      .rejects.toThrow('already has a prompt in progress')
    releaseIdle?.()
    await expect(first).resolves.toBe('done')
  })

  it('keeps v1 synchronous prompts and worktree-scoped permissions and questions', async () => {
    let resolvePermission: (() => void) | undefined
    const permissionSettled = new Promise<void>(resolve => { resolvePermission = resolve })
    const permissionReply = vi.fn(async () => {
      resolvePermission?.()
      return { data: true }
    })
    const client = {
      session: {
        get: vi.fn(async () => ({ data: { id: 'session-1', directory: '/worktree' } })),
        update: vi.fn(async (input: { permission?: unknown }) => ({ data: { id: 'session-1', permission: input.permission } })),
        messages: vi.fn(async () => ({ data: [v1Message('old-assistant', 'stale answer')] })),
        prompt: vi.fn(async () => {
          await permissionSettled
          return { data: { info: { id: 'new-assistant', sessionID: 'session-1', role: 'assistant' }, parts: [{ type: 'text', text: 'v1 answer' }] } }
        }),
      },
      global: {
        event: vi.fn(async () => ({
          stream: (async function* () {
            yield { type: 'permission.asked', properties: { sessionID: 'session-1', id: 'permission-1', permission: 'read' } }
          })(),
        })),
      },
      permission: { reply: permissionReply },
      question: {
        list: vi.fn(async () => ({ data: [{ id: 'question-1', sessionID: 'session-1', questions: [{ question: 'Choose', header: 'Choice', options: [{ label: 'A', value: 'a' }] }] }] })),
        reply: vi.fn(async () => ({ data: true })),
        reject: vi.fn(async () => ({ data: true })),
      },
    } as unknown as OpenCodeV1Client
    const adapter = new OpenCodeSDKAdapter('http://127.0.0.1:4096', client)
    await expect(adapter.promptSession(
      'session-1',
      [{ type: 'text', content: 'hello' }],
      undefined,
      { permission: [{ permission: 'read', pattern: '*', action: 'allow' }], autoApprovePermissions: true },
    )).resolves.toBe('v1 answer')
    expect(client.session.update).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: 'session-1',
      directory: '/worktree',
      permission: [{ permission: 'read', pattern: '*', action: 'allow' }],
    }), expect.anything())
    expect(permissionReply).toHaveBeenCalledWith(expect.objectContaining({
      requestID: 'permission-1',
      directory: '/worktree',
      reply: 'once',
    }), expect.anything())

    const questions = await adapter.listPendingQuestions(undefined, undefined, 'session-1')
    expect(questions[0]?.questions[0]?.options[0]).toMatchObject({ label: 'A', value: 'a' })
    await adapter.replyQuestion('question-1', [['a']], undefined, undefined, 'session-1')
    expect(client.question.reply).toHaveBeenCalledWith(expect.objectContaining({
      requestID: 'question-1',
      directory: '/worktree',
      answers: [['a']],
    }), expect.anything())

    await adapter.listPendingQuestions(undefined, undefined, 'session-1')
    await adapter.rejectQuestion('question-1', undefined, undefined, 'session-1')
    expect(client.question.reject).toHaveBeenCalledWith(expect.objectContaining({
      requestID: 'question-1',
      directory: '/worktree',
    }), expect.anything())
  })

  it('retries a transient snapshot read and remembers then clears question worktree ownership', async () => {
    let dispatched = false
    let recoveryReads = 0
    const questions = [
      [{ id: 'question-owner', sessionID: 'session-1', questions: [] }],
      [{ id: 'question-cached', sessionID: 'session-1', questions: [] }],
      [{ id: 'question-aborted', sessionID: 'session-1', questions: [] }],
    ]
    let questionListCalls = 0
    const { transport, source } = createV2Transport({
      getSessionMessages: vi.fn(async () => {
        if (!dispatched) return [message('old-assistant', 'stale answer')]
        recoveryReads += 1
        if (recoveryReads === 1) throw new Error('temporary snapshot failure')
        return [message('new-assistant', 'recovered answer')]
      }),
      listPendingQuestions: vi.fn(async () => questions[questionListCalls++] ?? []),
      interruptSession: vi.fn(async () => { throw Object.assign(new Error('session was removed'), { statusCode: 404 }) }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })
    const adapter = createAdapter(transport)

    await expect(adapter.promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('recovered answer')
    expect(recoveryReads).toBe(2)

    await adapter.listPendingQuestions('/worktree')
    await adapter.replyQuestion('question-owner', [['approved']])
    await adapter.listPendingQuestions(undefined, undefined, 'session-1')
    await adapter.rejectQuestion('question-cached')
    await adapter.listPendingQuestions('/worktree')

    await expect(adapter.abortSession('session-1')).resolves.toBe(true)
    await expect(adapter.replyQuestion('question-aborted', [['approved']]))
      .rejects.toThrow('has no trusted session directory')

    expect(transport.getSession).toHaveBeenCalledWith('session-1', undefined)
    expect(transport.replyQuestion).toHaveBeenCalledWith('session-1', 'question-owner', [['approved']], '/worktree', undefined)
    expect(transport.rejectQuestion).toHaveBeenCalledWith('session-1', 'question-cached', '/worktree', undefined)
    expect(transport.interruptSession).toHaveBeenCalledWith('session-1', '/worktree')
  })

  it('keeps directory ownership after failed deletion and clears it after a successful retry', async () => {
    const sessionId = 'temporary-session'
    const deleteSession = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('OpenCode answered HTTP 401'), { status: 401 }))
      .mockResolvedValueOnce(undefined)
    const replyQuestion = vi.fn(async () => undefined)
    const { transport } = createV2Transport({
      createSession: vi.fn(async () => ({ id: sessionId, directory: '/trusted/worktree' })),
      listPendingQuestions: vi.fn(async () => [{ id: 'question-1', sessionID: sessionId, questions: [] }]),
      replyQuestion,
      deleteSession,
    })
    const adapter = createAdapter(transport)
    const controller = new AbortController()
    await adapter.createSession('/workspace')
    await adapter.listPendingQuestions(undefined, undefined, sessionId)

    await expect(adapter.deleteSession?.(sessionId, controller.signal)).rejects.toThrow('HTTP 401')
    await adapter.replyQuestion('question-1', [['approved']])
    expect(replyQuestion).toHaveBeenCalledWith(
      sessionId,
      'question-1',
      [['approved']],
      '/trusted/worktree',
      undefined,
    )

    await expect(adapter.deleteSession?.(sessionId, controller.signal)).resolves.toBeUndefined()
    await expect(adapter.replyQuestion('question-1', [['approved']])).rejects.toThrow('no trusted session directory')
    expect(deleteSession).toHaveBeenNthCalledWith(1, sessionId, '/trusted/worktree', controller.signal)
    expect(deleteSession).toHaveBeenNthCalledWith(2, sessionId, '/trusted/worktree', controller.signal)
  })

  it('fails closed when deletion cannot establish trusted directory ownership', async () => {
    const deleteSession = vi.fn(async () => undefined)
    const { transport } = createV2Transport({
      getSession: vi.fn(async () => ({ id: 'session-1' })),
      deleteSession,
    })
    const adapter = createAdapter(transport)

    await expect(adapter.deleteSession?.('session-1')).rejects.toThrow('no trusted worktree directory')
    expect(deleteSession).not.toHaveBeenCalled()
  })

  it('treats a confirmed missing session as already deleted', async () => {
    const deleteSession = vi.fn(async () => undefined)
    const { transport } = createV2Transport({
      getSession: vi.fn(async () => null),
      deleteSession,
    })
    const adapter = createAdapter(transport)

    await expect(adapter.deleteSession?.('session-1')).resolves.toBeUndefined()
    expect(deleteSession).not.toHaveBeenCalled()
  })

  it('propagates authentication failures while resolving an uncached session for deletion', async () => {
    const unauthorized = Object.assign(new Error('OpenCode answered HTTP 401'), { status: 401 })
    const deleteSession = vi.fn(async () => undefined)
    const { transport } = createV2Transport({
      getSession: vi.fn(async () => { throw unauthorized }),
      deleteSession,
    })
    const adapter = createAdapter(transport)

    await expect(adapter.deleteSession?.('session-1')).rejects.toBe(unauthorized)
    expect(deleteSession).not.toHaveBeenCalled()
  })

  it('wraps session creation errors and uses the cached worktree directory for cleanup', async () => {
    const failure = new Error('session-scoped permissions are unsupported')
    const failingAdapter = createAdapter(createV2Transport({
      createSession: vi.fn(async () => { throw failure }),
    }).transport)

    await expect(failingAdapter.createSession('/workspace')).rejects.toThrow(
      'Failed to create OpenCode session: session-scoped permissions are unsupported',
    )
    await expect(failingAdapter.createSession('/workspace', undefined, {
      permission: [{ permission: 'read', pattern: '*', action: 'allow' }],
    })).rejects.toThrow(/requested permissions.*Upgrade OpenCode/s)

    const session = { id: 'created-session', directory: '/trusted/worktree' }
    const { transport } = createV2Transport({
      createSession: vi.fn(async () => session),
      interruptSession: vi.fn(async () => true),
    })
    const adapter = createAdapter(transport)
    await expect(adapter.createSession('/workspace')).resolves.toEqual(session)
    await expect(adapter.abortSession(session.id)).resolves.toBe(true)
    expect(transport.interruptSession).toHaveBeenCalledWith(session.id, '/trusted/worktree')
  })

  it('rejects an already-aborted call while transport initialization is pending', async () => {
    let resolveInitialization: ((transport: OpenCodeTransport) => void) | undefined
    const initialization = new Promise<OpenCodeTransport>(resolve => { resolveInitialization = resolve })
    const resolver = vi.fn(() => initialization)
    const adapter = new OpenCodeSDKAdapter('http://127.0.0.1:4096', undefined, resolver)
    const cancelled = new AbortController()
    cancelled.abort()

    await expect(adapter.listSessions(cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' })

    resolveInitialization?.(createV2Transport().transport)
    expect(resolver).toHaveBeenCalledTimes(1)
  })
})

describe('OpenCode permission reply timing', () => {
  const askedPermission = (permissionId: string, cursor?: number): OpenCodeTransportEventEnvelope => ({
    ...(cursor === undefined ? {} : { cursor }),
    event: { type: 'permission', sessionId: 'session-1', action: 'asked', permissionId, permission: 'bash', patterns: ['ls'] },
  })
  const timingEvents = (onEvent: ReturnType<typeof vi.fn>) => onEvent.mock.calls
    .map(([event]) => event as StreamEvent)
    .filter((event) => event.type === 'debug_event' && event.eventName === 'permission.reply.timing')

  async function withClock<T>(run: (clock: { now: number }) => Promise<T>): Promise<T> {
    const clock = { now: 1_000 }
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
    try {
      return await run(clock)
    } finally {
      spy.mockRestore()
    }
  }

  it('splits a confirmed reply into LoopTroop hold time and OpenCode reply time', async () => {
    await withClock(async (clock) => {
      const onEvent = vi.fn()
      const { transport, source, markDispatched } = createV2Transport({
        replyPermission: vi.fn(async () => { clock.now += 700 }),
        dispatchPrompt: vi.fn(async () => {
          markDispatched()
          source.push(
            inboxEvent('inbox_enqueued', 'inbox-own', 51),
            executionEvent('execution_started', 52),
            askedPermission('permission-1', 53),
          )
          // let the stream observe the ask before the receipt is known, so LoopTroop must hold it
          await new Promise<void>((resolve) => realSetTimeout(resolve, 0))
          clock.now += 300
          realSetTimeout(() => source.push(
            inboxEvent('inbox_delivered', 'inbox-own', 54),
            executionEvent('execution_terminal', 55),
          ), 0)
          return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
        }),
      })

      await expect(createAdapter(transport).promptSession(
        'session-1', [{ type: 'text', content: 'prompt' }], undefined,
        { autoApprovePermissions: true, onEvent },
      )).resolves.toBe('current answer')

      expect(timingEvents(onEvent)).toEqual([expect.objectContaining({
        sessionId: 'session-1',
        details: {
          permissionId: 'permission-1',
          permission: 'bash',
          decision: 'once',
          outcome: 'confirmed',
          heldMs: 300,
          checkMs: 0,
          replyMs: 700,
          totalMs: 1_000,
        },
      })])
    })
  })

  it('records a failed reply before the prompt fails', async () => {
    await withClock(async (clock) => {
      const onEvent = vi.fn()
      const { transport, source } = createV2Transport({
        replyPermission: vi.fn(async () => {
          clock.now += 5_000
          throw new Error('OpenCode did not answer POST /api/session/session-1/permission/permission-1/reply within 5 s')
        }),
        dispatchPrompt: vi.fn(async () => {
          source.push(inboxEvent('inbox_enqueued', 'inbox-own', 51), askedPermission('permission-1'))
          return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
        }),
      })

      await expect(createAdapter(transport).promptSession(
        'session-1', [{ type: 'text', content: 'prompt' }], undefined,
        { autoApprovePermissions: true, onEvent },
      )).rejects.toThrow('Failed to auto-approve OpenCode permission bash: OpenCode did not answer POST /api/session/session-1/permission/permission-1/reply within 5 s')

      expect(timingEvents(onEvent)).toEqual([expect.objectContaining({
        details: expect.objectContaining({
          outcome: 'failed',
          replyMs: 5_000,
          totalMs: 5_000,
          error: 'OpenCode did not answer POST /api/session/session-1/permission/permission-1/reply within 5 s',
        }),
      })])
    })
  })

  it('records a rejection that a sibling rejection already closed', async () => {
    const onEvent = vi.fn()
    const { transport, source, markDispatched } = createV2Transport({
      replyPermission: vi.fn(async (_sessionId, permissionId) => {
        if (permissionId === 'sibling') throw Object.assign(new Error('Permission request not found: sibling'), { status: 404 })
      }),
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          askedPermission('first', 53),
          askedPermission('sibling', 54),
          inboxEvent('inbox_delivered', 'inbox-own', 55),
          executionEvent('execution_terminal', 56),
        )
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1', [{ type: 'text', content: 'prompt' }], undefined,
      { permission: [{ permission: 'bash', pattern: '*', action: 'deny' }], autoApprovePermissions: true, onEvent },
    )).resolves.toBe('current answer')

    expect(timingEvents(onEvent).map((event) => event.type === 'debug_event' && event.details)).toEqual([
      expect.objectContaining({ permissionId: 'first', decision: 'reject', outcome: 'confirmed' }),
      expect.objectContaining({ permissionId: 'sibling', decision: 'reject', outcome: 'already_closed', error: 'Permission request not found: sibling' }),
    ])
  })
})

describe('OpenCode permission reply receipts in the timing line', () => {
  it('records how many attempts a reply took and how it was confirmed', async () => {
    const onEvent = vi.fn()
    const { transport, source } = createV2Transport({
      replyPermission: vi.fn(async () => ({ attempts: 2, confirmedBy: 'pending_check' as const })),
      dispatchPrompt: vi.fn(async () => {
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          { event: { type: 'permission', sessionId: 'session-1', action: 'asked', permissionId: 'permission-1', permission: 'bash' } },
        )
        source.fail(new Error('SSE disconnected'))
        return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
      }),
      readSessionLog: vi.fn(async (_sessionId, after) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: true }
        if (after === 51) return {
          events: [executionEvent('execution_started', 52), inboxEvent('inbox_delivered', 'inbox-own', 53), executionEvent('execution_terminal', 54)],
          cursor: 54,
          coverageComplete: true,
        }
        return { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await createAdapter(transport).promptSession(
      'session-1', [{ type: 'text', content: 'prompt' }], undefined,
      { autoApprovePermissions: true, onEvent },
    )

    const timing = onEvent.mock.calls.map(([event]) => event as StreamEvent)
      .find((event) => event.type === 'debug_event' && event.eventName === 'permission.reply.timing')
    expect(timing).toMatchObject({ details: { outcome: 'confirmed', attempts: 2, confirmedBy: 'pending_check' } })
  })
})

describe('OpenCode prompt preparation retry', () => {
  const ownTurn = (source: ReturnType<typeof createV2Transport>['source'], markDispatched: () => void) => vi.fn(async () => {
    markDispatched()
    source.push(
      inboxEvent('inbox_enqueued', 'inbox-own', 51),
      executionEvent('execution_started', 52),
      inboxEvent('inbox_delivered', 'inbox-own', 53),
      executionEvent('execution_terminal', 54),
    )
    return { kind: 'accepted' as const, receipt: { inboxID: 'inbox-own' } }
  })

  it('repeats a prompt once when OpenCode timed out before the prompt was sent', async () => {
    let historyReads = 0
    const { transport, source, markDispatched } = createV2Transport({
      readSessionLog: vi.fn(async (_id, after?: number) => {
        if (after === undefined && ++historyReads === 1) {
          throw new DOMException('OpenCode v2 event stream connection timed out', 'TimeoutError')
        }
        return { events: [], cursor: after ?? 50, coverageComplete: after !== undefined }
      }),
    })
    transport.dispatchPrompt = ownTurn(source, markDispatched)
    const events: StreamEvent[] = []

    await expect(createAdapter(transport).promptSession(
      'session-1', [{ type: 'text', content: 'prompt' }], undefined,
      { onEvent: (event) => { events.push(event) } },
    )).resolves.toBe('current answer')

    expect(historyReads).toBe(2)
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
    expect(events).toContainEqual(expect.objectContaining({
      type: 'debug_event',
      eventName: 'prompt.preflight.retry',
      details: { error: expect.stringContaining('event stream connection timed out') },
    }))
  })

  it('does not repeat a deliberate refusal before the prompt was sent', async () => {
    const { transport } = createV2Transport({
      readSessionLog: vi.fn(async () => { throw new Error('history unavailable') }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('history unavailable')
    expect(transport.readSessionLog).toHaveBeenCalledOnce()
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
  })

  it('repeats a prompt once when the model, agent or instruction setup timed out before the prompt POST', async () => {
    const { transport, markDispatched } = createV2Transport()
    // One event source per attempt: a source closes for good when its subscriber stops.
    const sources = [createEventSource(), createEventSource()]
    let subscriptions = 0
    transport.subscribeToEvents = vi.fn(async (_sessionId, _directory, signal) => (
      { events: sources[Math.min(subscriptions++, 1)]!.events(signal), cursor: 50, coverageComplete: true }
    ))
    const accepted = ownTurn(sources[1]!, markDispatched)
    let dispatches = 0
    transport.dispatchPrompt = vi.fn(async () => {
      if (++dispatches === 1) throw markPromptNotSent(new DOMException('OpenCode did not answer POST /model within 5 s', 'TimeoutError'))
      return await accepted()
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
    expect(transport.dispatchPrompt).toHaveBeenCalledTimes(2)
  })

  it('does not repeat a prompt whose dispatch had started', async () => {
    const { transport } = createV2Transport({
      dispatchPrompt: vi.fn(async () => { throw new TypeError('fetch failed') }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow()
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
  })

  it('stops waiting to repeat when the caller cancels', async () => {
    const controller = new AbortController()
    const { transport } = createV2Transport({
      waitForIdle: vi.fn(async () => {
        realSetTimeout(() => controller.abort(), 10)
        throw new TypeError('fetch failed')
      }),
    })

    await expect(settleWithin(createAdapter(transport).promptSession(
      'session-1', [{ type: 'text', content: 'prompt' }], controller.signal,
    ), 'cancelled retry wait')).rejects.toMatchObject({ name: 'AbortError' })
    expect(transport.waitForIdle).toHaveBeenCalledOnce()
  })
})
