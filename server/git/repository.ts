import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DEFAULT_IGNORE_MODE, type IgnoreMode } from '@shared/ignoreMode'
import { gitSucceeds, gitSyncSucceeds, runGitSync, runGitSyncOrThrow } from './runCommand'
import { gitPushEnv } from './push'
export { assertSafeRefName } from './ref'
import { assertSafeRefName } from './ref'
/** Remote operations get the push-sized budget; fetches can transfer a large history. */
export const GIT_FETCH_TIMEOUT_MS = 120_000

/**
 * Every command here is local plumbing except `tryFetchOrigin`, which contacts
 * the remote and is therefore the one asynchronous export in this module.
 */
function runGit(projectPath: string, args: string[]): string {
  return runGitSyncOrThrow(projectPath, args)
}

function gitCommandSucceeds(projectPath: string, args: string[]) {
  return gitSyncSucceeds(projectPath, args)
}

const LOOP_TROOP_EXCLUDE_RULES = [
  '/.looptroop/',
  '/.ticket/',
] as const

/**
 * Where LoopTroop's ignore rules are written when a project is attached.
 *
 * `repo` commits the rules so every clone shares them; `local` keeps them to
 * this checkout only; `skip` writes nothing, for a repository whose ignore
 * rules are managed elsewhere.
 */

export function getCurrentBranch(projectPath: string): string | null {
  try {
    const branch = runGit(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
    if (!branch || branch === 'HEAD') return null
    // Git answers `heads/<branch>` when a tag has the same name.
    const name = /^(refs\/)?heads\//.test(branch)
      ? runGit(projectPath, ['rev-parse', '--symbolic-full-name', 'HEAD']).replace(/^refs\/heads\//, '')
      : branch
    assertSafeRefName(name, 'Current branch')
    return name
  } catch {
    return null
  }
}

export function resolveBaseBranch(projectPath: string): string {
  try {
    const remoteHead = runGit(projectPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
    if (remoteHead.startsWith('origin/')) {
      const branch = remoteHead.slice('origin/'.length)
      assertSafeRefName(branch, 'Detected base branch')
      return branch
    }
  } catch {
    // Fall back to local inspection below.
  }

  const currentBranch = getCurrentBranch(projectPath)
  if (currentBranch) {
    assertSafeRefName(currentBranch, 'Detected base branch')
    return currentBranch
  }

  for (const fallback of ['main', 'master']) {
    if (gitCommandSucceeds(projectPath, ['show-ref', '--verify', '--quiet', `refs/heads/${fallback}`])) {
      return fallback
    }
  }

  throw new Error(`Unable to detect the repository base branch for ${projectPath}`)
}

export function resolveBaseBranchRef(projectPath: string, baseBranch: string): string {
  assertSafeRefName(baseBranch, 'Base branch')
  const remoteRef = `origin/${baseBranch}`
  if (gitCommandSucceeds(projectPath, ['show-ref', '--verify', '--quiet', `refs/remotes/${remoteRef}`])) {
    return remoteRef
  }

  if (gitCommandSucceeds(projectPath, ['show-ref', '--verify', '--quiet', `refs/heads/${baseBranch}`])) {
    return baseBranch
  }

  throw new Error(`Base branch ${baseBranch} does not exist in ${projectPath}`)
}

/**
 * Asynchronous because it reaches the remote: an unreachable or slow origin
 * would otherwise hold the daemon thread for the whole timeout.
 */
export async function tryFetchOrigin(projectPath: string): Promise<boolean> {
  return gitSucceeds(projectPath, ['fetch', '--no-progress', '--prune', 'origin'], {
    timeoutMs: GIT_FETCH_TIMEOUT_MS,
    env: await gitPushEnv(),
  })
}

/**
 * Appends rules to an ignore file, never rewriting what is already there.
 *
 * A repository's .gitignore belongs to its authors, so an existing rule is left
 * alone and unrelated content is preserved byte for byte. The file's own line
 * ending is reused so a checkout on another platform is not rewritten wholesale.
 */
function appendIgnoreRules(targetPath: string, rules: readonly string[]): boolean {
  const raw = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : ''
  const normalized = raw.replace(/\r\n/g, '\n')
  const existingRules = new Set(normalized.split('\n'))
  const newline = raw.includes('\r\n') ? '\r\n' : '\n'

  let next = raw
  for (const rule of rules) {
    if (existingRules.has(rule)) continue
    const separator = next.length === 0 || next.endsWith('\n') ? '' : newline
    next = `${next}${separator}${rule}${newline}`
    existingRules.add(rule)
  }
  if (next === raw && raw.length > 0 && !raw.endsWith('\n')) {
    next = `${raw}${newline}`
  }

  if (next === raw) return false

  mkdirSync(dirname(targetPath), { recursive: true })
  writeFileSync(targetPath, next, 'utf8')
  return true
}

export function ensureLocalGitExclude(projectPath: string, rules: string | readonly string[] = LOOP_TROOP_EXCLUDE_RULES) {
  const excludeGitPath = runGit(projectPath, ['rev-parse', '--git-path', 'info/exclude'])
  const excludePath = resolve(projectPath, excludeGitPath)
  appendIgnoreRules(excludePath, Array.isArray(rules) ? rules : [rules as string])
}

/** Writes the rules into the repository's own .gitignore, so clones inherit them. */
function ensureRepoGitignore(projectPath: string, rules: readonly string[] = LOOP_TROOP_EXCLUDE_RULES) {
  appendIgnoreRules(resolve(projectPath, '.gitignore'), rules)
}

export function applyIgnoreMode(
  projectPath: string,
  mode: IgnoreMode = DEFAULT_IGNORE_MODE,
  rules: readonly string[] = LOOP_TROOP_EXCLUDE_RULES,
): void {
  if (mode === 'skip') return
  if (mode === 'repo') {
    ensureRepoGitignore(projectPath, rules)
    return
  }
  ensureLocalGitExclude(projectPath, rules)
}

/** True when every rule is already ignored, whichever file provides it. */
export function areLoopTroopPathsIgnored(projectPath: string): boolean {
  // The leading slash is a pattern anchor and has to go, but the trailing one
  // stays: it is what tells check-ignore the path is a directory. Without it
  // a directory-only rule matches nothing until the directory exists on disk,
  // so a correctly-configured project would be reported as unprotected right
  // up until the moment it stopped mattering.
  const candidates = LOOP_TROOP_EXCLUDE_RULES.map((rule) => rule.replace(/^\//, ''))
  // One process for all of them: git prints the ignored ones. `--quiet` takes a single path only.
  const result = runGitSync(projectPath, ['check-ignore', ...candidates])
  const ignored = new Set(result.stdout.split(/\r?\n/))
  return result.ok && candidates.every((candidate) => ignored.has(candidate))
}
