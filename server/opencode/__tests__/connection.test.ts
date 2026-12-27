import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  credentialsWereSent,
  getOpenCodeConnection,
  invalidateOpenCodeConnection,
  isSupportedOpenCodeVersion,
  openCodeAuthAdvice,
  OpenCodeConnectionError,
  probeOpenCodeConnection,
} from '../connection'

const BASE_URL = 'http://127.0.0.1:4096'
const header = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function info() {
  return json({ version: '2.6.7', pid: 812 })
}

afterEach(() => {
  invalidateOpenCodeConnection()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('getOpenCodeConnection', () => {
  it('verifies and caches an OpenCode 2 server using the fixed Basic-auth username', async () => {
    vi.stubEnv('OPENCODE_PASSWORD', 'secret')
    const fetchMock = vi.fn(async () => info())
    vi.stubGlobal('fetch', fetchMock)

    await expect(getOpenCodeConnection(BASE_URL)).resolves.toEqual({
      version: '2.6.7',
      headers: { Authorization: header('secret') },
    })
    await getOpenCodeConnection(BASE_URL)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(`${BASE_URL}/api/info`, expect.objectContaining({
      redirect: 'manual',
      headers: { Authorization: header('secret') },
    }))
  })

  it('sends no Authorization header when no password is configured', async () => {
    vi.stubEnv('OPENCODE_PASSWORD', '')
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', '')
    vi.stubGlobal('fetch', vi.fn(async () => info()))

    await expect(getOpenCodeConnection(BASE_URL)).resolves.toEqual({ version: '2.6.7', headers: {} })
  })

  it('reports rejected credentials without trying any other route', async () => {
    vi.stubEnv('OPENCODE_PASSWORD', 'bad-secret')
    const fetchMock = vi.fn(async () => new Response('', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(getOpenCodeConnection(BASE_URL)).rejects.toMatchObject<Partial<OpenCodeConnectionError>>({
      failureKind: 'authentication',
      status: 401,
      canStartManagedServer: false,
      message: 'OpenCode rejected the configured credentials (HTTP 401).',
      credentialsSent: true,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('says no password is configured when LoopTroop had none to send', async () => {
    // An OpenCode 2 started by hand makes up its own password. "Rejected the
    // configured credentials" sent people looking for a setting they never made.
    vi.stubEnv('OPENCODE_PASSWORD', '')
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', '')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })))

    await expect(getOpenCodeConnection(BASE_URL)).rejects.toMatchObject({
      failureKind: 'authentication',
      status: 403,
      message: 'OpenCode requires a password, and none is configured (HTTP 403).',
      credentialsSent: false,
    })
  })

  it.each([
    ['a missing /api/info', () => new Response('', { status: 404 })],
    ['an OpenCode 1 web page', () => new Response('<html>OpenCode</html>', { headers: { 'content-type': 'text/html' } })],
    ['invalid JSON', () => new Response('{', { headers: { 'content-type': 'application/json' } })],
    ['a JSON value that is not an object', () => json('2.6.7')],
    ['an OpenCode 1 version', () => json({ version: '1.18.18', pid: 812 })],
    ['no process id', () => json({ version: '2.6.7' })],
    ['a process id that is not positive', () => json({ version: '2.6.7', pid: 0 })],
  ])('refuses %s as not OpenCode 2', async (_name, respond) => {
    const fetchMock = vi.fn(async () => respond())
    vi.stubGlobal('fetch', fetchMock)

    await expect(getOpenCodeConnection(BASE_URL)).rejects.toMatchObject({
      failureKind: 'unsupported_protocol',
      message: expect.stringContaining('LoopTroop requires OpenCode 2'),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refuses an OpenCode 2 release with the remote code execution flaw', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ version: '2.2.5', pid: 812 })))

    await expect(getOpenCodeConnection(BASE_URL)).rejects.toMatchObject({
      failureKind: 'unsupported_protocol',
      message: expect.stringContaining('requires OpenCode 2.2.6 or newer, and this server is 2.2.5'),
    })
  })

  it('refuses a redirect', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 302, headers: { location: '/elsewhere' } })))

    await expect(getOpenCodeConnection(BASE_URL)).rejects.toMatchObject({ failureKind: 'unsupported_protocol', status: 302 })
  })

  it('treats a server error as a network failure, which a starting server can recover from', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ code: 'service_starting' }, 503)))

    await expect(getOpenCodeConnection(BASE_URL)).rejects.toMatchObject({
      failureKind: 'network',
      status: 503,
      canStartManagedServer: false,
    })
  })

  it('allows a managed start only when nothing listens at the address', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    vi.stubGlobal('fetch', vi.fn(async () => { throw refused }))
    await expect(getOpenCodeConnection(BASE_URL)).rejects.toMatchObject({
      failureKind: 'network',
      canStartManagedServer: true,
    })

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    await expect(getOpenCodeConnection(BASE_URL)).rejects.toMatchObject({
      failureKind: 'network',
      canStartManagedServer: false,
    })
  })

  it('rethrows the caller\'s abort reason', async () => {
    const reason = new Error('cancelled')
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async () => {
      controller.abort(reason)
      throw new TypeError('aborted')
    }))

    await expect(getOpenCodeConnection(BASE_URL, controller.signal)).rejects.toBe(reason)
    await expect(getOpenCodeConnection(BASE_URL, controller.signal)).rejects.toBe(reason)
  })

  it.each(['not a url', 'ftp://127.0.0.1:4096'])('refuses the base URL %s', async (baseUrl) => {
    await expect(getOpenCodeConnection(baseUrl)).rejects.toMatchObject({ failureKind: 'unsupported_protocol' })
  })

  it('invalidates a cached answer explicitly', async () => {
    const fetchMock = vi.fn(async () => info())
    vi.stubGlobal('fetch', fetchMock)

    await getOpenCodeConnection(BASE_URL)
    invalidateOpenCodeConnection('not a url')
    await getOpenCodeConnection(BASE_URL)
    invalidateOpenCodeConnection(BASE_URL)
    await getOpenCodeConnection(BASE_URL)

    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('removes a trailing slash run from a configured base path', async () => {
    const fetchMock = vi.fn(async () => info())
    vi.stubGlobal('fetch', fetchMock)

    await getOpenCodeConnection(`${BASE_URL}/opencode///`)

    expect(fetchMock).toHaveBeenCalledWith(`${BASE_URL}/opencode/api/info`, expect.anything())
  })

  it('verifies again when the password changes, spaces included', async () => {
    vi.stubEnv('OPENCODE_PASSWORD', 'secret')
    const authHeaders: HeadersInit[] = []
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      authHeaders.push(init?.headers ?? {})
      return info()
    })
    vi.stubGlobal('fetch', fetchMock)

    await getOpenCodeConnection(BASE_URL)
    vi.stubEnv('OPENCODE_PASSWORD', 'secret ')
    await getOpenCodeConnection(BASE_URL)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(authHeaders.map((headers) => new Headers(headers).get('authorization'))).toEqual([
      header('secret'),
      header('secret '),
    ])
  })

  it('uses a live request for health probes instead of the cached answer', async () => {
    let available = true
    const fetchMock = vi.fn(async () => available ? info() : json({ code: 'service_starting' }, 503))
    vi.stubGlobal('fetch', fetchMock)
    await getOpenCodeConnection(BASE_URL)

    available = false
    await expect(probeOpenCodeConnection(BASE_URL)).rejects.toMatchObject({
      failureKind: 'network',
      status: 503,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('credentialsWereSent', () => {
  it('believes the health result over an environment the supervisor fills in itself', () => {
    vi.stubEnv('OPENCODE_PASSWORD', 'generated-by-the-supervisor')
    expect(credentialsWereSent({ credentialsSent: false })).toBe(false)
    vi.stubEnv('OPENCODE_PASSWORD', '')
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', '')
    expect(credentialsWereSent({ credentialsSent: true })).toBe(true)
  })

  it('falls back to the environment only when the result does not say', () => {
    vi.stubEnv('OPENCODE_PASSWORD', '')
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', '')
    expect(credentialsWereSent({})).toBe(false)
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'secret')
    expect(credentialsWereSent({})).toBe(true)
  })
})

describe('openCodeAuthAdvice', () => {
  it('opens with the phrases the model picker classifies on', () => {
    expect(openCodeAuthAdvice(true)).toMatch(/^OpenCode rejected the configured credentials\./)
    expect(openCodeAuthAdvice(false)).toMatch(/^OpenCode requires a password, and none is configured\./)
  })
})

describe('isSupportedOpenCodeVersion', () => {
  it.each(['2.2.6', 'v2.2.7', '2.3.0', '2.10.0', '2.2.6-beta.1', ' 2.6.7 '])('accepts %s', (version) => {
    expect(isSupportedOpenCodeVersion(version)).toBe(true)
  })

  it.each(['1.19.6', '2.0.0', '2.1.9', '2.2.5', '3.0.0', 'local', '2.2'])('refuses %s', (version) => {
    expect(isSupportedOpenCodeVersion(version)).toBe(false)
  })
})
