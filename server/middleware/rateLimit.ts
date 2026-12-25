import type { Context, Next } from 'hono'

export const RATE_LIMIT_WINDOW_MS = 60_000
export const GENERAL_RATE_LIMIT_MAX = 200
export const WRITE_RATE_LIMIT_MAX = 120
export const AUTOSAVE_RATE_LIMIT_MAX = 300
export const RATE_LIMIT_MAX_BUCKETS = 1_000

const LOCAL_CLIENT_IP = 'local'
const MILLISECONDS_PER_SECOND = 1_000
const MIN_RETRY_AFTER_SECONDS = 1
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export type RateLimitBucketKind = 'read' | 'write' | 'autosave'

interface RateLimitBucket {
  count: number
  resetAt: number
}

export interface ApiRateLimitOptions {
  windowMs?: number
  readLimitMax?: number
  writeLimitMax?: number
  autosaveLimitMax?: number
  maxBuckets?: number
  trustProxy?: boolean
  buckets?: Map<string, RateLimitBucket>
  now?: () => number
}

function getClientIp(c: Context, shouldTrustProxy: boolean): string {
  if (!shouldTrustProxy) return LOCAL_CLIENT_IP
  const forwardedFor = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
  return forwardedFor || c.req.header('x-real-ip')?.trim() || LOCAL_CLIENT_IP
}

function isAutosaveRequest(c: Context): boolean {
  return c.req.method === 'PUT' && /\/api\/tickets\/[^/]+\/ui-state$/.test(c.req.path)
}

export function classifyRateLimitBucket(c: Context): RateLimitBucketKind {
  if (isAutosaveRequest(c)) return 'autosave'
  return WRITE_METHODS.has(c.req.method) ? 'write' : 'read'
}

export function createApiRateLimitMiddleware(options: ApiRateLimitOptions = {}) {
  const windowMs = options.windowMs ?? RATE_LIMIT_WINDOW_MS
  const readLimitMax = options.readLimitMax ?? GENERAL_RATE_LIMIT_MAX
  const writeLimitMax = options.writeLimitMax ?? WRITE_RATE_LIMIT_MAX
  const autosaveLimitMax = options.autosaveLimitMax ?? AUTOSAVE_RATE_LIMIT_MAX
  const maxBuckets = options.maxBuckets ?? RATE_LIMIT_MAX_BUCKETS
  const shouldTrustProxy = options.trustProxy ?? process.env.LOOPTROOP_TRUST_PROXY === '1'
  const buckets = options.buckets ?? new Map<string, RateLimitBucket>()
  const nowFn = options.now ?? Date.now
  let lastPrunedAt = 0

  function pruneExpiredBuckets(now: number) {
    if (now - lastPrunedAt < windowMs && buckets.size <= maxBuckets) return
    lastPrunedAt = now
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key)
    }

    while (buckets.size > maxBuckets) {
      const oldestKey = buckets.keys().next().value as string | undefined
      if (!oldestKey) break
      buckets.delete(oldestKey)
    }
  }

  return async (c: Context, next: Next) => {
    // Liveness probes must remain available when the normal read budget is exhausted.
    // They are used only to establish reachability; auth middleware still runs afterward.
    if (c.req.method === 'OPTIONS' || (c.req.method === 'GET' && c.req.path === '/api/health')) {
      await next()
      return
    }

    // Another site can load API addresses as images, scripts or frames. Those carry no Origin and no
    // usable credential, so they are refused before they can use up the budget of the signed-in user.
    // A link the user follows (a top-level document) is left to authentication, as before.
    if (
      c.req.header('origin') === undefined
      && c.req.header('sec-fetch-site') === 'cross-site'
      && c.req.header('sec-fetch-dest') !== 'document'
    ) {
      return c.json({ error: 'Forbidden: cross-origin requests are not accepted.' }, 403)
    }

    const now = nowFn()
    pruneExpiredBuckets(now)
    const bucketKind = classifyRateLimitBucket(c)
    const limit = bucketKind === 'autosave'
      ? autosaveLimitMax
      : bucketKind === 'write'
        ? writeLimitMax
        : readLimitMax
    const key = `${bucketKind}:${getClientIp(c, shouldTrustProxy)}`
    const currentBucket = buckets.get(key)

    if (!currentBucket || currentBucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs })
      await next()
      return
    }

    if (currentBucket.count >= limit) {
      c.header(
        'Retry-After',
        String(Math.max(MIN_RETRY_AFTER_SECONDS, Math.ceil((currentBucket.resetAt - now) / MILLISECONDS_PER_SECOND))),
      )
      return c.json({ error: 'Too many requests. Please retry shortly.' }, 429)
    }

    currentBucket.count += 1
    await next()
  }
}
