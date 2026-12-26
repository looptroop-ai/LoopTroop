import { createHash } from 'node:crypto'
import { getOpenCodeBasicAuthHeader, hasOpenCodePassword } from '../../shared/opencodeAuth'

export type OpenCodeFailureKind = 'authentication' | 'unsupported_protocol' | 'network'

export interface OpenCodeConnection {
  version: string
  headers: Record<string, string>
}

export class OpenCodeConnectionError extends Error {
  /**
   * Set on an authentication failure: whether LoopTroop put a password on the
   * wire. Read rather than the environment, which the supervisor fills with a
   * generated password before it launches its own server.
   */
  credentialsSent?: boolean

  constructor(
    readonly failureKind: OpenCodeFailureKind,
    message: string,
    readonly status?: number,
    readonly canStartManagedServer = false,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'OpenCodeConnectionError'
  }
}

const CONNECTION_TIMEOUT_MS = 2_000

/**
 * Older OpenCode 2 releases allow remote code execution through `/api/fs/read/`
 * (GHSA-6rrh-crf8-pfvx), so LoopTroop refuses them.
 */
const MINIMUM_VERSION = [2, 2, 6] as const
export const MINIMUM_OPENCODE_VERSION = MINIMUM_VERSION.join('.')

/** An OpenCode 2 release at or above the minimum; a prerelease counts as its release. */
export function isSupportedOpenCodeVersion(version: string): boolean {
  const parsed = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim())
  if (!parsed) return false
  const [, major, minor, patch] = parsed.map(Number) as [number, number, number, number]
  return major === MINIMUM_VERSION[0]
    && (minor > MINIMUM_VERSION[1] || (minor === MINIMUM_VERSION[1] && patch >= MINIMUM_VERSION[2]))
}
const connectionCache = new Map<string, { origin: string; value: OpenCodeConnection }>()

function cacheIdentity(baseUrl: string, authorization: string | undefined) {
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch (cause) {
    throw new OpenCodeConnectionError('unsupported_protocol', 'OpenCode base URL is invalid.', undefined, false, { cause })
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new OpenCodeConnectionError('unsupported_protocol', 'OpenCode base URL must use HTTP or HTTPS.')
  }
  const origin = parsed.origin
  let pathEnd = parsed.pathname.length
  while (pathEnd > 0 && parsed.pathname[pathEnd - 1] === '/') pathEnd -= 1
  const base = `${origin}${parsed.pathname.slice(0, pathEnd)}`
  // Hash the exact wire credential, so a password that differs only in the spaces
  // OpenCode preserves is a different connection.
  const fingerprint = createHash('sha256').update(authorization ?? '').digest('hex')
  return { origin, base, key: `${base}\u0000${fingerprint}` }
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(CONNECTION_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  if ('code' in error && typeof error.code === 'string') return error.code
  if ('cause' in error) return errorCode(error.cause)
  return undefined
}

async function request(
  url: string,
  authorization: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  try {
    return await fetch(url, {
      redirect: 'manual',
      ...(authorization ? { headers: { Authorization: authorization } } : {}),
      signal: requestSignal(signal),
    })
  } catch (cause) {
    if (signal?.aborted) throw signal.reason
    const code = errorCode(cause)
    throw new OpenCodeConnectionError(
      'network',
      'Could not reach the OpenCode server.',
      undefined,
      code === 'ECONNREFUSED',
      { cause },
    )
  }
}

function responseError(response: Response, kind: OpenCodeFailureKind, description: string): OpenCodeConnectionError {
  return new OpenCodeConnectionError(kind, `${description} (HTTP ${response.status}).`, response.status)
}

/**
 * A 401 or 403. Worded by whether LoopTroop sent a password at all: "rejected
 * the configured credentials" sent people hunting for a configuration they had
 * never written, when an OpenCode v2 started by hand had simply made up its own.
 */
function authFailure(response: Response, credentialsSent: boolean): OpenCodeConnectionError {
  const error = responseError(response, 'authentication', credentialsSent
    ? 'OpenCode rejected the configured credentials'
    : 'OpenCode requires a password, and none is configured')
  error.credentialsSent = credentialsSent
  return error
}

/**
 * Whether LoopTroop put a password on the wire, for a health result that
 * refused it. The result says so; the environment is only a fallback for one
 * that does not, because the supervisor fills it with a generated password
 * before launching its own server, and it then says "configured" for a
 * password nobody configured. One reading, so every surface words a refusal
 * the same way.
 */
export function credentialsWereSent(health: { credentialsSent?: boolean }): boolean {
  return health.credentialsSent ?? hasOpenCodePassword(process.env)
}

/**
 * What to do about a server that refused LoopTroop, for the surfaces inside
 * the app: the model screen (`/models`), the interview phase and the setup
 * notice (the `advice` of `/health/opencode`). `doctor` and the supervisor word
 * their own, because they can also offer dropping a configured base URL.
 * The two openings are the phrases the model picker classifies on.
 */
export function openCodeAuthAdvice(credentialsSent: boolean): string {
  return credentialsSent
    ? 'OpenCode rejected the configured credentials. Check OPENCODE_PASSWORD, then run `looptroop restart`.'
    : 'OpenCode requires a password, and none is configured. Set OPENCODE_PASSWORD to that server\'s password, '
      + 'then run `looptroop restart`.'
}

/** Anything that is not OpenCode 2 is refused, including OpenCode 1. */
function requiresOpenCode2(response: Response, cause?: unknown): OpenCodeConnectionError {
  return new OpenCodeConnectionError(
    'unsupported_protocol',
    `LoopTroop requires OpenCode 2, and this server did not answer /api/info as one (HTTP ${response.status}).`,
    response.status,
    false,
    cause === undefined ? undefined : { cause },
  )
}

async function readVersion(response: Response): Promise<string> {
  let body: unknown
  let cause: unknown
  if (/^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    try {
      body = await response.json()
    } catch (error) {
      cause = error
    }
  }
  const { version, pid } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  if (typeof version !== 'string' || !/^v?2\.\d+\.\d+(?:[-+].*)?$/.test(version.trim())
    || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    throw requiresOpenCode2(response, cause)
  }
  if (!isSupportedOpenCodeVersion(version)) {
    throw responseError(response, 'unsupported_protocol',
      `LoopTroop requires OpenCode ${MINIMUM_OPENCODE_VERSION} or newer, and this server is ${version}. `
      + 'Older releases allow remote code execution (GHSA-6rrh-crf8-pfvx); run `opencode upgrade`')
  }
  return version
}

async function probe(base: string, authorization: string | undefined, signal?: AbortSignal): Promise<OpenCodeConnection> {
  const response = await request(`${base}/api/info`, authorization, signal)
  if (response.status === 401 || response.status === 403) throw authFailure(response, authorization !== undefined)
  if (response.status >= 300 && response.status < 400) {
    throw responseError(response, 'unsupported_protocol', 'OpenCode info probe redirected')
  }
  if (response.status >= 500) throw responseError(response, 'network', 'OpenCode info probe failed')
  if (!response.ok) throw requiresOpenCode2(response)
  return {
    version: await readVersion(response),
    headers: authorization ? { Authorization: authorization } : {},
  }
}

/** Verifies the OpenCode server once per origin and credential. */
export async function getOpenCodeConnection(baseUrl: string, signal?: AbortSignal): Promise<OpenCodeConnection> {
  if (signal?.aborted) throw signal.reason
  const authorization = getOpenCodeBasicAuthHeader()
  const identity = cacheIdentity(baseUrl, authorization)
  const cached = connectionCache.get(identity.key)
  if (cached) return { ...cached.value, headers: { ...cached.value.headers } }
  const value = await probe(identity.base, authorization, signal)
  connectionCache.set(identity.key, { origin: identity.origin, value })
  return { ...value, headers: { ...value.headers } }
}

/** A live probe that must not mistake a cached answer for current health. */
export async function probeOpenCodeConnection(baseUrl: string, signal?: AbortSignal): Promise<OpenCodeConnection> {
  invalidateOpenCodeConnection(baseUrl)
  return getOpenCodeConnection(baseUrl, signal)
}

/** Forget a verified server when settings change or an owned server restarts. */
export function invalidateOpenCodeConnection(baseUrl?: string): void {
  if (baseUrl === undefined) {
    connectionCache.clear()
    return
  }
  let origin: string
  try {
    origin = new URL(baseUrl).origin
  } catch {
    return
  }
  for (const [key, value] of connectionCache) {
    if (value.origin === origin) connectionCache.delete(key)
  }
}
