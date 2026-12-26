type EnvLike = Record<string, string | undefined>

/**
 * The password OpenCode itself would use: `OPENCODE_PASSWORD`, then its
 * `OPENCODE_SERVER_PASSWORD` fallback. Blank counts as unset, and the value is
 * kept exactly, spaces included.
 */
export function getOpenCodePassword(env: EnvLike = process.env): string | undefined {
  return [env.OPENCODE_PASSWORD, env.OPENCODE_SERVER_PASSWORD].find((value) => value?.trim())
}

/** OpenCode fixes the Basic-auth username to `opencode`. */
export function getOpenCodeBasicAuthHeader(env: EnvLike = process.env): string | undefined {
  const password = getOpenCodePassword(env)
  return password === undefined ? undefined : `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
}

export function hasOpenCodePassword(env: EnvLike = process.env): boolean {
  return getOpenCodePassword(env) !== undefined
}
