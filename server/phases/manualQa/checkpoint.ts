import { TicketWorkspaceNotInitializedError } from '../../lib/workflowErrors'
import { withGitIndexRollbackAsync } from '../../git/indexSnapshot'
import { batchPaths, literalPathspec, pathspecInput, REPO_SCOPE_PATHSPECS } from '../../git/pathspecs'
import { normalizeRepoScopedPath, uniqueRepoScopedPaths } from '../../git/repoScopedPath'
import { runGitMutationOrThrow, runGitSync } from '../../git/runCommand'
import { parseGitPathListZ } from '../../git/statusPorcelain'
import { createHash } from 'node:crypto'
import {
  cpSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  type Stats,
} from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { resolveContainedPath } from '../../lib/containedPath'
import {
  captureFinalTestDirtyFiles,
  resolveFinalTestCandidateFiles,
  restoreTrackedFinalTestLocalFilesAsync,
  type FinalTestDirtyFile,
} from '../finalTest/fileEffectsAudit'
import { filterStageableFiles, stageFiles } from '../execution/gitOps'
import { filterUnknownFiles } from '../integration/squash'
import { resolveBaseBranchRef } from '../../git/repository'
import { getTicketByRef, getTicketPaths } from '../../storage/tickets'
import { appendManualQaEvent, readManualQaText } from './storage'
import { safeAtomicWriteWithin } from '../../io/atomicWrite'
import { openFileNoFollowSync } from '../../io/readFile'
import { withFileLock } from '../../io/fileLock'
import {
  classifyWorktreePath,
  getExecutionSetupCommitExcludedRoots,
} from '../../git/worktreeChanges'

export interface ManualQaWorkspaceBaseline {
  schemaVersion: 1
  version: number
  createdAt: string
  head: string
  status: FinalTestDirtyFile[]
  localOnlyPaths: string[]
  trackedSignatures: Record<string, string>
}

export interface ManualQaCheckpointResult {
  baseline: ManualQaWorkspaceBaseline
  checkpointCommit: string | null
  candidateFiles: string[]
  quarantinedFiles: string[]
}

interface ManualQaDriftReceipt {
  schemaVersion: 1
  actionId: string
  version: number
  decision: 'include' | 'discard'
  files: string[]
  previousHead: string
  resultingHead: string
  createdAt: string
  quarantinePaths?: Record<string, string>
}

/**
 * Baselines and drift receipts record what a worktree looked like, path by
 * path. Owner-only, as they were before this went through the shared writer.
 */
const RECEIPT_FILE_MODE = 0o600

// The fourth copy of this rule, now shared with the two audits and the squash
// filter. It accepts one thing the local copy rejected — a doubled separator,
// which it collapses rather than refuses — and is otherwise identical.
const normalizeProjectPath = normalizeRepoScopedPath
const uniqueProjectPaths = uniqueRepoScopedPaths

/** Runs git, or throws with the command that failed. Output is untouched. */
function runGitRaw(worktreePath: string, args: string[]): string {
  // The runner's own trim is off because these callers read NUL-delimited
  // records, where a leading byte can legitimately be a space. Nothing here
  // trims either, so a record's first field survives whatever it starts with.
  const result = runGitSync(worktreePath, args, { trimOutput: false })
  if (!result.ok) {
    throw new Error(`git ${args[0] ?? ''} failed: ${result.errorDetail}`)
  }
  return result.stdout
}

/**
 * The same, for output read as a single token or as newline-separated lines.
 *
 * Kept separate from `runGitRaw` rather than switched on the arguments: which
 * of the two a command needs is the caller's knowledge, and a `-z` reader that
 * quietly got the trimming one is the bug this split exists to make impossible.
 */
function runGit(worktreePath: string, args: string[], allowEmpty = false): string {
  const output = runGitRaw(worktreePath, args).trim()
  if (!allowEmpty && !output && args[0] === 'rev-parse') {
    throw new Error(`git ${args.join(' ')} returned no result`)
  }
  return output
}

function assertContained(root: string, target: string): string {
  try {
    return resolveContainedPath(root, target, { allowMissingParents: true })
  } catch {
    throw new Error(`Manual QA path escapes its contained root: ${target}`)
  }
}

/** Contain the parent, then inspect the final entry without following it. */
function assertContainedEntry(root: string, target: string): string {
  try {
    resolveContainedPath(root, dirname(target), { allowMissingParents: true })
    const entry = lstatSafe(target)
    if (entry && !entry.isSymbolicLink()) {
      resolveContainedPath(root, target, { allowMissingParents: true })
    }
    if (!basename(target) || basename(target) === '.' || basename(target) === '..') {
      throw new Error('Invalid final entry')
    }
    return target
  } catch (error) {
    // Below a directory that was replaced by a file there is no entry at all.
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return target
    throw new Error(`Manual QA path escapes its contained root: ${target}`)
  }
}

/** Keep quarantine parents canonical while allowing an existing final entry to be a link. */
function assertQuarantinePath(root: string, target: string, canonicalRoot: string): void {
  try {
    const parent = dirname(target)
    const resolvedParent = resolveContainedPath(root, parent, { allowMissingParents: true })
    const expectedParent = resolve(canonicalRoot, relative(root, parent))
    if (resolvedParent !== expectedParent) throw new Error('redirect')
    assertContainedEntry(root, target)
  } catch (error) {
    if (error instanceof Error && error.message === 'redirect') {
      throw new Error('Manual QA quarantine path redirects outside its intended directory.')
    }
    throw new Error(`Manual QA path escapes its contained root: ${target}`)
  }
}

/**
 * Baseline and drift receipts are what a manual QA session is reconstructed
 * from after a crash, so they go through the same writer as every other durable
 * artifact: fsynced, retried past a Windows handle, and left under a temp name
 * startup recovery can identify. The private writer this replaced had none of
 * that.
 */
function writeReceiptJson(ticketDir: string, path: string, value: unknown): void {
  safeAtomicWriteWithin(ticketDir, relative(ticketDir, path), `${JSON.stringify(value, null, 2)}\n`, { mode: RECEIPT_FILE_MODE })
}

function baselinePath(ticketDir: string, version: number): string {
  return join(ticketDir, 'manual-qa', `workspace-baseline-v${version}.json`)
}

function driftReceiptPath(ticketDir: string, actionId: string): string {
  const actionHash = createHash('sha256').update(actionId, 'utf8').digest('hex')
  return join(ticketDir, 'manual-qa', `workspace-drift-${actionHash}.json`)
}

function readReceipt(ticketDir: string, path: string): ManualQaDriftReceipt | null {
  const content = readManualQaText(ticketDir, path)
  if (content === null) return null
  try {
    return JSON.parse(content) as ManualQaDriftReceipt
  } catch {
    throw new Error(`Manual QA drift receipt is invalid: ${path}`)
  }
}

function appendDriftEvent(ticketDir: string, ticketExternalId: string, receipt: ManualQaDriftReceipt): void {
  appendManualQaEvent(ticketDir, {
    schemaVersion: 1,
    eventId: `drift-${receipt.decision}-${createHash('sha256').update(receipt.actionId).digest('hex').slice(0, 24)}`,
    eventType: receipt.decision === 'include' ? 'drift_included' : 'drift_discarded',
    ticketId: ticketExternalId,
    version: receipt.version,
    actionId: receipt.actionId,
    createdAt: receipt.createdAt,
    data: {
      files: receipt.files,
      previousHead: receipt.previousHead,
      resultingHead: receipt.resultingHead,
      ...(receipt.quarantinePaths ? { quarantinePaths: receipt.quarantinePaths } : {}),
    },
  })
}

function captureTrackedSignatures(worktreePath: string): Record<string, string> {
  const output = runGitRaw(worktreePath, ['ls-files', '-s', '-z'])
  const signatures: Record<string, string> = {}
  for (const entry of output.split('\0')) {
    if (!entry) continue
    const match = entry.match(/^\d+ ([0-9a-f]+) \d+\t([\s\S]+)$/)
    if (!match?.[1] || !match[2]) continue
    const path = normalizeProjectPath(match[2])
    if (path) signatures[path] = match[1]
  }
  return signatures
}

/** Drops the outputs a checkpoint keeps local, so what remains is what an include or discard decision can resolve. */
export function filterDeliveryRelevantDirtyFiles(
  worktreePath: string,
  dirtyFiles: FinalTestDirtyFile[],
  localOnlyPaths: string[] = [],
): FinalTestDirtyFile[] {
  const localOnly = new Set(uniqueProjectPaths(localOnlyPaths))
  const setupExcludedRoots = getExecutionSetupCommitExcludedRoots(worktreePath)
  return dirtyFiles.filter((file) => (
    !localOnly.has(file.path)
    && classifyWorktreePath(file.path, {
      setupExcludedRoots,
      untracked: file.untracked,
    }).category === 'committable'
  ))
}

function captureBaseline(
  worktreePath: string,
  version: number,
  localOnlyPaths: string[] = [],
): ManualQaWorkspaceBaseline {
  const normalizedLocalOnlyPaths = uniqueProjectPaths(localOnlyPaths)
  return {
    schemaVersion: 1,
    version,
    createdAt: new Date().toISOString(),
    head: runGit(worktreePath, ['rev-parse', 'HEAD']),
    status: filterDeliveryRelevantDirtyFiles(
      worktreePath,
      captureFinalTestDirtyFiles(worktreePath),
      normalizedLocalOnlyPaths,
    ),
    localOnlyPaths: normalizedLocalOnlyPaths,
    trackedSignatures: captureTrackedSignatures(worktreePath),
  }
}

function readBaseline(ticketDir: string, version: number): ManualQaWorkspaceBaseline {
  const path = baselinePath(ticketDir, version)
  assertContained(ticketDir, path)
  const content = readManualQaText(ticketDir, path)
  if (content === null) throw new Error(`Manual QA workspace baseline is missing for v${version}`)
  const value = JSON.parse(content) as ManualQaWorkspaceBaseline
  if (
    value.schemaVersion !== 1
    || value.version !== version
    || !value.head
    || !Array.isArray(value.localOnlyPaths)
  ) {
    throw new Error(`Manual QA workspace baseline is invalid for v${version}`)
  }
  return value
}

function captureCommittedDrift(worktreePath: string, baselineHead: string, currentHead: string): Map<string, string> {
  if (baselineHead === currentHead) return new Map()
  const output = runGitRaw(worktreePath, [
    'diff',
    '--name-status',
    '--no-renames',
    '-z',
    `${baselineHead}..${currentHead}`,
    '--',
    ...REPO_SCOPE_PATHSPECS,
  ])
  const fields = output.split('\0').filter(Boolean)
  const drift = new Map<string, string>()
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index] ?? ''
    const path = normalizeProjectPath(fields[index + 1] ?? '')
    if (path) drift.set(path, status[0] ?? 'M')
  }
  return drift
}

function quarantineFiles(
  worktreePath: string,
  ticketDir: string,
  version: number,
  files: string[],
  actionId: string,
): { files: string[]; destinations: Record<string, string> } {
  const quarantineRoot = join(ticketDir, 'manual-qa', `v${version}`, 'quarantine')
  const canonicalTicketDir = resolveContainedPath(ticketDir, '.')
  const quarantined: string[] = []
  const destinations: Record<string, string> = {}
  const projectFiles = uniqueProjectPaths(files)
  const links = projectFiles.filter(file => lstatSafe(resolve(worktreePath, file))?.isSymbolicLink())
  for (const file of projectFiles) {
    // Deleted when a link took its directory's place; the path now names a file elsewhere.
    if (links.some(link => file.startsWith(`${link}/`))) continue
    const source = resolve(worktreePath, file)
    const destination = resolve(quarantineRoot, file)
    assertContainedEntry(worktreePath, source)
    const sourceEntry = lstatSafe(source)
    if (!sourceEntry) continue
    // A link to another ticket artifact is contained but is not quarantine:
    // copying there could overwrite that artifact before discarding the source.
    assertQuarantinePath(ticketDir, destination, canonicalTicketDir)
    let destinationPath = destination
    const existingDestination = lstatSafe(destination)
    if (existingDestination) {
      if (sameQuarantineEntry(source, destination)) {
        quarantined.push(file)
        destinations[file] = destination
        continue
      }
      const suffix = createHash('sha256').update(actionId, 'utf8').digest('hex').slice(0, 16)
      destinationPath = resolve(quarantineRoot, `${file}.attempt-${suffix}`)
      assertQuarantinePath(ticketDir, destinationPath, canonicalTicketDir)
      if (lstatSafe(destinationPath) && !sameQuarantineEntry(source, destinationPath)) {
        throw new Error(`Manual QA quarantine destination already exists: ${destinationPath}`)
      }
      if (lstatSafe(destinationPath)) {
        quarantined.push(file)
        destinations[file] = destinationPath
        continue
      }
    }
    mkdirSync(dirname(destinationPath), { recursive: true })
    assertQuarantinePath(ticketDir, destinationPath, canonicalTicketDir)
    if (sourceEntry.isSymbolicLink()) {
      // `cpSync` still stats a dangling link on some Node/filesystem pairs.
      // Copy its directory entry directly so neither an outward nor a broken
      // link is followed and the original target is never touched.
      if (lstatSafe(destinationPath)) throw new Error(`Manual QA quarantine destination already exists: ${destinationPath}`)
      symlinkSync(readlinkSync(source), destinationPath)
    } else {
      cpSync(source, destinationPath, {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
        // A destination link can be planted after the containment check. Do
        // not ask cp to replace or follow it; an existing quarantine entry is
        // safer as an explicit conflict than as an overwrite.
        errorOnExist: true,
        force: false,
      })
    }
    quarantined.push(file)
    destinations[file] = destinationPath
  }
  return { files: quarantined, destinations }
}

function sameQuarantineEntry(source: string, destination: string): boolean {
  const left = lstatSafe(source)
  const right = lstatSafe(destination)
  if (!left || !right || left.isSymbolicLink() !== right.isSymbolicLink() || left.isDirectory() !== right.isDirectory()) return false
  if (left.isSymbolicLink()) return readlinkSync(source) === readlinkSync(destination)
  if (left.isDirectory()) {
    const sourceNames = readdirSync(source).sort()
    const destinationNames = readdirSync(destination).sort()
    return sourceNames.length === destinationNames.length
      && sourceNames.every((name, index) => name === destinationNames[index]
        && sameQuarantineEntry(join(source, name), join(destination, name)))
  }
  if (!left.isFile() || !right.isFile() || left.size !== right.size) return false
  const descriptors: number[] = []
  try {
    descriptors.push(openFileNoFollowSync(source))
    descriptors.push(openFileNoFollowSync(destination))
    const opened = descriptors.map((fd) => fstatSync(fd))
    if (!sameFileSnapshot(left, opened[0]!) || !sameFileSnapshot(right, opened[1]!)) return false
    const buffers = [Buffer.alloc(64 * 1024), Buffer.alloc(64 * 1024)]
    for (let position = 0; position < left.size; position += buffers[0]!.length) {
      const length = Math.min(buffers[0]!.length, left.size - position)
      for (let index = 0; index < descriptors.length; index += 1) {
        let offset = 0
        while (offset < length) {
          const count = readSync(descriptors[index]!, buffers[index]!, offset, length - offset, position + offset)
          if (count === 0) return false
          offset += count
        }
      }
      if (!buffers[0]!.subarray(0, length).equals(buffers[1]!.subarray(0, length))) return false
    }
    const afterRead = descriptors.map((fd) => fstatSync(fd))
    const currentSource = lstatSafe(source)
    const currentDestination = lstatSafe(destination)
    return currentSource?.isFile() === true
      && currentDestination?.isFile() === true
      && sameFileSnapshot(currentSource, afterRead[0]!)
      && sameFileSnapshot(currentDestination, afterRead[1]!)
  } catch {
    return false
  } finally {
    for (const fd of descriptors) closeSync(fd)
  }
}

/**
 * Prove that a pathname still names the descriptor we compared. Device/inode
 * identity catches an atomic replacement; size and timestamps cover platforms
 * that do not expose a useful inode while also catching an in-place rewrite.
 */
function sameFileSnapshot(pathStats: Stats, descriptorStats: Stats): boolean {
  const identityAvailable = pathStats.dev !== 0 || pathStats.ino !== 0
    || descriptorStats.dev !== 0 || descriptorStats.ino !== 0
  if (identityAvailable && (pathStats.dev !== descriptorStats.dev || pathStats.ino !== descriptorStats.ino)) return false
  return pathStats.size === descriptorStats.size
    && pathStats.mtimeMs === descriptorStats.mtimeMs
    && pathStats.ctimeMs === descriptorStats.ctimeMs
}

function lstatSafe(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch (error) {
    // ENOTDIR: a parent directory of this path was replaced by a file.
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null
    throw error
  }
}

async function discardExactFiles(worktreePath: string, files: string[], dirtyFiles: FinalTestDirtyFile[]): Promise<void> {
  const dirtyByPath = new Map(dirtyFiles.map(file => [file.path, file]))
  const normalizedFiles = uniqueProjectPaths(files).filter(file => dirtyByPath.has(file))
  const tracked = normalizedFiles.filter(file => !dirtyByPath.get(file)?.untracked)
  const untracked = normalizedFiles.filter(file => dirtyByPath.get(file)?.untracked)
  if (tracked.length > 0) {
    const { args, input } = pathspecInput(tracked)
    await runGitMutationOrThrow(worktreePath, ['restore', '--staged', '--worktree', ...args], { input })
  }
  for (const batch of batchPaths(untracked)) {
    await runGitMutationOrThrow(worktreePath, ['clean', '-fd', '--', ...batch.map(literalPathspec)])
  }
}

/**
 * Refuses accepted files that vanished before anything recorded them. Staging
 * skips what is missing, which is right only for a deletion Git knows about.
 */
async function assertAcceptedFilesExist(worktreePath: string, baseBranch: string, files: string[]): Promise<void> {
  const present = new Set(filterStageableFiles(worktreePath, files))
  const absent = files.filter(file => !present.has(file))
  if (absent.length === 0) return
  const mergeBase = runGit(worktreePath, ['merge-base', 'HEAD', resolveBaseBranchRef(worktreePath, baseBranch)])
  const lost = await filterUnknownFiles(worktreePath, absent, mergeBase)
  if (lost.length > 0) {
    throw new Error(`Manual QA checkpoint cannot find accepted final-test files that were never committed: ${lost.join(', ')}`)
  }
}

async function commitExactFiles(worktreePath: string, files: string[], message: string): Promise<string | null> {
  const normalizedFiles = uniqueProjectPaths(files)
  if (normalizedFiles.length === 0) return null
  // Staged and committed under an index snapshot, like the bead commit. `git
  // add` here writes the worktree's own index, and a commit that then threw
  // used to leave these paths staged for whatever committed next.
  const committed = await withGitIndexRollbackAsync(worktreePath, async () => {
    await stageFiles(worktreePath, normalizedFiles, ['-f', '-A'])
    const statuses = new Map<string, string>()
    for (const batch of batchPaths(normalizedFiles)) {
      const fields = parseGitPathListZ(runGitRaw(worktreePath, [
        'diff', '--cached', '--name-status', '--no-renames', '-z', '--', ...batch.map(literalPathspec),
      ]))
      for (let index = 0; index + 1 < fields.length; index += 2) statuses.set(fields[index + 1]!, fields[index]!)
    }
    const staged = [...statuses.keys()]
    if (staged.length === 0) return { keepIndex: false, value: false }
    // `--only` reads each named path from disk again, so it cannot name a
    // deleted file whose path a directory or a symlinked parent now occupies.
    const occupied = staged.filter((file) => statuses.get(file) === 'D' && lstatSafe(join(worktreePath, file)))
    const written = staged.filter((file) => statuses.get(file) !== 'D')
    const impliedByReplacement = (file: string) => written.some((other) => (
      other.startsWith(`${file}/`) || file.startsWith(`${other}/`)
    ))
    let selection: ReturnType<typeof pathspecInput>
    if (occupied.every(impliedByReplacement)) {
      // `git commit` normally includes every path already staged in the worktree.
      // Restrict the commit itself so unrelated staged application/runtime residue
      // cannot leak into the clean Manual QA checkpoint before it is quarantined.
      const { args, input } = pathspecInput(staged.filter((file) => !occupied.includes(file)))
      selection = { args: ['--only', ...args], input }
    } else {
      // Only the index can carry such a deletion when nothing committed takes its place.
      const allStaged = parseGitPathListZ(runGitRaw(worktreePath, ['diff', '--cached', '--name-only', '--no-renames', '-z']))
      if (allStaged.some((file) => !statuses.has(file))) {
        throw new Error(`Manual QA cannot commit the deletion of ${occupied.join(', ')} while unrelated files are staged.`)
      }
      selection = { args: [] }
    }
    await runGitMutationOrThrow(worktreePath, [
      '-c',
      'user.name=LoopTroop',
      '-c',
      'user.email=looptroop@local',
      'commit',
      '--no-verify',
      '-m',
      message,
      ...selection.args,
    ], { input: selection.input })
    return { keepIndex: true, value: true }
  })
  if (!committed) return null
  return runGit(worktreePath, ['rev-parse', 'HEAD'])
}

export async function prepareManualQaCheckpoint(ticketId: string, version: number): Promise<ManualQaCheckpointResult> {
  const paths = getTicketPaths(ticketId)
  const ticket = getTicketByRef(ticketId)
  if (!paths || !ticket) throw new TicketWorkspaceNotInitializedError(`Ticket workspace not initialized: ${ticketId}`)
  if (!Number.isInteger(version) || version < 1) throw new Error('Manual QA version must be a positive integer')

  const existingBaselinePath = baselinePath(paths.ticketDir, version)
  assertContained(paths.ticketDir, existingBaselinePath)
  const existingBaseline = readManualQaText(paths.ticketDir, existingBaselinePath)
  if (existingBaseline !== null) {
    const baseline = JSON.parse(existingBaseline) as ManualQaWorkspaceBaseline
    const currentStatus = filterDeliveryRelevantDirtyFiles(
      paths.worktreePath,
      captureFinalTestDirtyFiles(paths.worktreePath),
      baseline.localOnlyPaths,
    )
    if (baseline.head === runGit(paths.worktreePath, ['rev-parse', 'HEAD']) && currentStatus.length === 0) {
      return { baseline, checkpointCommit: baseline.head, candidateFiles: [], quarantinedFiles: [] }
    }
  }

  const resolution = resolveFinalTestCandidateFiles(ticketId)
  const audit = resolution.audit
  const candidateFiles = uniqueProjectPaths(resolution.candidateFiles)
  await assertAcceptedFilesExist(paths.worktreePath, ticket.runtime.baseBranch, candidateFiles)
  const checkpointCommit = await commitExactFiles(
    paths.worktreePath,
    candidateFiles,
    `${ticket.externalId}: checkpoint accepted final-test effects for Manual QA v${version}`,
  )

  const localOnlyPaths = uniqueProjectPaths(audit?.localOnlyFiles ?? [])
  // Tracked temporary/unexpected mutations cannot remain in the worktree:
  // later exact staging could otherwise carry their local contents into the
  // candidate. Restore only those tracked paths; untracked local outputs stay
  // available on disk for subsequent testing and Manual QA.
  await restoreTrackedFinalTestLocalFilesAsync(paths.worktreePath, audit)

  const remainingStatus = filterDeliveryRelevantDirtyFiles(
    paths.worktreePath,
    captureFinalTestDirtyFiles(paths.worktreePath),
    localOnlyPaths,
  )
  if (remainingStatus.length > 0) {
    throw new Error(`Manual QA checkpoint has unresolved delivery changes: ${remainingStatus.map(file => file.path).join(', ')}`)
  }

  const baseline = captureBaseline(paths.worktreePath, version, localOnlyPaths)
  writeReceiptJson(paths.ticketDir, existingBaselinePath, baseline)
  return { baseline, checkpointCommit, candidateFiles, quarantinedFiles: [] }
}

async function applyManualQaDriftDecision(
  ticketId: string,
  version: number,
  files: string[],
  actionId: string,
  decision: ManualQaDriftReceipt['decision'],
): Promise<ManualQaDriftReceipt> {
  const paths = getTicketPaths(ticketId)
  const ticket = getTicketByRef(ticketId)
  if (!paths || !ticket) throw new TicketWorkspaceNotInitializedError(`Ticket workspace not initialized: ${ticketId}`)
  const lockPath = join(paths.ticketDir, 'manual-qa', `v${version}`, '.workspace.lock')
  return withFileLock(lockPath, async () => {
    if (!actionId.trim()) throw new Error('Manual QA workspace decision requires an action ID')
    const receiptPath = driftReceiptPath(paths.ticketDir, actionId)
    assertContained(paths.ticketDir, receiptPath)
    const existing = readReceipt(paths.ticketDir, receiptPath)
    if (existing) {
      if (existing.actionId !== actionId || existing.version !== version || existing.decision !== decision) {
        throw new Error('Manual QA workspace action ID was already used for another decision.')
      }
      appendDriftEvent(paths.ticketDir, ticket.externalId, existing)
      return existing
    }

  const requestedFiles = uniqueProjectPaths(files)
  const baseline = readBaseline(paths.ticketDir, version)
  const currentDirty = filterDeliveryRelevantDirtyFiles(
    paths.worktreePath,
    captureFinalTestDirtyFiles(paths.worktreePath),
    baseline.localOnlyPaths,
  )
  const currentDirtyPaths = new Set(currentDirty.map(file => file.path))
  const currentHead = runGit(paths.worktreePath, ['rev-parse', 'HEAD'])
  const committedDrift = captureCommittedDrift(paths.worktreePath, baseline.head, currentHead)
  const auditedFiles = new Set([...currentDirtyPaths, ...committedDrift.keys()])
  if (requestedFiles.some(file => !auditedFiles.has(file))) {
    throw new Error('Manual QA workspace decision may only include currently audited dirty files')
  }
  const unresolvedFiles = [...auditedFiles].filter(file => !requestedFiles.includes(file))
  if (unresolvedFiles.length > 0) {
    throw new Error(`Manual QA workspace decision must resolve every audited file: ${unresolvedFiles.join(', ')}`)
  }

  const previousHead = currentHead
  let quarantinePaths: Record<string, string> | undefined
  if (decision === 'include') {
    await commitExactFiles(
      paths.worktreePath,
      requestedFiles,
      `${ticket.externalId}: include audited Manual QA workspace changes for v${version}`,
    )
  } else {
    const quarantine = quarantineFiles(paths.worktreePath, paths.ticketDir, version, requestedFiles, actionId)
    quarantinePaths = quarantine.destinations
    await discardExactFiles(paths.worktreePath, requestedFiles, currentDirty)
    const committedFiles = requestedFiles.filter(file => committedDrift.has(file))
    const addedFiles = committedFiles.filter(file => committedDrift.get(file) === 'A')
    const restorableFiles = committedFiles.filter(file => committedDrift.get(file) !== 'A')
    // Removed before the restore: a file that replaced a directory shares its
    // path with the originals the restore puts back.
    if (addedFiles.length > 0) {
      for (const file of addedFiles) {
        const target = resolve(paths.worktreePath, file)
        assertContainedEntry(paths.worktreePath, target)
        rmSync(target, { force: true, recursive: true })
      }
    }
    if (restorableFiles.length > 0) {
      const { args, input } = pathspecInput(restorableFiles)
      await runGitMutationOrThrow(paths.worktreePath, [
        'restore',
        `--source=${baseline.head}`,
        '--staged',
        '--worktree',
        ...args,
      ], { input })
    }
    await commitExactFiles(
      paths.worktreePath,
      committedFiles,
      `${ticket.externalId}: discard audited Manual QA workspace changes for v${version}`,
    )
  }

  const remainingStatus = filterDeliveryRelevantDirtyFiles(
    paths.worktreePath,
    captureFinalTestDirtyFiles(paths.worktreePath),
    baseline.localOnlyPaths,
  )
  if (remainingStatus.length > 0) {
    throw new Error(`Manual QA workspace still has unresolved drift: ${remainingStatus.map(file => file.path).join(', ')}`)
  }
  const nextBaseline = captureBaseline(paths.worktreePath, version, baseline.localOnlyPaths)
  writeReceiptJson(paths.ticketDir, baselinePath(paths.ticketDir, version), nextBaseline)
  const receipt: ManualQaDriftReceipt = {
    schemaVersion: 1,
    actionId,
    version,
    decision,
    files: requestedFiles,
    previousHead,
    resultingHead: nextBaseline.head,
    createdAt: new Date().toISOString(),
    ...(quarantinePaths ? { quarantinePaths } : {}),
  }
  writeReceiptJson(paths.ticketDir, receiptPath, receipt)
  appendDriftEvent(paths.ticketDir, ticket.externalId, receipt)
    return receipt
  })
}

export async function includeManualQaWorkspaceDrift(
  ticketId: string,
  version: number,
  files: string[],
  actionId: string,
): Promise<ManualQaDriftReceipt> {
  return applyManualQaDriftDecision(ticketId, version, files, actionId, 'include')
}

export async function discardManualQaWorkspaceDrift(
  ticketId: string,
  version: number,
  files: string[],
  actionId: string,
): Promise<ManualQaDriftReceipt> {
  return applyManualQaDriftDecision(ticketId, version, files, actionId, 'discard')
}
