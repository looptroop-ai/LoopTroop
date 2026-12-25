import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { runGitSync } from '../../git/runCommand'
import { literalPathspec } from '../../git/pathspecs'
import { parseGitPathListZ, parseGitStatusPorcelainZ } from '../../git/statusPorcelain'
import { normalizeRepoScopedPath } from '../../git/repoScopedPath'
import type { ExecutionSetupWorkspaceInputPayload } from '../../structuredOutput/types'
import { escapesRoot, resolveContainedPath } from '../../lib/containedPath'

const INTERNAL_ROOTS = ['.git', '.ticket', '.looptroop'] as const
export const WORKSPACE_INPUT_DEFAULT_MAX_FILES = 10_000
export const WORKSPACE_INPUT_DEFAULT_MAX_BYTES = 100 * 1024 * 1024

export interface WorkspaceInputCopyPreview {
  path: string
  fileCount: number
  totalBytes: number
  exceedsDefaultLimit: boolean
}

function normalizeRelativePath(input: string): string {
  return input.trim().replace(/\\/g, '/').replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '')
}

function assertResolvedWithin(root: string, candidate: string, path: string): void {
  try {
    resolveContainedPath(root, candidate, { allowMissingParents: true })
  } catch {
    throw new Error(`Workspace input path escapes the project through a symbolic link: ${path}`)
  }
}

function assertSafeWorkspaceInputPath(path: string): string {
  const normalized = normalizeRelativePath(path)
  if (!normalized || normalized === '.' || isAbsolute(path) || normalized.split('/').includes('..')) {
    throw new Error(`Workspace input path must stay inside the project: ${path}`)
  }
  // Case-folded on every platform: Linux can mount case-insensitive disks too.
  if ((INTERNAL_ROOTS as readonly string[]).includes(normalized.split('/')[0]!.toLowerCase())) {
    throw new Error(`Workspace input path cannot target Git or LoopTroop internals: ${path}`)
  }
  const scoped = normalizeRepoScopedPath(normalized)
  if (scoped === null) throw new Error(`Workspace input path must stay inside the project: ${path}`)
  return scoped
}

function runGit(projectRoot: string, args: string[]): { status: number | null; stdout: string; error?: Error } {
  const result = runGitSync(projectRoot, args)
  return {
    status: result.status,
    stdout: result.stdout,
    ...(result.spawnError ? { error: result.spawnError } : {}),
  }
}

function sourceStatusMatches(projectRoot: string, path: string, status: ExecutionSetupWorkspaceInputPayload['sourceStatus']): boolean {
  // `check-ignore` takes a pathname and refuses pathspec magic outright
  // ("pathspec magic not supported by this command"), so this one stays bare
  // while its neighbours below are wrapped. The paths here are repo-scoped
  // and normalized, so a glob-shaped name is the only exposure.
  const ignored = runGit(projectRoot, ['check-ignore', '-q', '--', path]).status === 0
  if (status === 'ignored') {
    if (ignored) return true
    const evidence = runGit(projectRoot, ['status', '--porcelain=v1', '--ignored=matching', '--untracked-files=all', '--', literalPathspec(path)]).stdout
    return evidence.split('\n').some((line) => line.startsWith('!! '))
  }
  if (ignored) return false
  const evidence = runGit(projectRoot, ['status', '--porcelain=v1', '--untracked-files=all', '--', literalPathspec(path)]).stdout
  return evidence.split('\n').some((line) => line.startsWith('?? '))
}

function isTracked(projectRoot: string, path: string): boolean {
  return runGit(projectRoot, ['ls-files', '--error-unmatch', '--', literalPathspec(path)]).status === 0
}

type EligibilityCheck = (file: string) => boolean

function ancestorsOf(path: string): string[] {
  const parts = path.split('/')
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'))
}

/**
 * Decides which files under one approved input may be copied: untracked in both
 * checkouts and in the approved source state.
 *
 * Reads each checkout once. Asking git about every file took several processes
 * per file, which froze the server for close to a minute on a 1,000 file folder.
 * A file the listings do not settle is still asked about on its own.
 */
function createEligibilityCheck(input: {
  projectRoot: string
  worktreePath: string
  path: string
  sourceStatus: ExecutionSetupWorkspaceInputPayload['sourceStatus']
}): EligibilityCheck {
  const listTracked = (root: string): Set<string> | null => {
    const result = runGitSync(root, ['ls-files', '-z', '--', literalPathspec(input.path)], { trimOutput: false })
    // A path that is a directory in the index counts as tracked too.
    return result.ok
      ? new Set(parseGitPathListZ(result.stdout).flatMap((path) => [path, ...ancestorsOf(path)]))
      : null
  }
  const trackedByRoot = new Map([input.projectRoot, input.worktreePath].map((root) => [root, listTracked(root)]))
  const status = runGitSync(input.projectRoot, [
    'status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all', '--', literalPathspec(input.path),
  ], { trimOutput: false })
  const states = new Map((status.ok ? parseGitStatusPorcelainZ(status.stdout) : [])
    .map((record) => [record.path, `${record.indexStatus}${record.worktreeStatus}`]))

  return (file) => {
    // Git composes a decomposed macOS name in arguments, but these lists hold the composed one.
    const listed = file === file.normalize('NFC')
    const tracked = (root: string) => {
      const paths = listed ? trackedByRoot.get(root) : null
      return paths ? paths.has(file) : isTracked(root, file)
    }
    if (tracked(input.projectRoot) || tracked(input.worktreePath)) return false
    if (listed) {
      if (states.get(file) === '??') return input.sourceStatus === 'untracked'
      if (states.get(file) === '!!' || ancestorsOf(file).some((parent) => states.get(`${parent}/`) === '!!')) {
        return input.sourceStatus === 'ignored'
      }
    }
    return sourceStatusMatches(input.projectRoot, file, input.sourceStatus)
  }
}

function inspectEligiblePath(input: {
  projectRoot: string
  path: string
  isEligible: EligibilityCheck
}): { fileCount: number; totalBytes: number } {
  const sourcePath = resolve(input.projectRoot, input.path)
  assertResolvedWithin(input.projectRoot, sourcePath, input.path)
  const stat = lstatSync(sourcePath)
  if (stat.isSymbolicLink()) throw new Error(`Workspace input contains a symbolic link: ${input.path}`)
  if (stat.isDirectory()) {
    return readdirSync(sourcePath).reduce(
      (total, child) => {
        const childResult = inspectEligiblePath({ ...input, path: `${input.path}/${child}` })
        return {
          fileCount: total.fileCount + childResult.fileCount,
          totalBytes: total.totalBytes + childResult.totalBytes,
        }
      },
      { fileCount: 0, totalBytes: 0 },
    )
  }
  if (!stat.isFile() || !input.isEligible(input.path)) return { fileCount: 0, totalBytes: 0 }
  return { fileCount: 1, totalBytes: stat.size }
}

export function validateExecutionSetupWorkspaceInputs(input: {
  projectRoot: string
  worktreePath: string
  workspaceInputs: ExecutionSetupWorkspaceInputPayload[]
}): ExecutionSetupWorkspaceInputPayload[] {
  const seen = new Set<string>()
  const validated = input.workspaceInputs.map((entry) => {
    const path = assertSafeWorkspaceInputPath(entry.path)
    if (seen.has(path)) throw new Error(`Workspace input path is duplicated: ${path}`)
    seen.add(path)

    const sourcePath = resolve(input.projectRoot, path)
    const destinationPath = resolve(input.worktreePath, path)
    if (escapesRoot(input.projectRoot, sourcePath) || escapesRoot(input.worktreePath, destinationPath)) {
      throw new Error(`Workspace input path escapes the project: ${path}`)
    }
    assertResolvedWithin(input.projectRoot, sourcePath, path)
    assertResolvedWithin(input.worktreePath, destinationPath, path)
    if (!existsSync(sourcePath)) throw new Error(`Workspace input does not exist in the original checkout: ${path}`)
    const stat = lstatSync(sourcePath)
    if (stat.isSymbolicLink()) throw new Error(`Workspace input cannot be a symbolic link: ${path}`)
    if (entry.kind === 'file' && !stat.isFile()) throw new Error(`Workspace input is not a file: ${path}`)
    if (entry.kind === 'directory' && !stat.isDirectory()) throw new Error(`Workspace input is not a directory: ${path}`)
    if (!entry.reason.trim()) throw new Error(`Workspace input requires a reason: ${path}`)
    if (!sourceStatusMatches(input.projectRoot, path, entry.sourceStatus)) {
      throw new Error(`Workspace input is not ${entry.sourceStatus} in the original checkout: ${path}`)
    }
    return { ...entry, path, reason: entry.reason.trim() }
  })
  return validated.map((entry) => {
    const totals = inspectEligiblePath({
      projectRoot: input.projectRoot,
      path: entry.path,
      isEligible: createEligibilityCheck({ ...entry, projectRoot: input.projectRoot, worktreePath: input.worktreePath }),
    })
    return {
      ...entry,
      fileCount: totals.fileCount,
      totalBytes: totals.totalBytes,
    }
  })
}

function copyEligiblePath(input: {
  projectRoot: string
  worktreePath: string
  path: string
  sourceStatus: ExecutionSetupWorkspaceInputPayload['sourceStatus']
  isEligible: EligibilityCheck
}): number {
  const sourcePath = resolve(input.projectRoot, input.path)
  const destinationPath = resolve(input.worktreePath, input.path)
  assertResolvedWithin(input.projectRoot, sourcePath, input.path)
  assertResolvedWithin(input.worktreePath, destinationPath, input.path)
  const stat = lstatSync(sourcePath)
  if (stat.isSymbolicLink()) throw new Error(`Workspace input contains a symbolic link: ${input.path}`)

  if (stat.isDirectory()) {
    let copied = 0
    for (const child of readdirSync(sourcePath)) {
      const childPath = `${input.path}/${child}`
      copied += copyEligiblePath({ ...input, path: childPath })
    }
    if (copied === 0 && sourceStatusMatches(input.projectRoot, input.path, input.sourceStatus)) {
      assertResolvedWithin(input.worktreePath, destinationPath, input.path)
      mkdirSync(destinationPath, { recursive: true })
      assertResolvedWithin(input.worktreePath, destinationPath, input.path)
    }
    return copied
  }

  if (!stat.isFile()) return 0
  if (!input.isEligible(input.path)) return 0
  assertResolvedWithin(input.worktreePath, destinationPath, input.path)
  mkdirSync(dirname(destinationPath), { recursive: true })
  assertResolvedWithin(input.projectRoot, sourcePath, input.path)
  if (lstatSync(sourcePath).isSymbolicLink()) throw new Error(`Workspace input contains a symbolic link: ${input.path}`)
  assertResolvedWithin(input.worktreePath, destinationPath, input.path)
  copyFileSync(sourcePath, destinationPath)
  return 1
}

export function materializeExecutionSetupWorkspaceInputs(input: {
  projectRoot: string
  worktreePath: string
  workspaceInputs: ExecutionSetupWorkspaceInputPayload[]
}): { copiedPaths: string[]; previews: WorkspaceInputCopyPreview[] } {
  const workspaceInputs = validateExecutionSetupWorkspaceInputs(input)
  // Validation already walked every input, at several git processes per file, so its totals are reused.
  const previews = workspaceInputs.map(({ path, fileCount = 0, totalBytes = 0 }): WorkspaceInputCopyPreview => ({
    path,
    fileCount,
    totalBytes,
    exceedsDefaultLimit:
      fileCount > WORKSPACE_INPUT_DEFAULT_MAX_FILES
      || totalBytes > WORKSPACE_INPUT_DEFAULT_MAX_BYTES,
  }))
  const copiedPaths: string[] = []
  for (const [index, entry] of workspaceInputs.entries()) {
    const preview = previews[index]
    if (preview?.exceedsDefaultLimit && !entry.allowLargeCopy) {
      const sizeMiB = (preview.totalBytes / (1024 * 1024)).toFixed(1)
      throw new Error(
        `Workspace input ${entry.path} contains ${preview.fileCount} files (${sizeMiB} MiB), `
        + 'which exceeds the default copy limit. Review the preview and explicitly allow the large copy to continue.',
      )
    }
    const copied = copyEligiblePath({
      projectRoot: input.projectRoot,
      worktreePath: input.worktreePath,
      path: entry.path,
      sourceStatus: entry.sourceStatus,
      isEligible: createEligibilityCheck({ ...entry, projectRoot: input.projectRoot, worktreePath: input.worktreePath }),
    })
    if (copied > 0 || entry.kind === 'directory') copiedPaths.push(entry.path)
  }
  return { copiedPaths, previews }
}
