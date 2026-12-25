import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import { isBeadTargetFile, isExternalTargetFile } from '../../shared/beadTargets'

function cachedRealpath(path: string, realpaths: Map<string, string>): string {
  let resolved = realpaths.get(path)
  if (resolved === undefined) {
    resolved = realpathSync(path)
    realpaths.set(path, resolved)
  }
  return resolved
}

/**
 * Resolve existing parents too: a new file can be beneath an external symlink.
 * `realpaths` keeps successful resolutions; share one map per read, never across reads.
 */
export function getExternalTargetFiles(targetFiles: unknown, worktreePath: string, realpaths: Map<string, string> = new Map()): string[] {
  if (!Array.isArray(targetFiles)) return []
  const validTargets = targetFiles.filter(isBeadTargetFile)
  let root: string
  try {
    root = cachedRealpath(worktreePath, realpaths)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return validTargets.filter(isExternalTargetFile)
    return validTargets
  }
  const isOutsideRoot = (candidate: string) => {
    const offset = relative(root, candidate)
    return offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset)
  }
  return validTargets.filter((target) => {
    if (isExternalTargetFile(target)) return true
    let candidate = root
    const parts = target.split(sep === '\\' ? /[\\/]/ : sep)
    for (const part of parts) {
      if (!part || part === '.') continue
      if (part === '..') {
        candidate = dirname(candidate)
        continue
      }
      const next = `${candidate}${candidate.endsWith(sep) ? '' : sep}${part}`
      // `candidate` is already canonical, so a component that is not a link needs one
      // lstat; realpath would walk every ancestor of the worktree again.
      let resolved = realpaths.get(next)
      if (resolved === undefined) {
        try {
          const stats = lstatSync(next, { throwIfNoEntry: false })
          if (!stats) return isOutsideRoot(candidate)
          resolved = stats.isSymbolicLink() ? realpathSync(next) : next
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOTDIR') return isOutsideRoot(candidate)
          return true
        }
        realpaths.set(next, resolved)
      }
      candidate = resolved
    }
    return isOutsideRoot(candidate)
  })
}
