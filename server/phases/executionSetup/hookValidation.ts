import { executeCommand, type CommandExecutionResult } from '../../lib/commandExecutor'
import { detectHostContext } from '../../lib/hostContext'
import { hostContextSchema } from '@shared/hostContext'
import type { ExecutionSetupCommandReceiptPayload, GitHookPolicy } from '../../structuredOutput/types'
import { DEFAULT_GIT_HOOK_POLICY, isGitHookPolicy } from '@shared/gitHookPolicy'
import {
  normalizeCommandSpec,
  renderCommandSpec,
  runtimeEnvironmentSchema,
  type CommandSpec,
  type RuntimeEnvironment,
} from '@shared/commandSpec'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdtempSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { snapshotGitIndex, type GitIndexSnapshot } from '../../git/indexSnapshot'
import { safeAtomicWriteWithin } from '../../io/atomicWrite'
import { openFileNoFollowSync, readFileNoFollowSync } from '../../io/readFile'
import { resolveContainedPath } from '../../lib/containedPath'
import { throwIfAborted } from '../../council/types'
import { ensureSecureDir, resolveAppConfigDir } from '../../lib/appConfigDir'
import { REPO_SCOPE_PATHSPECS } from '../../git/pathspecs'
import { runGitBinarySync, runGitMutation, runGitSync } from '../../git/runCommand'
import { getExecutionSetupCommitExcludedRoots, summarizeWorktreeChanges } from '../../git/worktreeChanges'
import { getErrorMessage, isRecord } from '@shared/typeGuards'
import { COMMAND_OUTPUT_EXCERPT_LENGTH } from '../../lib/constants'

const HOOK_VALIDATION_TIMEOUT_MS = 30_000
const HOOK_VALIDATION_RESTORE_MARKER_OWNER = 'looptroop/git-hook-validation'
const HOOK_VALIDATION_RESTORE_MARKER_SCHEMA_VERSION = 2
const HOOK_VALIDATION_RESTORE_MARKER_DIRECTORY = 'hook-validation'

export interface ValidationCommand {
  id: string
  hook: string
  command: CommandSpec
}

interface WorktreeSnapshot {
  tree: string
  indexTree: string
  /** Exact index bytes for crash recovery, including intent-to-add flags. */
  indexBase64: string | null
  worktreePath: string
  gitDirectory: string
  temporaryDirectory: string
  untrackedPaths: Set<string>
  /** Repeats the file scan taken with the snapshot; true only when it proves no snapshotted file changed. */
  filesUnchanged: () => boolean
  /**
   * The worktree's own index, restored alongside the files.
   *
   * Restoring the worktree alone left a hook that ran `git add` with its paths
   * still staged — the validation was undone on disk and not in the index.
   */
  index: GitIndexSnapshot
}

interface PersistedWorktreeSnapshot {
  schemaVersion: typeof HOOK_VALIDATION_RESTORE_MARKER_SCHEMA_VERSION
  owner: typeof HOOK_VALIDATION_RESTORE_MARKER_OWNER
  worktreePath: string
  gitDirectory: string
  tree: string
  indexTree: string
  /** Exact index bytes, including flags not represented by a tree object. */
  indexBase64: string | null
  untrackedPaths: string[]
  createdAt: string
}

export interface GitHookValidationFileAudit {
  mutated: boolean
  candidatePaths: string[]
  temporaryPaths: string[]
  internalPaths: string[]
}

function worktreeFingerprint(worktreePath: string): string {
  const status = runGitBinarySync(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const diff = runGitBinarySync(worktreePath, ['diff', 'HEAD', '--binary', '--', ...REPO_SCOPE_PATHSPECS])
  return createHash('sha256')
    .update(status.stdout)
    .update(diff.stdout)
    .digest('hex')
}

function buildFileAudit(worktreePath: string, beforeFingerprint: string): GitHookValidationFileAudit {
  const afterFingerprint = worktreeFingerprint(worktreePath)
  if (beforeFingerprint === afterFingerprint) {
    return { mutated: false, candidatePaths: [], temporaryPaths: [], internalPaths: [] }
  }
  const summary = summarizeWorktreeChanges(worktreePath, {
    setupExcludedRoots: getExecutionSetupCommitExcludedRoots(worktreePath),
  })
  return {
    mutated: true,
    candidatePaths: summary.committable.map((entry) => entry.path),
    temporaryPaths: [...summary.setupExcluded, ...summary.generatedNoise].map((entry) => entry.path),
    internalPaths: summary.looptroopExcluded.map((entry) => entry.path),
  }
}

/**
 * The untracked files present now, or null when git could not say.
 *
 * The difference matters: the restore removes every untracked path *not* in
 * the snapshot's set, so treating a failed listing as "there were none" made
 * the restore delete every untracked file that was already there — a timeout
 * or a `maxBuffer` overrun on `ls-files` turning cleanup into data loss. The
 * index half of this snapshot already fails closed; so does this one.
 */
function listUntrackedPaths(worktreePath: string): Set<string> | null {
  const result = runGitBinarySync(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (!result.ok) return null
  return new Set(result.stdout.toString('utf8').split('\0').filter(Boolean))
}

/** Tracked files missing from disk. The snapshot tree leaves them out, so no fingerprint covers them. */
function listDeletedPaths(worktreePath: string): string | null {
  const result = runGitBinarySync(worktreePath, ['ls-files', '--deleted', '-z'])
  return result.ok ? result.stdout.toString('base64') : null
}

/** Files whose timestamps are this close to the scan may change again without a visibly newer one. */
const RECENT_FILE_WINDOW_MS = 3_000

/**
 * Fingerprints every file in the snapshot, or returns null when one cannot be read.
 *
 * Comparing Git trees would not do: they are taken after end-of-line conversion.
 * Any write changes a file's size, modification or change time. Only files
 * touched just before the snapshot, where a coarse clock could hide a second
 * write, also need their bytes hashed.
 */
function fingerprintFiles(worktreePath: string, paths: string[], recentSinceMs: number): string | null {
  const hash = createHash('sha256')
  try {
    for (const path of paths) {
      const absolutePath = resolve(worktreePath, path)
      const stat = lstatSync(absolutePath, { bigint: true })
      hash.update(`${path}\0${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\0`)
      if (stat.mtimeMs < recentSinceMs && stat.ctimeMs < recentSinceMs) continue
      if (stat.isSymbolicLink()) hash.update(readlinkSync(absolutePath))
      else if (stat.isFile()) {
        const fd = openFileNoFollowSync(absolutePath)
        try {
          hash.update(readFileSync(fd))
        } finally {
          closeSync(fd)
        }
      }
    }
    return hash.digest('hex')
  } catch {
    return null
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

/** Git prints one line ending; preserve every other byte of a valid path. */
function removeFinalLineEnding(value: string): string {
  return value.endsWith('\n') ? value.slice(0, -1).replace(/\r$/, '') : value
}

/**
 * A hook runs in the project directory and is allowed to remove project files.
 * Keeping the crash marker there meant the hook could remove the only record of
 * the snapshot it was about to need. The marker is app state, so keep it in the
 * owner-only application directory instead.
 */
export function getHookValidationRestoreMarkerPath(worktreePath: string): string {
  const name = `${createHash('sha256').update(canonicalPath(worktreePath)).digest('hex')}.json`
  return resolve(resolveAppConfigDir(), HOOK_VALIDATION_RESTORE_MARKER_DIRECTORY, name)
}

function equivalentPath(left: string, right: string): boolean {
  const leftPath = canonicalPath(left)
  const rightPath = canonicalPath(right)
  if (process.platform !== 'win32') return leftPath === rightPath
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()
  return normalize(leftPath) === normalize(rightPath)
}

function markerLocation(worktreePath: string): { configDir: string; markerPath: string; relativePath: string } {
  const configDir = resolveAppConfigDir()
  const marker = getHookValidationRestoreMarkerPath(worktreePath)
  return { configDir, markerPath: marker, relativePath: relative(configDir, marker) }
}

function gitIdentity(worktreePath: string): { worktreePath: string; gitDirectory: string } | null {
  const root = runGitSync(worktreePath, ['rev-parse', '--show-toplevel'], { trimOutput: false })
  const directory = runGitSync(worktreePath, ['rev-parse', '--absolute-git-dir'], { trimOutput: false })
  if (!root.ok || !directory.ok) return null
  return {
    worktreePath: canonicalPath(removeFinalLineEnding(root.stdout)),
    gitDirectory: canonicalPath(removeFinalLineEnding(directory.stdout)),
  }
}

function isSafeSnapshotPath(worktreePath: string, path: string): boolean {
  if (!path || isAbsolute(path)) return false
  const absolute = resolve(worktreePath, path)
  const relativePath = relative(resolve(worktreePath), absolute)
  return relativePath !== '..'
    && !relativePath.startsWith('../')
    && !relativePath.startsWith('..\\')
    && !path.includes('\0')
}

function readPersistedWorktreeSnapshot(worktreePath: string):
  | { kind: 'absent' }
  | { kind: 'snapshot'; snapshot: PersistedWorktreeSnapshot }
  | { kind: 'invalid'; reason: string } {
  const location = markerLocation(worktreePath)
  let containedMarkerPath: string
  try {
    // Validate every ancestor before the no-follow read. The app directory is
    // trusted state, but it can be deleted between starts and is recreated by
    // the writer only when a snapshot is successfully persisted.
    if (!existsSync(location.configDir)) return { kind: 'absent' }
    containedMarkerPath = resolveContainedPath(location.configDir, location.relativePath, { allowMissingParents: true, rejectFinalSymlink: true })
  } catch (error) {
    return { kind: 'invalid', reason: `the restore marker path is not contained by the application directory (${getErrorMessage(error)})` }
  }

  let content: string
  try {
    content = readFileNoFollowSync(containedMarkerPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' }
    return { kind: 'invalid', reason: `the restore marker could not be read (${getErrorMessage(error)})` }
  }

  try {
    const parsed: unknown = JSON.parse(content)
    if (!isRecord(parsed)
      || parsed.schemaVersion !== HOOK_VALIDATION_RESTORE_MARKER_SCHEMA_VERSION
      || parsed.owner !== HOOK_VALIDATION_RESTORE_MARKER_OWNER
      || typeof parsed.worktreePath !== 'string'
      || parsed.worktreePath.length === 0
      || typeof parsed.gitDirectory !== 'string'
      || parsed.gitDirectory.length === 0
      || typeof parsed.tree !== 'string'
      || typeof parsed.indexTree !== 'string'
      || !(parsed.indexBase64 === null
        || (typeof parsed.indexBase64 === 'string'
          && /^[A-Za-z0-9+/]*={0,2}$/.test(parsed.indexBase64)))
      || !/^[0-9a-f]{40,64}$/.test(parsed.tree)
      || !/^[0-9a-f]{40,64}$/.test(parsed.indexTree)
      || !Array.isArray(parsed.untrackedPaths)
      || typeof parsed.createdAt !== 'string'
      || !parsed.untrackedPaths.every((path): path is string => typeof path === 'string' && isSafeSnapshotPath(worktreePath, path))) {
      return { kind: 'invalid', reason: 'the restore marker is malformed' }
    }
    return {
      kind: 'snapshot',
      snapshot: {
        schemaVersion: HOOK_VALIDATION_RESTORE_MARKER_SCHEMA_VERSION,
        owner: HOOK_VALIDATION_RESTORE_MARKER_OWNER,
        worktreePath: parsed.worktreePath,
        gitDirectory: parsed.gitDirectory,
        tree: parsed.tree,
        indexTree: parsed.indexTree,
        indexBase64: parsed.indexBase64,
        untrackedPaths: parsed.untrackedPaths,
        createdAt: parsed.createdAt,
      },
    }
  } catch {
    return { kind: 'invalid', reason: 'the restore marker is not valid JSON' }
  }
}

function removePersistedWorktreeSnapshot(worktreePath: string): string | null {
  const location = markerLocation(worktreePath)
  let containedMarkerPath: string
  try {
    if (!existsSync(location.configDir)) return null
    containedMarkerPath = resolveContainedPath(location.configDir, location.relativePath, { allowMissingParents: true, rejectFinalSymlink: true })
  } catch (error) {
    return `the restore marker path is not contained by the application directory (${getErrorMessage(error)})`
  }

  try {
    const stats = lstatSync(containedMarkerPath)
    if (!stats.isFile()) return 'the restore marker is not a regular file'
    unlinkSync(containedMarkerPath)
    return null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return `the restore marker could not be removed (${getErrorMessage(error)})`
  }
}

function persistWorktreeSnapshot(worktreePath: string, snapshot: WorktreeSnapshot): string | null {
  const location = markerLocation(worktreePath)
  const marker: PersistedWorktreeSnapshot = {
    schemaVersion: HOOK_VALIDATION_RESTORE_MARKER_SCHEMA_VERSION,
    owner: HOOK_VALIDATION_RESTORE_MARKER_OWNER,
    worktreePath: snapshot.worktreePath,
    gitDirectory: snapshot.gitDirectory,
    tree: snapshot.tree,
    indexTree: snapshot.indexTree,
    indexBase64: snapshot.indexBase64,
    untrackedPaths: [...snapshot.untrackedPaths],
    createdAt: new Date().toISOString(),
  }
  try {
    ensureSecureDir(location.configDir)
    safeAtomicWriteWithin(
      location.configDir,
      location.relativePath,
      `${JSON.stringify(marker, null, 2)}\n`,
      { mode: 0o600 },
    )
    return null
  } catch (error) {
    return `the restore marker could not be written (${getErrorMessage(error)})`
  }
}

function decodePersistedIndex(indexBase64: string | null): { bytes: Buffer | null; error: string | null } {
  if (indexBase64 === null) return { bytes: null, error: null }
  // Buffer.from(..., 'base64') accepts malformed input by silently dropping
  // bytes. Require canonical padding and a round trip before trusting marker
  // data as an index replacement.
  // The length is checked apart from the characters: a repeated group of four
  // overflowed the regex stack on the index of a large repository.
  if (indexBase64.length === 0
    || indexBase64.length % 4 !== 0
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(indexBase64)) {
    return { bytes: null, error: 'the persisted index is not valid base64' }
  }
  const bytes = Buffer.from(indexBase64, 'base64')
  return bytes.toString('base64') === indexBase64
    ? { bytes, error: null }
    : { bytes: null, error: 'the persisted index is not canonical base64' }
}

function validatePersistedIndex(worktreePath: string, bytes: Buffer | null): string | null {
  if (bytes === null) return null
  let temporaryDirectory: string | null = null
  try {
    temporaryDirectory = mkdtempSync(resolve(tmpdir(), 'looptroop-hook-index-validate-'))
    const temporaryIndex = resolve(temporaryDirectory, 'index')
    writeFileSync(temporaryIndex, bytes, { flag: 'wx', mode: 0o600 })
    const result = runGitSync(worktreePath, ['ls-files', '--cached'], {
      env: { GIT_INDEX_FILE: temporaryIndex },
      log: false,
    })
    return result.ok ? null : `the persisted index is not a valid Git index (${result.errorDetail})`
  } catch (error) {
    return `the persisted index could not be validated (${getErrorMessage(error)})`
  } finally {
    if (temporaryDirectory !== null) rmSync(temporaryDirectory, { recursive: true, force: true })
  }
}

function readGitIndex(gitDirectory: string): { bytes: Buffer | null; error: string | null } {
  const indexPath = resolve(gitDirectory, 'index')
  let fd: number | undefined
  try {
    fd = openFileNoFollowSync(indexPath)
    return { bytes: readFileSync(fd), error: null }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { bytes: null, error: null }
    return { bytes: null, error: `the Git index could not be read (${getErrorMessage(error)})` }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

async function snapshotWorktree(worktreePath: string): Promise<WorktreeSnapshot | null> {
  const identity = gitIdentity(worktreePath)
  if (!identity) return null
  const indexTreeResult = await runGitMutation(worktreePath, ['write-tree'])
  if (!indexTreeResult.ok) return null

  const temporaryDirectory = mkdtempSync(resolve(tmpdir(), 'looptroop-hook-snapshot-'))
  const temporaryIndex = resolve(temporaryDirectory, 'index')
  let indexBase64: string | null = null
  // A copy that throws has to look like a snapshot that could not be taken —
  // the caller's answer to that is `refused`, not an exception — and it must
  // not leave the temporary directory behind on the way out.
  try {
    const sourceIndex = readGitIndex(identity.gitDirectory)
    if (sourceIndex.error) throw new Error(sourceIndex.error)
    if (sourceIndex.bytes !== null) {
      writeFileSync(temporaryIndex, sourceIndex.bytes, { flag: 'wx', mode: 0o600 })
      indexBase64 = sourceIndex.bytes.toString('base64')
    }
  } catch {
    rmSync(temporaryDirectory, { recursive: true, force: true })
    return null
  }
  const env = { GIT_INDEX_FILE: temporaryIndex }
  if (!existsSync(temporaryIndex)) {
    if (!(await runGitMutation(worktreePath, ['read-tree', '--empty'], { env })).ok) {
      rmSync(temporaryDirectory, { recursive: true, force: true })
      return null
    }
  }
  const staged = await runGitMutation(worktreePath, ['add', '-A', '--', '.'], { env })
  const tree = staged.ok ? await runGitMutation(worktreePath, ['write-tree'], { env }) : null
  const treeId = tree?.ok ? tree.stdout : ''
  if (!treeId) {
    rmSync(temporaryDirectory, { recursive: true, force: true })
    return null
  }
  // Neither half is optional. Restoring files while leaving a hook's `git add`
  // staged is not a restore, and a snapshot that cannot say which untracked
  // files were already there cannot tell a hook's leftovers from the
  // operator's. Either way the caller refuses to run rather than run
  // unprotected.
  const untrackedPaths = listUntrackedPaths(worktreePath)
  const snapshotPaths = runGitBinarySync(identity.worktreePath, ['ls-files', '-z'], { env })
  const paths = snapshotPaths.ok ? snapshotPaths.stdout.toString('utf8').split('\0').filter(Boolean) : null
  const recentSinceMs = Date.now() - RECENT_FILE_WINDOW_MS
  const fingerprint = paths && fingerprintFiles(identity.worktreePath, paths, recentSinceMs)
  const deletedPaths = listDeletedPaths(identity.worktreePath)
  const index = untrackedPaths ? snapshotGitIndex(worktreePath) : null
  if (!index || !untrackedPaths) {
    index?.dispose()
    rmSync(temporaryDirectory, { recursive: true, force: true })
    return null
  }

  return {
    tree: treeId,
    indexTree: indexTreeResult.stdout.trim(),
    indexBase64,
    worktreePath: identity.worktreePath,
    gitDirectory: identity.gitDirectory,
    temporaryDirectory,
    untrackedPaths,
    filesUnchanged: () => fingerprint !== null
      && deletedPaths !== null
      && listDeletedPaths(identity.worktreePath) === deletedPaths
      && fingerprintFiles(identity.worktreePath, paths!, recentSinceMs) === fingerprint,
    index,
  }
}

/** Restores the complete index, not only the tree it currently describes. */
function restorePersistedIndex(gitDirectory: string, indexBytes: Buffer | null): string | null {
  const indexPath = resolve(gitDirectory, 'index')
  try {
    if (indexBytes === null) {
      rmSync(indexPath, { force: true })
      return null
    }
    const current = lstatSync(indexPath)
    if (!current.isFile() || current.isSymbolicLink()) return 'the Git index is not a regular file'
    const temporaryDirectory = mkdtempSync(resolve(gitDirectory, '.looptroop-hook-index-'))
    const temporaryIndex = resolve(temporaryDirectory, 'index')
    try {
      writeFileSync(temporaryIndex, indexBytes, { flag: 'wx', mode: 0o600 })
      renameSync(temporaryIndex, indexPath)
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
    return null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && indexBytes !== null) {
      return 'the Git index could not be found'
    }
    return `the exact Git index could not be restored (${getErrorMessage(error)})`
  }
}

/**
 * Replays a snapshot left by a process that died while a hook was running.
 * New untracked paths have no durable owner after a crash, so they stay on
 * disk and the next validation is refused until the ambiguity is resolved.
 */
async function recoverPersistedWorktreeSnapshot(worktreePath: string): Promise<string | null> {
  const persisted = readPersistedWorktreeSnapshot(worktreePath)
  if (persisted.kind === 'absent') return null
  if (persisted.kind === 'invalid') return persisted.reason

  const identity = gitIdentity(worktreePath)
  if (!identity) return 'the worktree identity could not be read'
  if (!equivalentPath(persisted.snapshot.worktreePath, identity.worktreePath)
    || !equivalentPath(persisted.snapshot.gitDirectory, identity.gitDirectory)) {
    return 'the restore marker belongs to a different worktree'
  }

  const persistedIndex = decodePersistedIndex(persisted.snapshot.indexBase64)
  if (persistedIndex.error) return persistedIndex.error
  const invalidPersistedIndex = validatePersistedIndex(worktreePath, persistedIndex.bytes)
  if (invalidPersistedIndex) return invalidPersistedIndex
  const currentIndex = readGitIndex(identity.gitDirectory)
  if (currentIndex.error) return currentIndex.error

  const failures: string[] = []
  const currentUntracked = listUntrackedPaths(worktreePath)
  if (!currentUntracked) {
    return 'untracked cleanup could not be attributed safely because the worktree could not be listed'
  }
  const known = new Set(persisted.snapshot.untrackedPaths)
  const additions = [...currentUntracked].filter((path) => !known.has(path))
  if (additions.length > 0) {
    return `untracked paths could not be attributed safely: ${additions.join(', ')}; remove or resolve them before retrying recovery`
  }

  // Never restore a durable snapshot over edits made after the process that
  // created it died. The old order restored first and checked for unknown files
  // afterwards, which could silently discard both tracked edits and staged
  // intent. A non-zero diff is an ambiguity, not permission to overwrite.
  const currentIndexTree = runGitSync(worktreePath, [
    'diff',
    '--cached',
    '--quiet',
    persisted.snapshot.indexTree,
    '--',
    ...REPO_SCOPE_PATHSPECS,
  ])
  if (!currentIndexTree.ok && currentIndexTree.status !== 1) {
    failures.push(`index snapshot comparison failed: ${currentIndexTree.errorDetail}`)
  } else if (currentIndexTree.status === 1) {
    failures.push('the index changed after the restore marker was written')
  }
  const indexMatches = persistedIndex.bytes === null
    ? currentIndex.bytes === null
    : currentIndex.bytes !== null && currentIndex.bytes.equals(persistedIndex.bytes)
  if (!indexMatches) failures.push('the exact index bytes changed after the restore marker was written')
  const currentWorktree = runGitSync(worktreePath, [
    'diff',
    '--quiet',
    persisted.snapshot.tree,
    '--',
    ...REPO_SCOPE_PATHSPECS,
  ])
  if (!currentWorktree.ok && currentWorktree.status !== 1) {
    failures.push(`worktree snapshot comparison failed: ${currentWorktree.errorDetail}`)
  } else if (currentWorktree.status === 1) {
    failures.push('tracked worktree files changed after the restore marker was written')
  }
  if (failures.length > 0) {
    return `${failures.join('; ')}; the restore marker was retained and no files were changed`
  }

  const restoredIndex = await runGitMutation(worktreePath, ['read-tree', persisted.snapshot.indexTree])
  if (!restoredIndex.ok) failures.push(`index restore failed: ${restoredIndex.errorDetail}`)
  const exactIndexFailure = restorePersistedIndex(identity.gitDirectory, persistedIndex.bytes)
  if (exactIndexFailure) failures.push(`exact index restore failed: ${exactIndexFailure}`)
  // The comparison above leaves out LoopTroop's own directories. When nothing
  // differs at all, a checkout could only rewrite line endings.
  const unchanged = runGitSync(worktreePath, ['diff', '--quiet', persisted.snapshot.tree, '--', '.']).ok
  const restoredWorktree = unchanged ? null : await runGitMutation(worktreePath, [
    'restore',
    '--source',
    persisted.snapshot.tree,
    '--worktree',
    '--',
    '.',
  ])
  if (restoredWorktree && !restoredWorktree.ok) failures.push(`worktree restore failed: ${restoredWorktree.errorDetail}`)

  if (failures.length > 0) {
    return failures.join('; ')
  }
  return removePersistedWorktreeSnapshot(worktreePath)
}

/**
 * Puts the worktree and the index back, and reports whether it managed to.
 *
 * Never throws. It runs in a `finally` over a validation failure or a
 * cancellation, and an exception there would replace the error the operator
 * actually needs to read with one about the cleanup.
 */
async function restoreWorktreeSnapshot(worktreePath: string, snapshot: WorktreeSnapshot): Promise<string | null> {
  const failures: string[] = []
  try {
    try {
      snapshot.index.restore()
    } catch (error) {
      failures.push(`index restore failed: ${getErrorMessage(error)}`)
    }
    // Attempted even when the index restore failed: half a restore is better
    // than none, and both failures are reported.
    // Skipped when no file changed: checking uncommitted files out again applies
    // end-of-line conversion, which rewrites LF files as CRLF under autocrlf.
    const restored = snapshot.filesUnchanged()
      ? null
      : await runGitMutation(worktreePath, ['restore', '--source', snapshot.tree, '--worktree', '--', '.'])
    if (restored && !restored.ok) failures.push(`worktree restore failed: ${restored.errorDetail}`)
    // A listing that fails here means the same thing it means at snapshot time:
    // we cannot tell what a hook added from what was already there. Removing
    // nothing leaves hook output behind and says so; removing everything not in
    // a set we could not build would delete the operator's files.
    const currentUntracked = listUntrackedPaths(worktreePath)
    if (!currentUntracked) {
      failures.push('untracked cleanup skipped: the worktree could not be listed')
    }
    for (const path of currentUntracked ?? []) {
      if (snapshot.untrackedPaths.has(path)) continue
      const absolutePath = resolve(worktreePath, path)
      const relativePath = relative(resolve(worktreePath), absolutePath)
      if (
        isAbsolute(path)
        || relativePath === '..'
        || relativePath.startsWith('../')
        || relativePath.startsWith('..\\')
      ) continue
      rmSync(absolutePath, { recursive: true, force: true })
    }
  } catch (error) {
    failures.push(`worktree cleanup failed: ${getErrorMessage(error)}`)
  } finally {
    // Once the worktree and index are restored, the durable marker no longer
    // protects anything. Remove it before best-effort temporary cleanup: a
    // harmless temp-directory error must not make a later start replay an old
    // snapshot over edits made after this run.
    const restoreFailureCount = failures.length
    if (restoreFailureCount === 0) {
      const markerFailure = removePersistedWorktreeSnapshot(worktreePath)
      if (markerFailure) failures.push(markerFailure)
    }
    // Cleanup is reported, never thrown: this runs over a validation failure or
    // an abort, and an exception here would replace the error the operator
    // needs with one about a temporary directory.
    try {
      snapshot.index.dispose()
    } catch (error) {
      failures.push(`index snapshot cleanup failed: ${getErrorMessage(error)}`)
    }
    try {
      rmSync(snapshot.temporaryDirectory, { recursive: true, force: true })
    } catch (error) {
      failures.push(`snapshot directory cleanup failed: ${getErrorMessage(error)}`)
    }
  }
  return failures.length > 0 ? failures.join('; ') : null
}

function readProfileValidation(content: string): {
  policy: GitHookPolicy
  commands: ValidationCommand[]
  runtimeEnvironment?: RuntimeEnvironment
} | null {
  try {
    const value = JSON.parse(content) as Record<string, unknown>
    const hooks = (value.git_hooks ?? value.gitHooks) as Record<string, unknown> | undefined
    const policy = hooks?.policy
    if (!isGitHookPolicy(policy)) return null
    // The host the profile was written and approved on, not whatever is running
    // now. Re-detecting rewrote an approved hook command's quoting for the
    // current platform, so a command approved on one host ran as something else
    // on another.
    const parsedHost = hostContextSchema.safeParse(value.host_context ?? value.hostContext)
    const hostContext = parsedHost.success ? parsedHost.data : detectHostContext()
    const rawCommands = hooks?.validation_commands ?? hooks?.validationCommands
    const commands = Array.isArray(rawCommands) ? rawCommands.flatMap((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
      const command = entry as Record<string, unknown>
      if (typeof command.id !== 'string' || typeof command.hook !== 'string') return []
      try {
        return [{
          id: command.id,
          hook: command.hook,
          command: normalizeCommandSpec(command.command, hostContext).command,
        }]
      } catch {
        return []
      }
    }) : []
    const runtimeEnvironment = runtimeEnvironmentSchema.safeParse(
      value.runtime_environment ?? value.runtimeEnvironment,
    )
    return {
      policy,
      commands,
      ...(runtimeEnvironment.success ? { runtimeEnvironment: runtimeEnvironment.data } : {}),
    }
  } catch {
    return null
  }
}

/**
 * Runs one approved Git-hook validation command and scores it.
 *
 * Both hook-validation paths — this module's explicit validator and the
 * execution-setup profile validator — ran their own copy of this, deriving the
 * status and building the receipt slightly differently. What they should never
 * differ on is what "passed", "failed" and "timed out" mean for the same
 * command. What they legitimately differ on is settled by
 * `runGitHookValidationCommands` below, as options rather than as two loops.
 */
export interface GitHookValidationCommandOutcome {
  status: 'passed' | 'failed' | 'timed_out'
  outputExcerpt: string
  receipt: ExecutionSetupCommandReceiptPayload
  result: CommandExecutionResult
}

export async function runGitHookValidationCommand(input: {
  id: string
  command: CommandSpec
  worktreePath: string
  runtimeEnvironment?: RuntimeEnvironment | undefined
  /** Applied only when the command does not carry one of its own. */
  timeoutMs: number
  /** Aborting stops the command and rejects, once its processes are gone. */
  signal?: AbortSignal | undefined
}): Promise<GitHookValidationCommandOutcome> {
  const command = input.command.timeoutMs
    ? input.command
    : { ...input.command, timeoutMs: input.timeoutMs }
  const result = await executeCommand(command, {
    repoRoot: input.worktreePath,
    ...(input.runtimeEnvironment ? { runtimeEnvironment: input.runtimeEnvironment } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  })
  // A command killed by the cancellation did not fail its validation.
  throwIfAborted(input.signal)
  const outputExcerpt = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n').slice(0, COMMAND_OUTPUT_EXCERPT_LENGTH)
  const status = result.timedOut ? 'timed_out' as const : result.exitCode === 0 ? 'passed' as const : 'failed' as const
  return {
    status,
    outputExcerpt,
    result,
    receipt: {
      id: input.id,
      command: input.command,
      status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      outputExcerpt,
    },
  }
}

/**
 * Runs a list of approved hook validation commands, once, for both callers.
 *
 * The two paths were two loops that had drifted: one stopped at the first
 * failure, snapshotted the worktree and audited what the commands changed; the
 * other ran every command, snapshotted nothing and audited nothing. Neither
 * behaviour is wrong — the explicit validator is a check that must leave no
 * trace, and the setup-profile validator runs commands that are *supposed* to
 * change the workspace — so the differences are options here rather than
 * duplicated code. What is shared is the part that had no business differing:
 * ordering, cancellation, scoring, receipts and restoration.
 *
 * Message wording and policy routing stay with the callers. They are not the
 * same operation and their operators read them in different places.
 */
export interface GitHookValidationRunOptions {
  commands: readonly ValidationCommand[]
  worktreePath: string
  runtimeEnvironment?: RuntimeEnvironment | undefined
  /** Stop after the first command that does not pass. */
  stopOnFirstFailure: boolean
  /**
   * Snapshot the worktree and index and put both back when the run ends.
   *
   * Fail-closed: when the snapshot cannot be taken the run is refused rather
   * than performed unprotected, because there would be nothing to undo it with.
   */
  protectWorktree: boolean
  /** Record what the commands changed on disk, before anything is restored. */
  auditFileMutation: boolean
  /**
   * The timeout for the command about to run, or null to end the run because
   * the caller's own deadline has passed.
   */
  nextTimeoutMs: (command: ValidationCommand) => number | null
  /** Cancels the run, stopping the command in progress. Anything protected is still restored. */
  signal?: AbortSignal | undefined
  /** Throws to cancel the run. Called before each command. */
  throwIfCancelled?: (() => void) | undefined
  /** True to end the run after the command that has just finished. */
  stopAfterCommand?: ((command: ValidationCommand) => boolean) | undefined
}

export interface GitHookValidationCommandRunResult {
  command: ValidationCommand
  status: 'passed' | 'failed' | 'timed_out'
  outputExcerpt: string
  result: CommandExecutionResult
}

export interface GitHookValidationRun {
  receipts: ExecutionSetupCommandReceiptPayload[]
  /** One per command that actually ran, in the order they ran. */
  outcomes: GitHookValidationCommandRunResult[]
  fileAudit: GitHookValidationFileAudit
  /** What went wrong putting the worktree back, or null. */
  restoreFailure: string | null
  /** Why a durable snapshot could not be recovered, or null. */
  recoveryFailure: string | null
  /** True when `protectWorktree` was asked for and could not be arranged. */
  refused: boolean
}

const NO_MUTATION: GitHookValidationFileAudit = {
  mutated: false,
  candidatePaths: [],
  temporaryPaths: [],
  internalPaths: [],
}

export async function runGitHookValidationCommands(
  options: GitHookValidationRunOptions,
): Promise<GitHookValidationRun> {
  const receipts: ExecutionSetupCommandReceiptPayload[] = []
  const outcomes: GitHookValidationCommandRunResult[] = []

  const recoveryFailure = await recoverPersistedWorktreeSnapshot(options.worktreePath)
  if (recoveryFailure) {
    const markerPath = getHookValidationRestoreMarkerPath(options.worktreePath)
    const reason = `Could not recover the previous Git hook validation snapshot: ${recoveryFailure}. The restore marker was retained at ${markerPath}; resolve the listed worktree changes or restore them to the marker's snapshot, then retry hook validation.`
    return {
      receipts,
      outcomes,
      fileAudit: NO_MUTATION,
      restoreFailure: null,
      recoveryFailure: reason,
      refused: true,
    }
  }

  const snapshot = options.protectWorktree ? await snapshotWorktree(options.worktreePath) : null
  if (options.protectWorktree && !snapshot) {
    return { receipts, outcomes, fileAudit: NO_MUTATION, restoreFailure: null, recoveryFailure: null, refused: true }
  }

  if (snapshot) {
    const markerFailure = persistWorktreeSnapshot(options.worktreePath, snapshot)
    if (markerFailure) {
      try {
        snapshot.index.dispose()
      } catch {
        // The refusal below is the actionable failure; the temp is best effort.
      }
      try {
        rmSync(snapshot.temporaryDirectory, { recursive: true, force: true })
      } catch {
        // The marker was never written, so no durable recovery state is lost.
      }
      return { receipts, outcomes, fileAudit: NO_MUTATION, restoreFailure: markerFailure, recoveryFailure: null, refused: true }
    }
  }
  // The marker is LoopTroop's own protected state, not a hook mutation. Take
  // the audit baseline after it is durable so a no-op run remains a no-op.
  const beforeFingerprint = options.auditFileMutation ? worktreeFingerprint(options.worktreePath) : null

  let fileAudit: GitHookValidationFileAudit = NO_MUTATION
  let restoreFailure: string | null = null
  try {
    for (const command of options.commands) {
      options.throwIfCancelled?.()
      throwIfAborted(options.signal)
      const timeoutMs = options.nextTimeoutMs(command)
      if (timeoutMs === null) break
      const outcome = await runGitHookValidationCommand({
        id: command.id,
        command: command.command,
        worktreePath: options.worktreePath,
        runtimeEnvironment: options.runtimeEnvironment,
        timeoutMs,
        signal: options.signal,
      })
      receipts.push(outcome.receipt)
      outcomes.push({
        command,
        status: outcome.status,
        outputExcerpt: outcome.outputExcerpt,
        result: outcome.result,
      })
      if (options.stopAfterCommand?.(command)) break
      if (options.stopOnFirstFailure && outcome.status !== 'passed') break
    }
  } finally {
    // The audit is captured before restoration — it is a record of what the
    // hooks did, which restoring erases — and the restore runs here, so an
    // abort or a rejected command cannot leave hook output behind.
    if (beforeFingerprint !== null) {
      try {
        fileAudit = buildFileAudit(options.worktreePath, beforeFingerprint)
      } catch {
        // A failed audit must not stop the restore, which is the part that
        // leaves the worktree usable.
      }
    }
    if (snapshot) restoreFailure = await restoreWorktreeSnapshot(options.worktreePath, snapshot)
  }

  return { receipts, outcomes, fileAudit, restoreFailure, recoveryFailure: null, refused: false }
}

export async function runExplicitGitHookValidation(input: {
  profileContent: string
  worktreePath: string
  signal?: AbortSignal
}): Promise<{
  policy: GitHookPolicy
  receipts: ExecutionSetupCommandReceiptPayload[]
  errors: string[]
  warnings: string[]
  fileAudit: GitHookValidationFileAudit
}> {
  const config = readProfileValidation(input.profileContent)
  const policy = config?.policy ?? DEFAULT_GIT_HOOK_POLICY
  const noMutation = { mutated: false, candidatePaths: [], temporaryPaths: [], internalPaths: [] }
  if (!config || (policy !== 'validate_advisory' && policy !== 'validate_required')) {
    // Two different reasons land here and they are not the same news. A policy
    // that disables validation is a choice; a profile whose policy could not be
    // read is a problem, and reporting it as `Explicit validation is disabled by
    // policy validate_advisory` claims a decision nobody made.
    const unreadableProfile = !config
    return {
      policy,
      receipts: [{
        id: 'git-hook-policy',
        status: 'skipped',
        exitCode: null,
        durationMs: 0,
        outputExcerpt: unreadableProfile
          ? 'Explicit validation was skipped: the workspace profile declares no readable git hook policy.'
          : `Explicit validation is disabled by policy ${policy}.`,
      }],
      errors: [],
      warnings: unreadableProfile
        ? ['The workspace profile declares no readable git hook policy, so explicit hook validation was skipped.']
        : [],
      fileAudit: noMutation,
    }
  }
  const errors: string[] = []
  const warnings: string[] = []

  // Stops at the first failure, snapshots the worktree and audits what the
  // commands changed. The profile validator asks the same helper for the
  // opposite of all three, because it runs commands that are meant to change
  // the workspace.
  const run = await runGitHookValidationCommands({
    commands: config.commands,
    worktreePath: input.worktreePath,
    runtimeEnvironment: config.runtimeEnvironment,
    stopOnFirstFailure: true,
    protectWorktree: true,
    auditFileMutation: true,
    nextTimeoutMs: () => HOOK_VALIDATION_TIMEOUT_MS,
    signal: input.signal,
  })

  if (run.refused) {
    // Validation runs arbitrary approved commands and is only safe because
    // whatever they touch is put back. Without a snapshot it used to run
    // anyway, so a hook that writes files left them in the worktree with
    // nothing able to undo it.
    if (run.recoveryFailure) {
      return {
        policy,
        receipts: [{
          id: 'git-hook-policy',
          status: 'skipped',
          exitCode: null,
          durationMs: 0,
          outputExcerpt: run.recoveryFailure,
        }],
        // An unproved prior hook mutation is a safety boundary under both
        // policies. Advisory means an ordinary command failure is a warning;
        // it does not permit validation to continue from unknown bytes.
        errors: [`Explicit Git hook validation was refused: ${run.recoveryFailure}`],
        warnings: [],
        fileAudit: noMutation,
      }
    }
    return {
      policy,
      receipts: [{
        id: 'git-hook-policy',
        status: 'skipped',
        exitCode: null,
        durationMs: 0,
        outputExcerpt: 'Explicit validation was skipped: the worktree could not be snapshotted, so hook side effects could not be undone.',
      }],
      errors: policy === 'validate_required'
        ? ['Explicit Git hook validation could not run: the worktree could not be snapshotted.']
        : [],
      warnings: policy === 'validate_required'
        ? []
        : ['Explicit Git hook validation was skipped because the worktree could not be snapshotted.'],
      fileAudit: noMutation,
    }
  }

  for (const outcome of run.outcomes) {
    if (outcome.status === 'passed') continue
    const message = `${outcome.command.hook} validation ${outcome.status}: ${renderCommandSpec(outcome.command.command)}${outcome.outputExcerpt ? `\n${outcome.outputExcerpt}` : ''}`
    if (policy === 'validate_required') errors.push(message)
    else warnings.push(message)
  }

  const receipts = run.receipts.length > 0 ? run.receipts : [{
    id: 'git-hook-policy',
    status: 'skipped' as const,
    exitCode: null,
    durationMs: 0,
    outputExcerpt: 'No explicit Git hook validation commands were approved.',
  }]

  // Reported beside whatever the validation itself found, never instead of it.
  // A worktree that could not be put back is a blocking problem under either
  // policy: the next phase would start from hook output nobody asked for.
  if (run.restoreFailure) {
    errors.push(`Explicit Git hook validation could not restore the worktree: ${run.restoreFailure}`)
  }
  return { policy, receipts, errors, warnings, fileAudit: run.fileAudit }
}
