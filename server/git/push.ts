import { getErrorMessage } from '@shared/typeGuards'
import { COMMAND_AVAILABILITY_TIMEOUT_MS, runCommand, runGitOrThrow } from './runCommand'
import { assertSafeRefName } from './ref'

/**
 * How long a `git push` is given before it is treated as stalled.
 *
 * One number for the whole codebase: every push goes to the same remote over
 * the same network, so a second timeout would mean one of the two is wrong and
 * nothing saying which.
 */
export const GIT_PUSH_TIMEOUT_MS = 120_000

/**
 * Lets `git push` use the token `gh` was given, when there is nothing else.
 *
 * `gh` reads `GH_TOKEN` from the environment; git does not. Prompting is off
 * here by design, so on a machine whose only credential is that variable — a
 * container being the obvious one — every `gh` call works and the push that
 * follows fails asking for a password it cannot request. Pointing git at `gh`'s
 * own credential helper closes that gap without writing anything to disk.
 *
 * Appended after whatever the machine already configures, never replacing it:
 * git tries helpers in order and stops at the first that answers, so an existing
 * working setup still wins and this is only reached when nothing else replies.
 * Silent when there is no token, and silent when `gh` is not installed — adding
 * a helper that cannot run would turn a clear "no credentials" into a confusing
 * helper failure.
 */
async function ghCredentialEnv(baseEnv: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  if (!baseEnv.GH_TOKEN && !baseEnv.GITHUB_TOKEN) return {}
  if (!await ghIsInstalled(baseEnv)) return {}

  // Placed after any GIT_CONFIG_* pairs the environment already carries, rather
  // than at index 0, so this adds a helper instead of overwriting one.
  const rawCount = baseEnv.GIT_CONFIG_COUNT
  if (rawCount !== undefined && !/^\d+$/.test(rawCount)) {
    console.warn('[git] Skipping the GitHub credential helper: GIT_CONFIG_COUNT must be a non-negative integer.')
    return {}
  }
  const index = rawCount === undefined ? 0 : Number(rawCount)
  if (!Number.isSafeInteger(index) || index >= Number.MAX_SAFE_INTEGER) {
    console.warn('[git] Skipping the GitHub credential helper: GIT_CONFIG_COUNT is too large.')
    return {}
  }
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: 'credential.https://github.com.helper',
    [`GIT_CONFIG_VALUE_${index}`]: '!gh auth git-credential',
  }
}

/** Asynchronous: `gh --version` takes hundreds of milliseconds, and this runs before every remote git call. */
async function ghIsInstalled(baseEnv: NodeJS.ProcessEnv): Promise<boolean> {
  return (await runCommand('gh', ['--version'], {
    timeoutMs: COMMAND_AVAILABILITY_TIMEOUT_MS,
    env: baseEnv,
    log: false,
  })).ok
}

/**
 * The environment every remote git call needs, exported for the other ones.
 *
 * `gh` reads `GH_TOKEN`; git does not. Prompting is off here by design, so on
 * a machine whose only credential is that variable — a container being the
 * obvious one — every `gh` call works and a `git fetch` or `git push` that
 * follows fails asking for a password it cannot request. The branch push, the
 * squashed-candidate push, ticket-setup's origin fetch and delivery's two
 * remote fetches all have to agree, or the one that does not is the one that
 * stalls.
 */
export function gitPushEnv(baseEnv: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  return ghCredentialEnv(baseEnv)
}

/**
 * Every command in this module reaches the remote, so all of them are async:
 * a stalled push or `ls-remote` would otherwise hold the daemon thread for the
 * full two minutes.
 */
async function runGit(projectPath: string, args: string[]): Promise<string> {
  return runGitOrThrow(projectPath, args, { timeoutMs: GIT_PUSH_TIMEOUT_MS, env: await gitPushEnv() })
}

export interface PushBranchRefResult {
  pushed: boolean
  error?: string
}

/**
 * How many times a `git push` is attempted before the failure is reported.
 *
 * A push is the one git operation that reaches a network, and the reason it
 * fails is usually transient. One count for the whole codebase, for the same
 * reason as the timeout above.
 */
export const GIT_PUSH_MAX_RETRIES = 3

interface PushBranchRefParams {
  projectPath: string
  destinationBranch: string
  sourceRef?: string
  remote?: string
  forceWithLease?: boolean
  maxRetries?: number
  bypassHooks?: boolean
}

async function readRemoteBranchSha(projectPath: string, remote: string, branch: string): Promise<string | null> {
  const stdout = await runGit(projectPath, ['ls-remote', '--heads', remote, `refs/heads/${branch}`])
  const [line] = stdout.split('\n').filter(Boolean)
  if (!line) return null

  const [sha] = line.split(/\s+/)
  return sha?.trim() || null
}

export async function pushBranchRef({
  projectPath,
  destinationBranch,
  sourceRef = 'HEAD',
  remote = 'origin',
  forceWithLease = false,
  maxRetries = GIT_PUSH_MAX_RETRIES,
  bypassHooks = false,
}: PushBranchRefParams): Promise<PushBranchRefResult> {
  try {
    assertSafeRefName(destinationBranch, 'Destination branch')
    assertSafeRefName(sourceRef, 'Source ref')
    assertSafeRefName(remote, 'Git remote')
  } catch (error) {
    return { pushed: false, error: getErrorMessage(error) }
  }
  const refspec = `${sourceRef}:refs/heads/${destinationBranch}`
  let leaseArg: string[] = []

  try {
    if (forceWithLease) {
      const expectedRemoteSha = await readRemoteBranchSha(projectPath, remote, destinationBranch)
      leaseArg = [`--force-with-lease=refs/heads/${destinationBranch}:${expectedRemoteSha ?? ''}`]
    }
  } catch (error) {
    return {
      pushed: false,
      error: getErrorMessage(error),
    }
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await runGit(projectPath, ['push', ...(bypassHooks ? ['--no-verify'] : []), ...leaseArg, remote, refspec])
      return { pushed: true }
    } catch (error) {
      const detail = getErrorMessage(error)
      if (attempt === maxRetries) {
        return {
          pushed: false,
          error: `git push failed after ${maxRetries} attempts: ${detail}`,
        }
      }
    }
  }

  return { pushed: false, error: 'push failed' }
}
