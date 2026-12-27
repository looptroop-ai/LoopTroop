import { describe, expect, it, vi } from 'vitest'
import { OpenCodeHttpAdapter } from '../adapter'
import type { OpenCodeInboxItem, OpenCodePendingInbox, OpenCodePromptRequest, OpenCodeTransport, OpenCodeTransportEventEnvelope, PermissionReplyReceipt, PromptReceipt } from '../transport'
import type { Message, StreamEvent } from '../types'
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

const answered: PermissionReplyReceipt = { attempts: 1, confirmedBy: 'response' }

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
    createSession: vi.fn(),
    deleteSession: vi.fn(async () => undefined),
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
    retireSession: vi.fn(async () => true),
    dispatchPrompt: vi.fn(async () => {
      dispatched = true
      return { inboxID: 'inbox-own' }
    }),
    listPendingQuestions: vi.fn(async () => []),
    replyQuestion: vi.fn(async () => undefined),
    rejectQuestion: vi.fn(async () => undefined),
    replyPermission: vi.fn(async () => answered),
    interruptSession: vi.fn(async () => true),
    checkHealth: vi.fn(async () => ({ available: true, models: [] })),
    ...overrides,
  } as unknown as OpenCodeTransport
  return { transport, source, markDispatched: () => { dispatched = true } }
}

function createAdapter(transport: OpenCodeTransport): OpenCodeHttpAdapter {
  return new OpenCodeHttpAdapter('http://127.0.0.1:4096', async () => transport)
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
      tool: 'shell',
      state: {
        status: 'running',
        metadata: options.metadata ?? { status: 'running', shellID },
      },
    }],
  }
}

/** Dispatches one ordinary turn that enqueues, runs and succeeds. */
const ownTurn = (source: ReturnType<typeof createEventSource>, markDispatched: () => void) => vi.fn(async () => {
  markDispatched()
  source.push(
    inboxEvent('inbox_enqueued', 'inbox-own', 51),
    executionEvent('execution_started', 52),
    inboxEvent('inbox_delivered', 'inbox-own', 53),
    executionEvent('execution_terminal', 54),
  )
  return { inboxID: 'inbox-own' }
})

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

  it('does not claim whether a prompt was received when its dispatch fails without a reported cause', async () => {
    const fetchError = new TypeError('fetch failed')
    const { transport } = createV2Transport({ dispatchPrompt: vi.fn(async () => { throw fetchError }) })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toMatchObject({
        cause: fetchError,
        blockedErrorDiagnostics: {
          kind: 'transport',
          operation: 'sending the prompt and confirming its receipt',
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
        return { inboxID: 'inbox-own' }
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
    const { transport } = createV2Transport({ createSession: vi.fn(async () => { throw fetchError }) })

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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('current answer')
  })

  it.each([
    { label: 'running-status metadata', shellID: 'shell-continue-status', metadata: { status: 'running', shellID: 'shell-continue-status' } },
    { label: 'shell-ID-only progress metadata', shellID: 'shell-continue-progress', metadata: { shellID: 'shell-continue-progress' } },
  ])('continues when a pending shell notification matches the root tool part with $label', async ({ shellID, metadata }) => {
    let dispatched = false
    const rootMessage = runningShellMessage(shellID, { metadata })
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'continue' }]))
      .resolves.toBe('current answer')
  })

  it('does not take a tool named bash as proof of a background shell job', async () => {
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
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toThrow('Another prompt entered the OpenCode session during result attribution')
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
        return { inboxID: 'inbox-own' }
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
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, afterCursor) => {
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
        return { inboxID: 'inbox-own' }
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
    vi.mocked(transport.subscribeToEvents).mockImplementation(async (_sessionId, _directory, signal, afterCursor) => {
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
      return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
              permission: 'shell',
              patterns: ['rm -rf tickets'],
              permissionDirectory: '/worktree/child',
              permissionDirectoryUnverified: true,
            },
          },
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      {
        permission: [{ permission: 'shell', pattern: '*', action: 'ask' }],
        permissionGuard: true,
        autoApprovePermissions: true,
      },
    )).resolves.toBe('current answer')

    expect(transport.replyPermission).toHaveBeenCalledOnce()
    expect(transport.replyPermission).toHaveBeenCalledWith(
      'child-session',
      'child-permission',
      'reject',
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
        return answered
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
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'continue' }],
      undefined,
      { autoApprovePermissions: true },
    )).resolves.toBe('current answer')
    expect(transport.replyPermission).toHaveBeenCalledWith('session-1', 'preflight-owned-permission', 'once', undefined)
    expect(order.indexOf('permission')).toBeLessThan(order.indexOf('dispatch'))
  })

  it('reports a failed preflight permission reply without waiting for idle or dispatching a new prompt', async () => {
    const shellID = 'shell-preflight-refusal'
    const controller = new AbortController()
    let waits = 0
    const { transport, source } = createV2Transport({
      getSessionMessages: vi.fn(async () => [runningShellMessage(shellID)]),
      listPendingInboxes: vi.fn(async () => [{ id: 'owned', sessionID: 'session-1', item: shellCompletionItem(shellID) }]),
      waitForIdle: vi.fn(async (_id, signal) => {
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
    expect(vi.mocked(transport.waitForIdle).mock.calls[0]?.[1]?.aborted).toBe(true)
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
      replyPermission: vi.fn(async () => { resolvePermission?.(); return answered }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(inboxEvent('inbox_enqueued', 'inbox-own', terminalCursor + 1), executionEvent('execution_started', terminalCursor + 2), inboxEvent('inbox_delivered', 'inbox-own', terminalCursor + 3), executionEvent('execution_terminal', terminalCursor + 4))
        return { inboxID: 'inbox-own' }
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
      replyPermission: vi.fn(async () => { resolvePermission?.(); return answered }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(inboxEvent('inbox_enqueued', 'owned', 51, shellCompletionItem(shellID)), executionEvent('execution_started', 52), inboxEvent('inbox_delivered', 'owned', 53),
          { cursor: 54, event: { type: 'permission', sessionId: 'session-1', action: 'asked', permissionId: 'before-receipt', permission: 'read' } })
        await settleWithin(replied, 'permission before receipt enqueue')
        source.push(inboxEvent('inbox_enqueued', 'inbox-own', 55, { type: 'user', delivery: 'steer' }), inboxEvent('inbox_delivered', 'inbox-own', 56), executionEvent('execution_terminal', 57))
        return { inboxID: 'inbox-own' }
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
        return answered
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
              permission: 'shell',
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
              permission: 'shell',
              patterns: ['git status --short'],
            },
          },
          inboxEvent('inbox_delivered', 'inbox-own', 55),
          executionEvent('execution_terminal', 56),
        )
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      {
        permission: [{ permission: 'shell', pattern: '*', action: 'deny' }],
        autoApprovePermissions: true,
      },
    )).resolves.toBe('current answer')

    expect(transport.replyPermission).toHaveBeenNthCalledWith(
      1, 'session-1', 'rejected-permission', 'reject', undefined,
      expect.stringContaining('tool policy'),
    )
    expect(transport.replyPermission).toHaveBeenNthCalledWith(
      2, 'session-1', 'sibling-permission', 'reject', undefined,
      expect.stringContaining('tool policy'),
    )
  })

  it('does not treat a later auto-approval 404 as a consumed rejected permission', async () => {
    const { transport, source, markDispatched } = createV2Transport({
      replyPermission: vi.fn(async (_sessionId, permissionId) => {
        if (permissionId === 'later-approval') {
          throw Object.assign(new Error('Permission request not found: later-approval'), { status: 404 })
        }
        return answered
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
              permissionId: 'rejected-first', permission: 'shell', patterns: ['git push origin feature'],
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
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      {
        permission: [{ permission: 'shell', pattern: '*', action: 'deny' }],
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
        return answered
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
              permission: 'shell',
            },
          },
          {
            cursor: 54,
            event: {
              type: 'permission',
              sessionId: 'session-1',
              action: 'asked',
              permissionId: 'second-permission',
              permission: 'shell',
            },
          },
          inboxEvent('inbox_delivered', 'inbox-own', 55),
          executionEvent('execution_terminal', 56),
        )
        return { inboxID: 'inbox-own' }
      }),
    })

    const permissionAction = rejectFirst ? 'deny' : 'ask'
    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      {
        permission: [{ permission: 'shell', pattern: '*', action: permissionAction }],
        autoApprovePermissions: true,
      },
    )).rejects.toThrow('Failed to')
  })

  it('rejects a guarded remote write with feedback, then approves a safe next call once', async () => {
    const ask = (permissionId: string, cursor: number, command: string): OpenCodeTransportEventEnvelope => ({
      cursor,
      event: { type: 'permission', sessionId: 'session-1', action: 'asked', permissionId, permission: 'shell', patterns: [command] },
    })
    const { transport, source, markDispatched } = createV2Transport({
      dispatchPrompt: vi.fn(async () => {
        markDispatched()
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          ask('permission-unsafe', 53, 'git push origin feature'),
          ask('permission-safe', 54, 'git status --short'),
          inboxEvent('inbox_delivered', 'inbox-own', 55),
          executionEvent('execution_terminal', 56),
        )
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1',
      [{ type: 'text', content: 'prompt' }],
      undefined,
      {
        permission: [
          { permission: 'shell', pattern: '*', action: 'ask' },
          { permission: 'edit', pattern: '*', action: 'ask' },
        ],
        permissionGuard: true,
        autoApprovePermissions: true,
      },
    )).resolves.toBe('current answer')

    expect(transport.replyPermission).toHaveBeenCalledTimes(2)
    expect(transport.replyPermission).toHaveBeenNthCalledWith(
      1, 'session-1', 'permission-unsafe', 'reject', undefined, expect.stringContaining('remote repository'),
    )
    expect(transport.replyPermission).toHaveBeenNthCalledWith(2, 'session-1', 'permission-safe', 'once', undefined)
  })

  it('preserves caller cancellation when an aborted v2 POST has no verifiable receipt', async () => {
    const controller = new AbortController()
    let markDispatchStarted: (() => void) | undefined
    const dispatchStarted = new Promise<void>(resolve => { markDispatchStarted = resolve })
    const { transport } = createV2Transport({
      dispatchPrompt: vi.fn((_request: OpenCodePromptRequest, signal?: AbortSignal) => {
        markDispatchStarted?.()
        return new Promise<PromptReceipt>((_resolve, reject) => {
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
    vi.mocked(transport.subscribeToEvents).mockImplementation(async (_sessionId, _directory, signal, afterCursor) => {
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
      return { inboxID: 'inbox-own' }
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
    vi.mocked(transport.subscribeToEvents).mockImplementation(async (_sessionId, _directory, signal, afterCursor) => ({
      events: source.events(signal),
      cursor: afterCursor,
      coverageComplete: true,
    }))
    vi.mocked(transport.dispatchPrompt).mockImplementation(async () => {
      source.push(
        inboxEvent('inbox_enqueued', 'inbox-own', 53),
        inboxEvent('inbox_delivered', 'inbox-own', 54),
      )
      return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
    expect(transport.replyPermission).toHaveBeenCalledWith('session-1', 'permission-1', 'once', undefined)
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
      replyPermission: vi.fn(async () => { permissionReplied = true; return answered }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.fail(new Error('SSE disconnected'))
        return { inboxID: 'inbox-own' }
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
    expect(transport.replyPermission).toHaveBeenCalledWith('session-1', 'permission-from-endpoint', 'once', undefined)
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
        return { inboxID: 'inbox-own' }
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

  it('reports a streamed session error when the accepted prompt produced no response', async () => {
    const { transport, source } = createV2Transport({
      getSessionMessages: vi.fn(async () => []),
      dispatchPrompt: vi.fn(async () => {
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          { cursor: 53, event: { type: 'session_error', sessionId: 'session-1', error: 'model stopped responding' } },
          inboxEvent('inbox_delivered', 'inbox-own', 54),
          executionEvent('execution_terminal', 55),
        )
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toMatchObject({ name: 'OpenCodeSessionError', sessionError: 'model stopped responding' })
  })

  const echoedReply = 'CRITICAL OUTPUT RULE:\n## Task\nRepeat the user prompt.'

  it.each([
    { label: 'replaces an echoed prompt with the reply that had not reached the message list yet', refreshed: [message('refreshed', 'refreshed answer')], expected: 'refreshed answer', expectedReads: 3 },
    { label: 'keeps the echoed text when the second read finds no reply', refreshed: [], expected: echoedReply, expectedReads: 4 },
  ])('$label', async ({ refreshed, expected, expectedReads }) => {
    let reads = 0
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => {
        reads += 1
        if (reads === 1) return []
        return reads === 2 ? [message('echo', echoedReply)] : refreshed
      }),
    })
    transport.dispatchPrompt = ownTurn(source, markDispatched)

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe(expected)
    expect(reads).toBe(expectedReads)
  })

  it('fails a prompt whose newest assistant message carries an error', async () => {
    const failed: Message = { ...message('failed-assistant', 'partial'), info: { id: 'failed-assistant', role: 'assistant', sessionID: 'session-1', error: { name: 'APIError', data: { message: 'quota exhausted' } } } }
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([failed]),
    })
    transport.dispatchPrompt = ownTurn(source, markDispatched)

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toMatchObject({ name: 'OpenCodeSessionError', message: expect.stringContaining('quota exhausted') })
  })

  it('does not reuse a pre-prompt assistant message as the new response', async () => {
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => [message('old-assistant', 'stale answer')]),
    })
    transport.dispatchPrompt = ownTurn(source, markDispatched)

    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .resolves.toBe('')
    // One baseline read, then every snapshot attempt.
    expect(transport.getSessionMessages).toHaveBeenCalledTimes(5)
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

  it('does not treat idle status or stale streamed output as completion of an accepted prompt', async () => {
    vi.useFakeTimers()
    let markStaleOutputObserved: (() => void) | undefined
    const staleOutputObserved = new Promise<void>(resolve => { markStaleOutputObserved = resolve })
    const { transport, source } = createV2Transport({
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, afterCursor) => {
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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

  it('rejects a terminal snapshot if another prompt arrives while that snapshot is loading', async () => {
    let reads = 0
    let markSnapshotStarted: (() => void) | undefined
    let releaseSnapshot: (() => void) | undefined
    let markExternalInboxObserved: (() => void) | undefined
    const snapshotStarted = new Promise<void>(resolve => { markSnapshotStarted = resolve })
    const delayedSnapshot = new Promise<void>(resolve => { releaseSnapshot = resolve })
    const externalInboxObserved = new Promise<void>(resolve => { markExternalInboxObserved = resolve })
    const { transport, source } = createV2Transport({
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, afterCursor) => {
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
        return { inboxID: 'inbox-own' }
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
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, afterCursor) => {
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
        return { inboxID: 'inbox-own' }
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
        type: 'permission', sessionId: 'session-1', action: 'asked', permissionId: 'recovered', permission: 'shell',
      } }]),
      replyPermission: vi.fn(async () => { replied = true; return answered }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        markDispatched()
        source.push(...events)
        return { inboxID: 'inbox-own' }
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
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, afterCursor) => {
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
      replyPermission: vi.fn(async () => { markPermissionReplied?.(); return answered }),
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
        return { inboxID: 'inbox-own' }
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
            permission: 'shell',
          },
        },
      )
      await settleWithin(permissionReplied, 'late shell permission reply')
      expect(transport.replyPermission).toHaveBeenCalledWith(
        'session-1',
        'permission-late-shell',
        'once',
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
      subscribeToEvents: vi.fn(async (_sessionId, _directory, signal, afterCursor) => {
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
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
        return { inboxID: 'inbox-own' }
      }),
    })
    await expect(createAdapter(transport).promptSession('session-1', [{ type: 'text', content: 'prompt' }]))
      .rejects.toMatchObject({ name: 'OpenCodeSessionInterrupted' })
  })

  it('rejects overlapping local prompts for one session while the first waits for idle', async () => {
    let releaseIdle: (() => void) | undefined
    let signalIdleStarted: (() => void) | undefined
    const idleStarted = new Promise<void>(resolve => { signalIdleStarted = resolve })
    const idleReleased = new Promise<void>(resolve => { releaseIdle = resolve })
    const { transport, source, markDispatched } = createV2Transport({
      waitForIdle: vi.fn(async () => {
        signalIdleStarted?.()
        await idleReleased
      }),
    })
    transport.dispatchPrompt = ownTurn(source, markDispatched)
    const adapter = createAdapter(transport)
    const first = adapter.promptSession('session-1', [{ type: 'text', content: 'first' }])
    await idleStarted
    await expect(adapter.promptSession('session-1', [{ type: 'text', content: 'second' }]))
      .rejects.toThrow('already has a prompt in progress')
    releaseIdle?.()
    await expect(first).resolves.toBe('current answer')
    expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
  })

  it('answers and rejects a question only for a known session owner, keeping it until OpenCode accepts', async () => {
    const replyQuestion = vi.fn()
      .mockRejectedValueOnce(new Error('OpenCode answered HTTP 500'))
      .mockResolvedValue(undefined)
    const { transport } = createV2Transport({
      listPendingQuestions: vi.fn(async () => [{ id: 'question-1', sessionID: 'session-1', questions: [] }]),
      replyQuestion,
    })
    const adapter = createAdapter(transport)
    const controller = new AbortController()

    await expect(adapter.replyQuestion('question-1', [['a']]))
      .rejects.toThrow('OpenCode question question-1 has no trusted session owner')
    await expect(adapter.rejectQuestion('question-1')).rejects.toThrow('has no trusted session owner')
    expect(replyQuestion).not.toHaveBeenCalled()
    expect(transport.rejectQuestion).not.toHaveBeenCalled()

    await expect(adapter.listPendingQuestions('/worktree', controller.signal, 'session-1')).resolves.toHaveLength(1)
    expect(transport.listPendingQuestions).toHaveBeenCalledWith('/worktree', 'session-1', controller.signal)
    await expect(adapter.replyQuestion('question-1', [['a']])).rejects.toThrow('HTTP 500')
    await adapter.replyQuestion('question-1', [['a']], '/worktree', controller.signal)
    expect(replyQuestion).toHaveBeenLastCalledWith('session-1', 'question-1', [['a']], controller.signal)
    await expect(adapter.rejectQuestion('question-1')).rejects.toThrow('has no trusted session owner')

    await adapter.rejectQuestion('question-2', undefined, controller.signal, 'session-2')
    expect(transport.rejectQuestion).toHaveBeenCalledWith('session-2', 'question-2', controller.signal)
  })

  it('retries a transient snapshot read and remembers then clears question session ownership', async () => {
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
      interruptSession: vi.fn(async () => { throw Object.assign(new Error('session was removed'), { status: 404 }) }),
      dispatchPrompt: vi.fn(async () => {
        dispatched = true
        source.push(
          inboxEvent('inbox_enqueued', 'inbox-own', 51),
          executionEvent('execution_started', 52),
          inboxEvent('inbox_delivered', 'inbox-own', 53),
          executionEvent('execution_terminal', 54),
        )
        return { inboxID: 'inbox-own' }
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
      .rejects.toThrow('has no trusted session owner')

    expect(transport.getSession).toHaveBeenCalledWith('session-1', undefined)
    expect(transport.replyQuestion).toHaveBeenCalledWith('session-1', 'question-owner', [['approved']], undefined)
    expect(transport.rejectQuestion).toHaveBeenCalledWith('session-1', 'question-cached', undefined)
    expect(transport.interruptSession).toHaveBeenCalledWith('session-1')
  })

  it('forgets a deleted session only once OpenCode confirms the deletion', async () => {
    const sessionId = 'temporary-session'
    const deleteSession = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('OpenCode answered HTTP 401'), { status: 401 }))
      .mockResolvedValueOnce(undefined)
    const { transport } = createV2Transport({
      createSession: vi.fn(async () => ({ id: sessionId, directory: '/trusted/worktree' })),
      listPendingQuestions: vi.fn(async () => [
        { id: 'question-1', sessionID: sessionId, questions: [] },
        { id: 'question-2', sessionID: sessionId, questions: [] },
        { id: 'question-other', sessionID: 'other-session', questions: [] },
      ]),
      deleteSession,
    })
    const adapter = createAdapter(transport)
    const controller = new AbortController()
    await adapter.createSession('/workspace')
    await adapter.listPendingQuestions()

    await expect(adapter.deleteSession(sessionId, controller.signal)).rejects.toThrow('HTTP 401')
    await adapter.replyQuestion('question-1', [['approved']])
    expect(transport.replyQuestion).toHaveBeenLastCalledWith(sessionId, 'question-1', [['approved']], undefined)

    await expect(adapter.deleteSession(sessionId, controller.signal)).resolves.toBeUndefined()
    await expect(adapter.replyQuestion('question-2', [['approved']])).rejects.toThrow('has no trusted session owner')
    await adapter.replyQuestion('question-other', [['approved']])
    expect(transport.replyQuestion).toHaveBeenLastCalledWith('other-session', 'question-other', [['approved']], undefined)
    expect(deleteSession).toHaveBeenNthCalledWith(1, sessionId, controller.signal)
    expect(deleteSession).toHaveBeenNthCalledWith(2, sessionId, controller.signal)
    // The cached worktree is gone too, so retirement has to ask OpenCode for it again.
    await adapter.abortSession(sessionId, { retire: true })
    expect(transport.retireSession).toHaveBeenCalledWith(sessionId, '/worktree')
  })

  it('interrupts without looking up the worktree and reports a failed interrupt as not stopped', async () => {
    const { transport } = createV2Transport({
      interruptSession: vi.fn().mockRejectedValueOnce(new Error('OpenCode answered HTTP 500')).mockResolvedValue(true),
    })
    const adapter = createAdapter(transport)

    await expect(adapter.abortSession('session-1')).resolves.toBe(false)
    await expect(adapter.abortSession('session-1')).resolves.toBe(true)
    expect(transport.interruptSession).toHaveBeenLastCalledWith('session-1')
    expect(transport.getSession).not.toHaveBeenCalled()
    expect(transport.retireSession).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'retires a session tree from its looked-up worktree', session: { id: 'session-1', directory: '/worktree' }, stopped: true, retirements: [['session-1', '/worktree']] },
    { label: 'treats a confirmed missing session as already stopped', session: null, stopped: true, retirements: [] },
    { label: 'does not claim a stop without a trusted worktree', session: { id: 'session-1' }, stopped: false, retirements: [] },
  ])('$label', async ({ session, stopped, retirements }) => {
    const { transport } = createV2Transport({ getSession: vi.fn(async () => session) })

    await expect(createAdapter(transport).abortSession('session-1', { retire: true })).resolves.toBe(stopped)
    expect(vi.mocked(transport.retireSession).mock.calls).toEqual(retirements)
    expect(transport.interruptSession).not.toHaveBeenCalled()
  })

  it('keeps the worktree after an unconfirmed retirement and forgets it on a 404', async () => {
    const { transport } = createV2Transport({
      retireSession: vi.fn()
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(Object.assign(new Error('session was removed'), { status: 404 }))
        .mockResolvedValue(true),
    })
    const adapter = createAdapter(transport)

    await expect(adapter.abortSession('session-1', { retire: true })).resolves.toBe(false)
    await expect(adapter.abortSession('session-1', { retire: true })).resolves.toBe(true)
    expect(transport.getSession).toHaveBeenCalledOnce()
    await expect(adapter.abortSession('session-1', { retire: true })).resolves.toBe(true)
    expect(transport.getSession).toHaveBeenCalledTimes(2)
  })

  it('treats a 404 from the retirement lookup as already stopped', async () => {
    const { transport } = createV2Transport({
      getSession: vi.fn(async () => { throw Object.assign(new Error('session was removed'), { status: 404 }) }),
    })

    await expect(createAdapter(transport).abortSession('session-1', { retire: true })).resolves.toBe(true)
    expect(transport.retireSession).not.toHaveBeenCalled()
  })

  it('propagates a retirement that fails for another reason', async () => {
    const unauthorized = Object.assign(new Error('OpenCode answered HTTP 401'), { status: 401 })
    const { transport } = createV2Transport({ getSession: vi.fn(async () => { throw unauthorized }) })

    await expect(createAdapter(transport).abortSession('session-1', { retire: true })).rejects.toBe(unauthorized)
    expect(transport.retireSession).not.toHaveBeenCalled()
  })

  it('reads messages and the all-project session ids straight from the transport', async () => {
    const failure = new Error('OpenCode answered HTTP 500')
    const { transport } = createV2Transport({
      getSessionMessages: vi.fn().mockResolvedValueOnce([message('reply', 'hello')]).mockRejectedValue(failure),
      listAllSessionIds: vi.fn(async () => new Set(['session-1', 'session-2'])),
    })
    const adapter = createAdapter(transport)
    const controller = new AbortController()

    await expect(adapter.getSessionMessages('session-1', controller.signal)).resolves.toEqual([message('reply', 'hello')])
    expect(transport.getSessionMessages).toHaveBeenCalledWith('session-1', controller.signal)
    await expect(adapter.getSessionMessages('session-1')).rejects.toBe(failure)
    await expect(adapter.listAllSessionIds(controller.signal)).resolves.toEqual(new Set(['session-1', 'session-2']))
    expect(transport.listAllSessionIds).toHaveBeenCalledWith(controller.signal)
  })

  it('passes stream events to public subscribers until done, skipping lifecycle and cursor-only events', async () => {
    const text = { type: 'text' as const, sessionId: 'session-1', messageId: 'message-1', partId: 'part-1', text: 'hello', streaming: true, complete: false }
    const { transport } = createV2Transport({
      subscribeToEvents: vi.fn(async () => ({
        events: (async function* () {
          yield { cursor: 1 }
          yield inboxEvent('inbox_enqueued', 'inbox-own', 2)
          yield { event: text }
          yield { event: { type: 'done' as const, sessionId: 'session-1' } }
          yield { event: { ...text, text: 'after done' } }
        })(),
      })),
    })
    const events: StreamEvent[] = []
    for await (const event of createAdapter(transport).subscribeToEvents('session-1')) events.push(event)

    expect(events).toEqual([text, { type: 'done', sessionId: 'session-1' }])
    expect(transport.subscribeToEvents).toHaveBeenCalledWith('session-1', '/worktree', undefined)
  })

  it.each([
    { label: 'names a refused permission update', failure: new Error('rule refused'), expected: { message: expect.stringContaining('Failed to apply OpenCode session permissions: rule refused') } },
    { label: 'keeps a cancelled permission update a cancellation', failure: new DOMException('cancelled', 'AbortError'), expected: { name: 'AbortError' } },
  ])('$label and never dispatches', async ({ failure, expected }) => {
    const { transport } = createV2Transport({ updateSession: vi.fn(async () => { throw failure }) })

    await expect(createAdapter(transport).promptSession(
      'session-1', [{ type: 'text', content: 'prompt' }], undefined,
      { permission: [{ permission: 'read', pattern: '*', action: 'allow' }] },
    )).rejects.toMatchObject(expected)
    expect(transport.dispatchPrompt).not.toHaveBeenCalled()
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
    })).rejects.toThrow('Failed to create OpenCode session with requested permissions: session-scoped permissions are unsupported')
    const cancelled = new DOMException('cancelled', 'AbortError')
    await expect(createAdapter(createV2Transport({ createSession: vi.fn(async () => { throw cancelled }) }).transport)
      .createSession('/workspace')).rejects.toBe(cancelled)

    const session = { id: 'created-session', directory: '/trusted/worktree' }
    const { transport } = createV2Transport({ createSession: vi.fn(async () => session) })
    const adapter = createAdapter(transport)
    await expect(adapter.createSession('/workspace')).resolves.toEqual(session)
    await expect(adapter.abortSession(session.id, { retire: true })).resolves.toBe(true)
    expect(transport.retireSession).toHaveBeenCalledWith(session.id, '/trusted/worktree')
    expect(transport.getSession).not.toHaveBeenCalled()
  })

  it('rejects an already-aborted call while transport initialization is pending', async () => {
    let resolveInitialization: ((transport: OpenCodeTransport) => void) | undefined
    const initialization = new Promise<OpenCodeTransport>(resolve => { resolveInitialization = resolve })
    const resolver = vi.fn(() => initialization)
    const adapter = new OpenCodeHttpAdapter('http://127.0.0.1:4096', resolver)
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
    event: { type: 'permission', sessionId: 'session-1', action: 'asked', permissionId, permission: 'shell', patterns: ['ls'] },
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
        replyPermission: vi.fn(async () => { clock.now += 700; return answered }),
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
          return { inboxID: 'inbox-own' }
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
          permission: 'shell',
          decision: 'once',
          outcome: 'confirmed',
          heldMs: 300,
          checkMs: 0,
          replyMs: 700,
          totalMs: 1_000,
          attempts: 1,
          confirmedBy: 'response',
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
          return { inboxID: 'inbox-own' }
        }),
      })

      await expect(createAdapter(transport).promptSession(
        'session-1', [{ type: 'text', content: 'prompt' }], undefined,
        { autoApprovePermissions: true, onEvent },
      )).rejects.toThrow('Failed to auto-approve OpenCode permission shell: OpenCode did not answer POST /api/session/session-1/permission/permission-1/reply within 5 s')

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
        return answered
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
        return { inboxID: 'inbox-own' }
      }),
    })

    await expect(createAdapter(transport).promptSession(
      'session-1', [{ type: 'text', content: 'prompt' }], undefined,
      { permission: [{ permission: 'shell', pattern: '*', action: 'deny' }], autoApprovePermissions: true, onEvent },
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
          { event: { type: 'permission', sessionId: 'session-1', action: 'asked', permissionId: 'permission-1', permission: 'shell' } },
        )
        source.fail(new Error('SSE disconnected'))
        return { inboxID: 'inbox-own' }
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

describe('OpenCode adapter preflight safety', () => {
  const prompt = [{ type: 'text' as const, content: 'prompt' }]
  const askFirst = { permission: [{ permission: 'read', pattern: '*', action: 'ask' as const }] }
  const settle = () => new Promise<void>(resolve => { realSetTimeout(resolve, 20) })
  const asked = (cursor: number): OpenCodeTransportEventEnvelope => ({
    cursor,
    event: { type: 'permission', sessionId: 'session-1', action: 'asked', permissionId: 'preflight', permission: 'read' },
  })
  const ownShell: OpenCodePendingInbox = { id: 'inbox-shell', sessionID: 'session-1', item: shellCompletionItem('shell-a') }
  const delivered = inboxEvent('inbox_delivered', 'inbox-shell', 51)
  const started = executionEvent('execution_started', 52)

  it.each([
    { label: 'only its own shell notification is pending', events: [delivered, started, asked(53)], replies: 1 },
    { label: 'the notification arrives with the subscription', initialEvents: [delivered, started, asked(53)], events: [], replies: 1 },
    {
      label: 'an unrelated inbox is cancelled',
      events: [delivered, started, { cursor: 53, event: { type: 'inbox_cancelled' as const, sessionId: 'session-1', inboxID: 'inbox-other' } }, asked(54)],
      replies: 1,
    },
    {
      label: 'another session has pending work',
      pending: [ownShell, { id: 'inbox-foreign', sessionID: 'other-session', item: shellCompletionItem('shell-b') }],
      events: [delivered, started, asked(53)],
      replies: 0,
    },
    {
      label: 'the pending notification changes when it is enqueued',
      events: [
        inboxEvent('inbox_enqueued', 'inbox-shell', 51, { ...shellCompletionItem('shell-a'), shellCompletion: { shellID: 'shell-a', jobID: 'shell-a', state: 'error' } }),
        inboxEvent('inbox_delivered', 'inbox-shell', 52),
        executionEvent('execution_started', 53),
        asked(54),
      ],
      replies: 0,
    },
    { label: 'an unknown inbox is delivered', events: [delivered, started, inboxEvent('inbox_delivered', 'inbox-unknown', 53), asked(54)], replies: 0 },
    { label: 'the notification changes its delivery mode', events: [delivered, started, inboxChangedEvent('inbox-shell', 53), asked(54)], replies: 0 },
    { label: 'a second execution starts', events: [delivered, started, executionEvent('execution_started', 53), asked(54)], replies: 0 },
    {
      label: 'two inboxes claim the same shell job',
      events: [delivered, started, inboxEvent('inbox_enqueued', 'inbox-twin', 53, shellCompletionItem('shell-a')), asked(54)],
      replies: 0,
    },
    {
      label: 'the ask came before the notification was delivered',
      events: [executionEvent('execution_started', 51), asked(52), inboxEvent('inbox_delivered', 'inbox-shell', 53)],
      replies: 0,
    },
  ])('answers $replies preflight permissions when $label', async ({ events, initialEvents, pending, replies }) => {
    const replyPermission = vi.fn(async () => answered)
    const { transport, source } = createV2Transport({
      replyPermission,
      // Both shell jobs are this session's own, so only the case itself can block a reply.
      getSessionMessages: vi.fn(async () => [runningShellMessage('shell-a'), runningShellMessage('shell-b')]),
      listPendingInboxes: vi.fn(async () => pending ?? [ownShell]),
      subscribeToEvents: vi.fn(async (_id, _directory, signal) => ({
        events: source.events(signal),
        cursor: 50,
        coverageComplete: true,
        ...(initialEvents ? { initialEvents } : {}),
      })),
      // The events arrive during the first idle wait, and the prompt stops there.
      waitForIdle: vi.fn(async () => {
        source.push(...events)
        await settle()
        throw new Error('stopped at the idle wait')
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', prompt, undefined, { autoApprovePermissions: true }))
      .rejects.toThrow('stopped at the idle wait')

    expect(replyPermission).toHaveBeenCalledTimes(replies)
  })

  it.each([
    { label: 'moved backwards', log: { events: [], cursor: 49, coverageComplete: true } },
    { label: 'is missing', log: { events: [], coverageComplete: true } },
    { label: 'skipped events', log: { events: [], cursor: 50, coverageComplete: true, hasUnmappedEvents: true } },
  ])('does not dispatch when the history watermark after the idle wait $label', async ({ log }) => {
    let cursorReads = 0
    const dispatchPrompt = vi.fn()
    const { transport } = createV2Transport({
      dispatchPrompt,
      readSessionLog: vi.fn(async (_id, after?: number) => {
        if (after === undefined) return { events: [], cursor: 50, coverageComplete: false }
        cursorReads += 1
        return cursorReads === 2 ? log : { events: [], cursor: after, coverageComplete: true }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', prompt))
      .rejects.toThrow('watermark is unavailable after waiting for the session')
    expect(dispatchPrompt).not.toHaveBeenCalled()
  })

  it.each([
    { stage: 'the first history read', failingRead: 1 },
    { stage: 'the history read before the idle wait', failingRead: 2 },
    { stage: 'the history read after the idle wait', failingRead: 3 },
    { stage: 'the permission update', failingRead: 0 },
  ])('passes a cancellation during $stage through unchanged', async ({ failingRead }) => {
    const controller = new AbortController()
    const cancelled = new DOMException('cancelled', 'AbortError')
    const cancel = () => {
      controller.abort(cancelled)
      throw cancelled
    }
    let reads = 0
    const dispatchPrompt = vi.fn()
    const { transport } = createV2Transport({
      dispatchPrompt,
      updateSession: vi.fn(async () => cancel()),
      readSessionLog: vi.fn(async (_id, after?: number) => {
        reads += 1
        if (reads === failingRead) cancel()
        return { events: [], cursor: after ?? 50, coverageComplete: after !== undefined }
      }),
    })

    await expect(createAdapter(transport).promptSession('session-1', prompt, controller.signal, askFirst))
      .rejects.toBe(cancelled)
    expect(dispatchPrompt).not.toHaveBeenCalled()
  })

  it('goes on when the running shell jobs cannot be read before the idle wait', async () => {
    let reads = 0
    let dispatched = false
    const { transport, source, markDispatched } = createV2Transport({
      getSessionMessages: vi.fn(async () => {
        reads += 1
        if (reads === 1) throw new Error('messages unavailable')
        return dispatched ? [message('new-assistant', 'current answer')] : []
      }),
    })
    transport.dispatchPrompt = ownTurn(source, () => {
      dispatched = true
      markDispatched()
    })

    await expect(createAdapter(transport).promptSession('session-1', prompt, undefined, { autoApprovePermissions: true }))
      .resolves.toBe('current answer')
  })

  it('returns once the prompt is received when no reply is wanted', async () => {
    const dispatchPrompt = vi.fn(async () => ({ inboxID: 'inbox-own' }))
    const { transport } = createV2Transport({ dispatchPrompt })

    await expect(createAdapter(transport).promptSession('session-1', prompt, undefined, { noReply: true })).resolves.toBe('')
    expect(dispatchPrompt).toHaveBeenCalledOnce()
  })

  it.each([
    {
      label: 'another prompt arrives while permissions are applied',
      during: 'updateSession' as const,
      envelope: inboxEvent('inbox_enqueued', 'inbox-foreign', 51, { type: 'user', delivery: 'steer' }),
      error: 'Another prompt entered the OpenCode session before dispatch',
    },
    {
      label: 'events are lost while permissions are applied',
      during: 'updateSession' as const,
      envelope: { ...idleStatusEvent(60), coverageGap: true as const },
      error: 'unaccounted durable sequence gap',
    },
    {
      label: 'events are lost while the message baseline is read',
      during: 'getSessionMessages' as const,
      envelope: { ...idleStatusEvent(60), coverageGap: true as const },
      error: 'unaccounted durable sequence gap',
    },
  ])('does not dispatch when $label', async ({ during, envelope, error }) => {
    const dispatchPrompt = vi.fn()
    const arrive = async () => {
      source.push(envelope)
      await settle()
    }
    const { transport, source } = createV2Transport({
      dispatchPrompt,
      ...(during === 'updateSession'
        ? { updateSession: vi.fn(arrive) }
        : { getSessionMessages: vi.fn(async () => { await arrive(); return [] }) }),
    })

    await expect(createAdapter(transport).promptSession('session-1', prompt, undefined, askFirst)).rejects.toThrow(error)
    expect(dispatchPrompt).not.toHaveBeenCalled()
  })
})
