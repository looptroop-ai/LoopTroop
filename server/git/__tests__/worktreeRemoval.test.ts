import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { makeTempDir, pinGitLineEndings, removeTempDir } from '../../test/tempDir'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RunCommandTimeoutError } from '../runCommand'
import { assertNoIgnoredWorktreeFiles, removeWorktree } from '../worktreeRemoval'
import { getTicketWorktreePath } from '../../storage/paths'

const windows = vi.hoisted(() => ({ simulated: false, busyRemovals: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (windows.busyRemovals > 0) {
        windows.busyRemovals -= 1
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      }
      actual.rmSync(...args)
    },
  }
})

vi.mock('../../io/atomicWrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../io/atomicWrite')>()
  return {
    ...actual,
    retryWhileWindowsHoldsTheFile: <T>(operation: () => T) => actual.retryWhileWindowsHoldsTheFile(
      operation,
      windows.simulated ? { platform: 'win32', rename: () => {}, wait: () => {} } : undefined,
    ),
  }
})

const roots: string[] = []

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

function createRepoWithWorktree(worktreeName = 'TEST-1') {
  const root = makeTempDir('looptroop-worktree-removal-')
  roots.push(root)
  const projectRoot = resolve(root, 'project')
  const worktreesRoot = resolve(projectRoot, '.looptroop', 'worktrees')
  const worktreePath = resolve(worktreesRoot, worktreeName)

  mkdirSync(projectRoot, { recursive: true })
  git(projectRoot, ['init', '--initial-branch=main'])
  pinGitLineEndings(projectRoot)
  git(projectRoot, ['config', 'user.email', 'test@example.com'])
  git(projectRoot, ['config', 'user.name', 'LoopTroop Test'])
  writeFileSync(resolve(projectRoot, 'README.md'), 'fixture\n')
  git(projectRoot, ['add', 'README.md'])
  git(projectRoot, ['commit', '-m', 'Initial commit'])
  mkdirSync(worktreesRoot, { recursive: true })
  git(projectRoot, ['worktree', 'add', '-b', 'TEST-1', worktreePath])

  return { root, projectRoot, worktreesRoot, worktreePath }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    removeTempDir(root)
  }
})

describe('removeWorktree', () => {
  it('accepts a project reached through a symlinked ancestor', async () => {
    const { root, projectRoot, worktreePath } = createRepoWithWorktree()
    const alias = resolve(root, 'project-alias')
    symlinkSync(projectRoot, alias, 'junction')
    const worktreesRoot = resolve(alias, '.looptroop/worktrees')
    await removeWorktree({ projectRoot: alias, worktreesRoot, worktreePath: resolve(worktreesRoot, 'TEST-1') })
    expect(existsSync(worktreePath)).toBe(false)
  })
  it('unlinks an alias to a registered worktree without asking Git to remove its destination', async () => {
    const { projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    const alias = resolve(worktreesRoot, 'TEST-2')
    symlinkSync(worktreePath, alias, 'junction')
    await removeWorktree({ projectRoot, worktreesRoot, worktreePath: alias })
    expect(existsSync(alias)).toBe(false)
    expect(readFileSync(resolve(worktreePath, 'README.md'), 'utf8')).toBe('fixture\n')
    expect(git(projectRoot, ['worktree', 'list', '--porcelain'])).toContain(worktreePath.replaceAll('\\', '/'))
  })

  it('unlinks dangling worktree aliases', async () => {
    const { projectRoot, worktreesRoot } = createRepoWithWorktree()
    const alias = resolve(worktreesRoot, 'TEST-2')
    symlinkSync(resolve(projectRoot, 'missing'), alias, 'junction')
    await removeWorktree({ projectRoot, worktreesRoot, worktreePath: alias })
    expect(() => lstatSync(alias)).toThrow()
  })

  it.each(['worktrees', '.looptroop'])('rejects an internal alias at %s before deleting source files', async (component) => {
    const root = makeTempDir('looptroop-worktree-root-alias-')
    roots.push(root)
    const source = resolve(root, 'source')
    const worktreesRoot = resolve(root, '.looptroop', 'worktrees')
    const destination = component === 'worktrees' ? source : resolve(source, 'worktrees')
    mkdirSync(resolve(destination, 'TEST-1'), { recursive: true })
    if (component === 'worktrees') mkdirSync(resolve(root, '.looptroop'))
    symlinkSync(source, component === 'worktrees' ? worktreesRoot : resolve(root, '.looptroop'), 'junction')
    await expect(removeWorktree({ projectRoot: root, worktreesRoot, worktreePath: resolve(worktreesRoot, 'TEST-1') })).rejects.toThrow('must not be a symbolic link')
    expect(existsSync(resolve(destination, 'TEST-1'))).toBe(true)
  })
  it.runIf(process.platform !== 'win32')('removes read-only cache trees without following symlinks', async () => {
    const { root, projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    const externalTarget = resolve(root, 'external-target.txt')
    const moduleRoot = resolve(
      worktreePath,
      '.ticket/runtime/execution-setup/tool-cache/gomodcache/gopkg.in/yaml.v3@v3.0.1',
    )
    const readOnlyDir = resolve(moduleRoot, '.github')
    const readOnlyFile = resolve(readOnlyDir, 'dependabot.yml')
    const externalLink = resolve(readOnlyDir, 'external-link')

    mkdirSync(readOnlyDir, { recursive: true })
    writeFileSync(readOnlyFile, 'version: 2\n')
    writeFileSync(externalTarget, 'preserve me\n')
    chmodSync(externalTarget, 0o444)
    symlinkSync(externalTarget, externalLink)
    chmodSync(readOnlyFile, 0o444)
    chmodSync(readOnlyDir, 0o555)
    chmodSync(moduleRoot, 0o555)

    await removeWorktree({ projectRoot, worktreesRoot, worktreePath })

    expect(existsSync(worktreePath)).toBe(false)
    expect(readFileSync(externalTarget, 'utf8')).toBe('preserve me\n')
    expect(git(projectRoot, ['worktree', 'list', '--porcelain'])).not.toContain(worktreePath.replaceAll('\\', '/'))
  })

  it('falls back to filesystem removal and prunes after Git removal fails', async () => {
    const { projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    const commands: string[][] = []
    writeFileSync(resolve(worktreePath, '.gitignore'), '*.env\n')
    writeFileSync(resolve(worktreePath, 'local.env'), 'keep only when requested\n')

    await removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath,
      runGit: async (args) => {
        commands.push(args)
        if (args[1] === 'remove') throw new Error('simulated Git failure')
      },
    })

    expect(existsSync(worktreePath)).toBe(false)
    expect(commands).toEqual([
      ['worktree', 'remove', '--force', worktreePath],
      ['worktree', 'prune'],
    ])
  })

  it('retries the filesystem removal while Windows still holds a file in it', async () => {
    const { projectRoot, worktreesRoot } = createRepoWithWorktree()
    const leftover = resolve(worktreesRoot, 'TEST-2')
    mkdirSync(leftover)
    windows.simulated = true
    windows.busyRemovals = 2
    try {
      await removeWorktree({ projectRoot, worktreesRoot, worktreePath: leftover })
    } finally {
      windows.simulated = false
      windows.busyRemovals = 0
    }
    expect(existsSync(leftover)).toBe(false)
  })

  it('preserves the target when Git removal times out without verified state', async () => {
    const { projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    const commands: string[][] = []

    await expect(removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath,
      runGit: async (args) => {
        commands.push(args)
        throw new RunCommandTimeoutError('simulated timeout')
      },
    })).rejects.toBeInstanceOf(RunCommandTimeoutError)

    expect(commands).toEqual([['worktree', 'remove', '--force', worktreePath]])
    expect(readFileSync(resolve(worktreePath, 'README.md'), 'utf8')).toBe('fixture\n')
  })

  it('blocks conservative cleanup before Git removal when ignored files exist', async () => {
    const { projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    writeFileSync(resolve(worktreePath, '.gitignore'), '*.env\n')
    writeFileSync(resolve(worktreePath, 'local.env'), 'keep me\n')
    const commands: string[][] = []

    await expect(removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath,
      preserveIgnoredFiles: true,
      runGit: async (args) => { commands.push(args) },
    })).rejects.toThrow('ignored files outside LoopTroop roots')

    expect(commands).toEqual([])
    expect(readFileSync(resolve(worktreePath, 'local.env'), 'utf8')).toBe('keep me\n')
  })

  it('blocks conservative fallback cleanup when Git leaves a new ignored file', async () => {
    const { projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    writeFileSync(resolve(worktreePath, '.gitignore'), '*.env\n')

    await expect(removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath,
      preserveIgnoredFiles: true,
      runGit: async (args) => {
        if (args[1] !== 'remove') return
        writeFileSync(resolve(worktreePath, 'local.env'), 'keep me\n')
        throw new Error('simulated Git failure')
      },
    })).rejects.toThrow('ignored files outside LoopTroop roots')

    expect(readFileSync(resolve(worktreePath, 'local.env'), 'utf8')).toBe('keep me\n')
  })

  it('allows conservative cleanup after Git removes the target', async () => {
    const { projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()

    await removeWorktree({ projectRoot, worktreesRoot, worktreePath, preserveIgnoredFiles: true })

    expect(existsSync(worktreePath)).toBe(false)
  })

  it.runIf(process.platform !== 'win32')('preserves a trailing space in an actual Git worktree root', () => {
    const { worktreePath } = createRepoWithWorktree('TEST-1 ')

    expect(() => assertNoIgnoredWorktreeFiles(worktreePath)).not.toThrow()
  })

  it('allows a non-Git ticket skeleton without inspecting parent ignored files', async () => {
    const { projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    rmSync(worktreePath, { recursive: true, force: true })
    mkdirSync(resolve(worktreePath, '.ticket/runtime'), { recursive: true })
    appendFileSync(resolve(projectRoot, '.git/info/exclude'), '*.env\n')
    writeFileSync(resolve(projectRoot, 'parent.env'), 'outside the skeleton\n')

    await removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath,
      preserveIgnoredFiles: true,
      runGit: async (args) => {
        if (args[1] === 'remove') throw new Error('simulated Git failure')
      },
    })

    expect(existsSync(worktreePath)).toBe(false)
  })

  it('blocks a non-Git ticket skeleton containing its own file', async () => {
    const { projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    rmSync(worktreePath, { recursive: true, force: true })
    mkdirSync(resolve(worktreePath, '.ticket/runtime'), { recursive: true })
    writeFileSync(resolve(worktreePath, '.env'), 'keep me\n')

    await expect(removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath,
      preserveIgnoredFiles: true,
      runGit: async () => { throw new Error('must not run Git') },
    })).rejects.toThrow('non-Git worktree containing files outside its .ticket skeleton')

    expect(readFileSync(resolve(worktreePath, '.env'), 'utf8')).toBe('keep me\n')
  })

  it('fails closed when ignored-file inspection cannot run', () => {
    expect(() => assertNoIgnoredWorktreeFiles(resolve('/tmp', 'looptroop-not-a-repository')))
      .toThrow('Failed to inspect ignored worktree files')
  })

  it('revalidates the managed parent before fallback removal after Git yields', async () => {
    const { root, projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    const outside = resolve(root, 'outside')
    const movedRoot = resolve(root, 'worktrees-moved')
    mkdirSync(outside, { recursive: true })

    await expect(removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath,
      runGit: async (args) => {
        if (args[1] !== 'remove') return
        renameSync(worktreesRoot, movedRoot)
        symlinkSync(outside, worktreesRoot, 'junction')
      },
    })).rejects.toThrow(/escapes root|must not be a symbolic link/)

    expect(existsSync(resolve(movedRoot, 'TEST-1', 'README.md'))).toBe(true)
    expect(existsSync(resolve(outside, 'TEST-1'))).toBe(false)
  })

  it('preserves a replacement target after Git yields', async () => {
    const { root, projectRoot, worktreesRoot, worktreePath } = createRepoWithWorktree()
    const held = resolve(root, 'worktree-held')

    await expect(removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath,
      runGit: async (args) => {
        if (args[1] !== 'remove') return
        renameSync(worktreePath, held)
        mkdirSync(worktreePath, { recursive: true })
        writeFileSync(resolve(worktreePath, 'replacement.txt'), 'keep\n')
        throw new Error('simulated Git failure')
      },
    })).rejects.toThrow('Worktree target changed during removal')

    expect(readFileSync(resolve(worktreePath, 'replacement.txt'), 'utf8')).toBe('keep\n')
    expect(readFileSync(resolve(held, 'README.md'), 'utf8')).toBe('fixture\n')
  })

  it('rejects targets outside the managed worktrees root', async () => {
    const root = makeTempDir('looptroop-worktree-containment-')
    roots.push(root)
    const projectRoot = resolve(root, 'project')
    const worktreesRoot = resolve(projectRoot, '.looptroop', 'worktrees')
    const outsidePath = resolve(projectRoot, 'source')
    mkdirSync(outsidePath, { recursive: true })

    await expect(removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath: outsidePath,
    })).rejects.toThrow('outside the managed worktrees root')
    expect(existsSync(outsidePath)).toBe(true)
  })

  it('rejects an external destination behind a replaced worktrees parent', async () => {
    const root = makeTempDir('looptroop-worktree-link-')
    roots.push(root)
    const projectRoot = resolve(root, 'project')
    const worktreesRoot = resolve(projectRoot, '.looptroop', 'worktrees')
    const outside = resolve(root, 'outside')
    mkdirSync(resolve(projectRoot, '.looptroop'), { recursive: true })
    mkdirSync(resolve(outside, 'TEST-1'), { recursive: true })
    writeFileSync(resolve(outside, 'TEST-1', 'keep.txt'), 'preserve me')
    symlinkSync(outside, worktreesRoot, 'junction')
    const commands: string[][] = []

    await expect(removeWorktree({
      projectRoot,
      worktreesRoot,
      worktreePath: resolve(worktreesRoot, 'TEST-1'),
      runGit: async (args) => { commands.push(args) },
    })).rejects.toThrow('escapes root')
    expect(commands).toEqual([])
    expect(readFileSync(resolve(outside, 'TEST-1', 'keep.txt'), 'utf8')).toBe('preserve me')
  })

  it('removes a contained worktree alias without deleting its destination', async () => {
    const root = makeTempDir('looptroop-worktree-alias-')
    roots.push(root)
    const worktreesRoot = resolve(root, '.looptroop', 'worktrees')
    const destination = resolve(worktreesRoot, 'TEST-2')
    mkdirSync(destination, { recursive: true })
    writeFileSync(resolve(destination, 'keep.txt'), 'preserve me')
    symlinkSync(destination, resolve(worktreesRoot, 'TEST-1'), 'junction')

    await removeWorktree({
      projectRoot: root,
      worktreesRoot,
      worktreePath: getTicketWorktreePath(root, 'TEST-1'),
      runGit: async () => { throw new Error('Not a registered worktree') },
    })

    expect(existsSync(resolve(worktreesRoot, 'TEST-1'))).toBe(false)
    expect(readFileSync(resolve(destination, 'keep.txt'), 'utf8')).toBe('preserve me')
  })
})
