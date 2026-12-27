import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
const resolveBaseUrlMock = vi.hoisted(() => vi.fn(async () => ({
  baseUrl: 'http://127.0.0.1:4096',
  status: 'ready-to-start' as const,
})))
const launchToolMock = vi.hoisted(() => vi.fn(() => ({
  file: '/trusted/opencode',
  args: ['serve'],
  windowsVerbatimArguments: false,
})))

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return { ...actual, spawn: spawnMock }
})

vi.mock('../scripts/opencode-dev-base-url', async () => {
  const actual = await vi.importActual<typeof import('../scripts/opencode-dev-base-url')>('../scripts/opencode-dev-base-url')
  return { ...actual, resolveOpenCodeBaseUrl: resolveBaseUrlMock }
})

vi.mock('../scripts/tool-path.ts', () => ({ launchTool: launchToolMock }))

const ENV_NAMES = [
  'LOOPTROOP_API_TOKEN',
  'LOOPTROOP_DEV_EVENT_TOKEN',
  'LOOPTROOP_OPENCODE_BASE_URL',
  'LOOPTROOP_OPENCODE_LOGS',
  'LOOPTROOP_OPENCODE_MODE',
  'OPENCODE_PASSWORD',
  'OPENCODE_SERVER_PASSWORD',
] as const

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    killed: false,
    kill: vi.fn(),
  })
}

describe('development OpenCode launch environment', () => {
  afterEach(() => {
    spawnMock.mockReset()
    launchToolMock.mockClear()
    vi.restoreAllMocks()
  })

  it('filters daemon credentials at the actual spawn and passes the password to OpenCode', async () => {
    const previous = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]))
    delete process.env.OPENCODE_PASSWORD
    delete process.env.LOOPTROOP_OPENCODE_LOGS
    Object.assign(process.env, {
      LOOPTROOP_API_TOKEN: 'ambient-daemon-token',
      LOOPTROOP_DEV_EVENT_TOKEN: 'ambient-dev-event-token',
      LOOPTROOP_OPENCODE_BASE_URL: 'https://opencode.example.test:4096',
      OPENCODE_SERVER_PASSWORD: 'provider-password',
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const child = fakeChild()
    spawnMock.mockReturnValue(child)

    try {
      vi.resetModules()
      await import('../scripts/dev-opencode')

      const options = spawnMock.mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv } | undefined
      // A password set only through the alias also reaches OpenCode's first choice.
      expect(options?.env).toMatchObject({
        OPENCODE_PASSWORD: 'provider-password',
        OPENCODE_SERVER_PASSWORD: 'provider-password',
      })
      expect(options?.env?.LOOPTROOP_API_TOKEN).toBeUndefined()
      expect(options?.env?.LOOPTROOP_DEV_EVENT_TOKEN).toBeUndefined()
      expect(process.env.LOOPTROOP_API_TOKEN).toBe('ambient-daemon-token')
      expect(process.env.LOOPTROOP_DEV_EVENT_TOKEN).toBe('ambient-dev-event-token')
      expect(log.mock.calls.flat().join('\n')).not.toContain('provider-password')
      expect(launchToolMock).toHaveBeenCalledExactlyOnceWith(
        'opencode',
        ['serve', '--log-level', 'debug', '--hostname', '127.0.0.1', '--port', '4096'],
        expect.objectContaining({ env: options?.env }),
      )
    } finally {
      for (const name of ENV_NAMES) {
        const value = previous[name]
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  it('asks OpenCode to print its logs in all-log mode', async () => {
    const previous = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]))
    Object.assign(process.env, {
      LOOPTROOP_OPENCODE_BASE_URL: 'http://127.0.0.1:4096',
      LOOPTROOP_OPENCODE_LOGS: 'all',
      OPENCODE_PASSWORD: 'set-password',
    })
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    spawnMock.mockReturnValue(fakeChild())

    try {
      vi.resetModules()
      await import('../scripts/dev-opencode')

      expect(launchToolMock).toHaveBeenCalledExactlyOnceWith(
        'opencode',
        ['serve', '--print-logs', '--log-level', 'debug', '--hostname', '127.0.0.1', '--port', '4096'],
        expect.anything(),
      )
    } finally {
      for (const name of ENV_NAMES) {
        const value = previous[name]
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  it('generates and displays a password when started standalone without a usable alias', async () => {
    const previous = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]))
    Object.assign(process.env, {
      LOOPTROOP_OPENCODE_BASE_URL: 'http://127.0.0.1:4096',
      OPENCODE_PASSWORD: ' ',
      OPENCODE_SERVER_PASSWORD: '',
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    spawnMock.mockReturnValue(fakeChild())

    try {
      vi.resetModules()
      await import('../scripts/dev-opencode')

      const options = spawnMock.mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv } | undefined
      const password = options?.env?.OPENCODE_PASSWORD
      expect(password).toMatch(/^[A-Za-z0-9_-]{40,}$/)
      expect(log.mock.calls.flat().join('\n')).toContain(
        `[dev-opencode] Generated OpenCode password for the LoopTroop backend: ${password}`,
      )
    } finally {
      for (const name of ENV_NAMES) {
        const value = previous[name]
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
})
