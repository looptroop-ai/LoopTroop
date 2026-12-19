import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTempDir, removeTempDir } from '../../test/tempDir'
import { getExternalTargetFiles } from '../beadTargets'

describe('resolved bead target warnings', () => {
  let scratch: string
  let root: string
  beforeEach(() => {
    scratch = makeTempDir('looptroop-targets-')
    root = join(scratch, 'repo')
    mkdirSync(root)
    mkdirSync(join(root, 'local'))
    mkdirSync(join(scratch, 'outside'))
    writeFileSync(join(scratch, 'outside', 'existing.txt'), 'outside')
    symlinkSync(join(scratch, 'outside'), join(root, 'linked'), 'junction')
    symlinkSync(join(root, 'local'), join(root, 'internal'), 'junction')
  })
  afterEach(() => removeTempDir(scratch))

  it('warns for existing external symlink targets and new descendants', () => {
    writeFileSync(join(scratch, 'outside-new.txt'), 'outside')
    expect(getExternalTargetFiles([
      'linked/existing.txt', 'linked/new/nested.txt', 'linked/../outside-new.txt', 'local/new.txt', 'internal/new.txt', 'new/file.txt',
    ], root)).toEqual(['linked/existing.txt', 'linked/new/nested.txt', 'linked/../outside-new.txt'])
  })

  it('keeps explicit external spellings and ignores malformed values', () => {
    expect(getExternalTargetFiles([null, 42, 'bad\npath', '/outside/file', '~other/file', 'file:///tmp/file'], root))
      .toEqual(['/outside/file', '~other/file', 'file:///tmp/file'])
    expect(getExternalTargetFiles(null, root)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('resolves literal POSIX backslashes without turning them into separators', () => {
    symlinkSync(join(scratch, 'outside'), join(root, 'literal\\link'), 'junction')
    symlinkSync(join(scratch, 'outside'), join(root, ' spaced link '), 'junction')
    expect(getExternalTargetFiles(['literal\\link/new.txt', ' spaced link /new.txt'], root))
      .toEqual(['literal\\link/new.txt', ' spaced link /new.txt'])
  })

  it('keeps explicit external warnings when the worktree is missing and warns for dangling symlinks', () => {
    symlinkSync(join(scratch, 'absent'), join(root, 'broken'), 'junction')
    expect(getExternalTargetFiles(['local.txt', '/outside/file'], join(scratch, 'missing'))).toEqual(['/outside/file'])
    expect(getExternalTargetFiles(['broken/file.txt'], root)).toEqual(['broken/file.txt'])
  })

  it('gives the same answer per bead through a shared map and keeps only successful resolutions', () => {
    symlinkSync(join(scratch, 'absent'), join(root, 'broken'), 'junction')
    const targets = ['linked/existing.txt', 'linked/new/nested.txt', 'local/new.txt', 'internal/new.txt', 'broken/file.txt', 'missing/file.txt']
    const external = getExternalTargetFiles(targets, root)
    expect(external).toEqual(['linked/existing.txt', 'linked/new/nested.txt', 'broken/file.txt'])

    const realpaths = new Map<string, string>()
    expect(targets.map((target) => getExternalTargetFiles([target], root, realpaths)))
      .toEqual(targets.map((target) => external.includes(target) ? [target] : []))
    const realRoot = realpathSync(root)
    expect(realpaths.get(root)).toBe(realRoot)
    expect(realpaths.get(join(realRoot, 'linked'))).toBe(realpathSync(join(scratch, 'outside')))
    expect(realpaths.get(join(realRoot, 'internal'))).toBe(join(realRoot, 'local'))
    // Failures are not kept, so every later lookup retries them as before.
    expect(realpaths.has(join(realRoot, 'broken'))).toBe(false)
    expect(realpaths.has(join(realRoot, 'missing'))).toBe(false)
    // Later lookups read the map rather than the disk.
    realpaths.set(join(realRoot, 'local'), realpathSync(join(scratch, 'outside')))
    expect(getExternalTargetFiles(['local/new.txt'], root, realpaths)).toEqual(['local/new.txt'])
  })

  it('starts a fresh map per call, so a link swapped in between reads is seen', () => {
    mkdirSync(join(root, 'swapped'))
    expect(getExternalTargetFiles(['swapped/new.txt'], root)).toEqual([])
    rmSync(join(root, 'swapped'), { recursive: true })
    symlinkSync(join(scratch, 'outside'), join(root, 'swapped'), 'junction')
    expect(getExternalTargetFiles(['swapped/new.txt'], root)).toEqual(['swapped/new.txt'])
  })
})
