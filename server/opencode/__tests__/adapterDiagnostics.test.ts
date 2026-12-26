import { describe, expect, it, vi } from 'vitest'
import { OpenCodeHttpAdapter } from '../adapter'
import { OpenCodeConnectionError } from '../connection'
import { V2OpenCodeHttpError } from '../v2Transport'
import type { OpenCodeTransport } from '../transport'

function adapterWithGetSession(getSession: OpenCodeTransport['getSession']) {
  return new OpenCodeHttpAdapter('http://127.0.0.1:4096', async () => ({ getSession } as unknown as OpenCodeTransport))
}

describe.concurrent('OpenCode adapter diagnostics', () => {
  it.each(['authentication', 'unsupported_protocol', 'network'] as const)(
    'preserves connection failure category %s for health consumers',
    async (failureKind) => {
      const adapter = new OpenCodeHttpAdapter('http://127.0.0.1:4096', async () => {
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
    const adapter = new OpenCodeHttpAdapter(
      'http://127.0.0.1:4096',
      () => Promise.reject('connection unavailable'),
    )

    await expect(adapter.checkHealth()).resolves.toEqual({
      available: false,
      error: 'Connection failed',
    })
  })

  it('requires the actual HTTP status to confirm a missing session', async () => {
    const lookup = (failure: unknown) => adapterWithGetSession(async () => { throw failure }).getSession('session-1')

    await expect(lookup(new V2OpenCodeHttpError(404, { _tag: 'SessionNotFoundError' }))).resolves.toBeNull()
    const outer500 = new V2OpenCodeHttpError(500, { data: { status: 404 } })
    await expect(lookup(outer500)).rejects.toBe(outer500)
    // A response body that could not be read proves nothing about the session.
    const unreadable = new V2OpenCodeHttpError(404, undefined, 'opencode_server', { cause: new Error('connection reset') })
    await expect(lookup(unreadable)).rejects.toBe(unreadable)
  })

  it('returns only confirmed missing sessions as null and preserves other lookup failures', async () => {
    const session = { id: 'session-1', directory: '/trusted/worktree' }
    await expect(adapterWithGetSession(vi.fn(async () => session)).getSession('session-1')).resolves.toEqual(session)

    const missing = new V2OpenCodeHttpError(404, { _tag: 'SessionNotFoundError' })
    await expect(adapterWithGetSession(vi.fn(async () => { throw missing })).getSession('missing')).resolves.toBeNull()

    const unconfirmed = new Error('session not found (404)')
    await expect(adapterWithGetSession(vi.fn(async () => { throw unconfirmed })).getSession('unknown')).rejects.toBe(unconfirmed)

    const cancelled = new DOMException('Request cancelled', 'AbortError')
    await expect(adapterWithGetSession(vi.fn(async () => { throw cancelled })).getSession('cancelled')).rejects.toBe(cancelled)
  })
})
