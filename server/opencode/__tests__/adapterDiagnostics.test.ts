import { describe, expect, it, vi } from 'vitest'
import { OpenCodeSDKAdapter } from '../adapter'
import { OpenCodeV1Transport } from '../v1Transport'
import { OpenCodeConnectionError } from '../connection'
import type { OpenCodeTransport } from '../transport'
import type { GenericMessagePart, StreamEvent } from '../types'

interface AdapterInternals {
  mapPartUpdate(part: GenericMessagePart): StreamEvent | null
  normalizeStreamEvent(
    event: { type: string; properties?: Record<string, unknown> },
    sessionId: string,
    partCache: Map<string, GenericMessagePart>,
    finalizedPartIds: Set<string>,
    messageRoles: Map<string, string>,
  ): StreamEvent | null
  isConfirmedSessionNotFoundError(error: unknown): boolean
  isConfirmedSessionNotFoundResponse(response: unknown): boolean
}

function createAdapterInternals(): AdapterInternals {
  return new OpenCodeV1Transport('http://localhost:4096', {} as never) as unknown as AdapterInternals
}

describe.concurrent('OpenCode diagnostic event mapping', () => {
  it.each(['authentication', 'unsupported_protocol', 'network'] as const)(
    'preserves connection failure category %s for health consumers',
    async (failureKind) => {
      const adapter = new OpenCodeSDKAdapter('http://127.0.0.1:4096', undefined, async () => {
        throw new OpenCodeConnectionError(failureKind, 'probe failed')
      })

      await expect(adapter.checkHealth()).resolves.toMatchObject({
        available: false,
        failureKind,
        error: 'probe failed',
      })
    },
  )

  it('uses a generic health error for non-Error transport failures', async () => {
    const adapter = new OpenCodeSDKAdapter(
      'http://127.0.0.1:4096',
      undefined,
      () => Promise.reject('connection unavailable'),
    )

    await expect(adapter.checkHealth()).resolves.toEqual({
      available: false,
      error: 'Connection failed',
    })
  })

  it('releases a completed part and still ignores late events for it', () => {
    const adapter = createAdapterInternals()
    const partCache = new Map<string, GenericMessagePart>()
    const finalized = new Set<string>()
    const send = (type: string, properties: Record<string, unknown>) =>
      adapter.normalizeStreamEvent({ type, properties }, 'session-1', partCache, finalized, new Map())
    const tool = (output: string) => ({
      part: {
        id: 'part-1',
        sessionID: 'session-1',
        messageID: 'message-1',
        type: 'tool',
        callID: 'call-1',
        tool: 'read',
        state: { status: 'completed', input: {}, output, title: 'Read', metadata: {}, time: { start: 1, end: 2 } },
      },
    })

    expect(send('message.part.updated', tool('done'))).toMatchObject({ complete: true })
    expect(partCache.size).toBe(0)
    expect(send('message.part.updated', tool('changed'))).toBeNull()
    expect(send('message.part.delta', { partID: 'part-1', delta: 'late' })).toBeNull()
  })

  it('ignores a tool part that arrives before OpenCode supplies its state', () => {
    const event = createAdapterInternals().mapPartUpdate({
      id: 'part-pending',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'bash',
    } as GenericMessagePart)

    expect(event).toBeNull()
  })

  it('maps tool duration, compaction time, and safe attachment metadata without payload URLs', () => {
    const event = createAdapterInternals().mapPartUpdate({
      id: 'part-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'read',
      state: {
        status: 'completed',
        time: {
          start: 1000,
          end: 2350,
          compacted: 2500,
        },
        attachments: [
          {
            filename: 'report.json',
            mime: 'application/json',
            url: 'data:application/json;base64,secret-payload',
          },
          {
            name: 'notes.txt',
            mediaType: 'text/plain',
            source: '/private/path/notes.txt',
          },
        ],
      },
    } as GenericMessagePart)

    expect(event).toMatchObject({
      type: 'tool',
      durationMs: 1350,
      compactedAt: 2500,
      attachments: [
        { filename: 'report.json', mime: 'application/json' },
        { filename: 'notes.txt', mime: 'text/plain' },
      ],
    })
    expect(JSON.stringify(event)).not.toContain('secret-payload')
    expect(JSON.stringify(event)).not.toContain('/private/path')
  })

  it('preserves provider recovery fields and rejects unsafe action links', () => {
    const internal = createAdapterInternals()
    const mapStatus = (link: string) => internal.normalizeStreamEvent({
      type: 'session.status',
      properties: {
        status: {
          type: 'retry',
          attempt: 2,
          message: 'Authentication required',
          action: {
            provider: 'anthropic',
            reason: 'oauth_expired',
            title: 'Sign in again',
            message: 'Your provider session expired.',
            label: 'Open provider login',
            link,
          },
        },
      },
    }, 'session-1', new Map(), new Set(), new Map())

    expect(mapStatus('https://provider.example/login')).toMatchObject({
      type: 'session_status',
      action: {
        provider: 'anthropic',
        reason: 'oauth_expired',
        title: 'Sign in again',
        message: 'Your provider session expired.',
        label: 'Open provider login',
        link: 'https://provider.example/login',
      },
    })
    expect(mapStatus('javascript:alert(1)')).toMatchObject({
      type: 'session_status',
      action: {
        provider: 'anthropic',
        reason: 'oauth_expired',
        title: 'Sign in again',
        message: 'Your provider session expired.',
        label: 'Open provider login',
      },
    })
    expect(JSON.stringify(mapStatus('javascript:alert(1)'))).not.toContain('javascript:')
  })

  it('requires the actual HTTP status to confirm a missing session', () => {
    const internal = createAdapterInternals()

    expect(internal.isConfirmedSessionNotFoundError({ statusCode: 404, data: { statusCode: 500 } })).toBe(true)
    expect(internal.isConfirmedSessionNotFoundError({
      response: { status: 500 },
      data: { status: 404 },
    })).toBe(false)
    expect(internal.isConfirmedSessionNotFoundResponse({
      response: { status: 500 },
      error: { data: { status: 404 } },
    })).toBe(false)
    expect(internal.isConfirmedSessionNotFoundResponse({
      response: { status: 404 },
      error: { data: { status: 500 } },
    })).toBe(true)
  })

  it('returns only confirmed missing sessions as null and preserves other lookup failures', async () => {
    const withGetSession = (getSession: OpenCodeTransport['getSession']) => new OpenCodeSDKAdapter(
      'http://127.0.0.1:4096',
      undefined,
      async () => ({ getSession } as unknown as OpenCodeTransport),
    )
    const session = { id: 'session-1', directory: '/trusted/worktree' }
    await expect(withGetSession(vi.fn(async () => session)).getSession('session-1')).resolves.toEqual(session)

    const missing = { response: { status: 404 } }
    await expect(withGetSession(vi.fn(async () => { throw missing })).getSession('missing')).resolves.toBeNull()

    const unconfirmed = new Error('session not found (404)')
    await expect(withGetSession(vi.fn(async () => { throw unconfirmed })).getSession('unknown')).rejects.toBe(unconfirmed)

    const cancelled = new DOMException('Request cancelled', 'AbortError')
    await expect(withGetSession(vi.fn(async () => { throw cancelled })).getSession('cancelled')).rejects.toBe(cancelled)
  })
})
