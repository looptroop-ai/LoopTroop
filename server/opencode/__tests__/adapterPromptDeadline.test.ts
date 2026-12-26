import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/constants', async importOriginal => ({
  ...await importOriginal<typeof import('../../lib/constants')>(),
  OPENCODE_OPERATION_TIMEOUT_MS: 25,
}))

import { OpenCodeHttpAdapter } from '../adapter'
import type { OpenCodeTransport, OpenCodeTransportEvent } from '../transport'
import type { Message } from '../types'
import { withProviderCatalogReload } from '../providerCatalogReload'

const answer: Message = { id: 'assistant-1', role: 'assistant', content: 'completed after the short API timeout' }

/** A server that accepts the prompt at once and finishes the turn `generationMs` later. */
function createAdapter(generationMs: number) {
  let dispatched = false
  let send!: () => void
  const sent = new Promise<void>(resolve => { send = resolve })
  const turn: OpenCodeTransportEvent[] = [
    { type: 'inbox_enqueued', sessionId: 'session-1', inboxID: 'inbox-own' },
    { type: 'execution_started', sessionId: 'session-1' },
    { type: 'inbox_delivered', sessionId: 'session-1', inboxID: 'inbox-own' },
    { type: 'execution_terminal', sessionId: 'session-1', outcome: 'succeeded' },
  ]
  const transport = {
    getSession: vi.fn(async () => ({ id: 'session-1', directory: '/worktree' })),
    getSessionMessages: vi.fn(async () => dispatched ? [answer] : []),
    readSessionLog: vi.fn(async (_id: string, after?: number) => ({ events: [], cursor: after ?? 0, coverageComplete: after === undefined })),
    subscribeToEvents: vi.fn(async (_id: string, _directory: string, signal: AbortSignal) => ({
      cursor: 0,
      coverageComplete: true,
      events: (async function* () {
        await sent
        await delay(generationMs, undefined, { signal })
        yield* turn.map((event, index) => ({ cursor: index + 1, event }))
      })(),
    })),
    waitForIdle: vi.fn(async () => undefined),
    listPendingInboxes: vi.fn(async () => []),
    dispatchPrompt: vi.fn(async () => {
      dispatched = true
      send()
      return { inboxID: 'inbox-own' }
    }),
  } as unknown as OpenCodeTransport
  return { adapter: new OpenCodeHttpAdapter('http://127.0.0.1:4096', async () => transport), transport }
}

describe('OpenCode prompt deadlines', () => {
  it('lets generation outlast the short API operation timeout', async () => {
    const { adapter } = createAdapter(80)

    await expect(adapter.promptSession('session-1', [{ type: 'text', content: 'slow generation' }]))
      .resolves.toBe(answer.content)
  })

  it('still honors the caller-provided workflow deadline', async () => {
    const { adapter, transport } = createAdapter(5_000)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 20)

    try {
      await expect(adapter.promptSession(
        'session-1',
        [{ type: 'text', content: 'cancel slow generation' }],
        controller.signal,
      )).rejects.toMatchObject({ name: 'AbortError' })
      expect(transport.dispatchPrompt).toHaveBeenCalledOnce()
    } finally {
      clearTimeout(timer)
    }
  })

  it('waits for an in-progress catalog reload while holding the same-session prompt lock', async () => {
    let finishReload: (() => void) | undefined
    const reloadGate = new Promise<void>(resolve => { finishReload = resolve })
    let markReloadStarted: (() => void) | undefined
    const reloadStarted = new Promise<void>(resolve => { markReloadStarted = resolve })
    const reload = withProviderCatalogReload(async () => {
      markReloadStarted?.()
      await reloadGate
    }, async () => undefined)
    await reloadStarted

    const { adapter, transport } = createAdapter(0)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1_000)
    const prompt = adapter.promptSession(
      'session-1',
      [{ type: 'text', content: 'wait for catalog reload' }],
      controller.signal,
    )

    try {
      await expect(adapter.promptSession('session-1', [{ type: 'text', content: 'duplicate' }]))
        .rejects.toThrow('already has a prompt in progress')
      expect(transport.dispatchPrompt).not.toHaveBeenCalled()
      finishReload?.()
      await expect(reload).resolves.toBeUndefined()
      await expect(prompt).resolves.toBe(answer.content)
      expect(transport.dispatchPrompt).toHaveBeenCalledTimes(1)
    } finally {
      finishReload?.()
      clearTimeout(timer)
    }
  })

  it('releases prompt and catalog leases when signal setup fails synchronously', async () => {
    const { adapter } = createAdapter(0)

    await expect(adapter.promptSession(
      'session-1',
      [{ type: 'text', content: 'invalid signal' }],
      undefined,
      { signal: {} as AbortSignal },
    )).rejects.toThrow()

    await expect(withProviderCatalogReload(async () => {}, async () => 'reloaded'))
      .resolves.toBe('reloaded')
    await expect(adapter.promptSession('session-1', [{ type: 'text', content: 'retry same session' }]))
      .resolves.toBe(answer.content)
  })
})
