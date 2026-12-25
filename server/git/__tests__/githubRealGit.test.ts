import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { makeTempDir, pinGitLineEndings, removeTempDir } from '../../test/tempDir'
import { ensureNoUntrackedPathsClobberedBy, ensureNoUntrackedPathsOverwrittenBy, readGitDiff, syncLocalBaseBranch } from '../github'
import { getCurrentBranch } from '../repository'

const roots: string[] = []
const SWAP_DIR = 'swap'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function write(repo: string, file: string, content = file): void {
  mkdirSync(dirname(resolve(repo, file)), { recursive: true })
  writeFileSync(resolve(repo, file), content)
}

function commitAll(repo: string): void {
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'change')
}

function createRepo(...files: string[]): string {
  const root = makeTempDir('looptroop-github-real-')
  roots.push(root)
  git(root, 'init', '-q', '--initial-branch=main')
  pinGitLineEndings(root)
  git(root, 'config', 'user.email', 'test@example.com')
  git(root, 'config', 'user.name', 'LoopTroop Test')
  write(root, '.gitignore', '*.secret\n')
  for (const file of files) write(root, file)
  commitAll(root)
  git(root, 'checkout', '-q', '-b', 'ticket')
  return root
}

/** Replaces whatever is at `swap` and commits it. */
function swap(repo: string, replace: () => void): void {
  rmSync(resolve(repo, SWAP_DIR), { recursive: true, force: true })
  replace()
  commitAll(repo)
}

const checkRewrite = (repo: string) => () => {
  ensureNoUntrackedPathsClobberedBy(repo, 'main', 'the rewrite')
  ensureNoUntrackedPathsOverwrittenBy(repo, git(repo, 'diff', '--name-only', '--no-renames', 'main', 'HEAD').split('\n'), 'the rewrite')
}

afterEach(() => {
  for (const root of roots.splice(0)) removeTempDir(root)
})

describe('rewrite protection on a real repository', () => {
  it.each([
    ['a file became a directory', 'swap', (repo: string) => write(repo, 'swap/a')],
    ['a directory became a file', 'swap/a', (repo: string) => write(repo, 'swap')],
    ['a directory became a link to a file', 'swap/a', (repo: string) => symlinkSync('.gitignore', resolve(repo, 'swap'))],
    ['a directory became a link to a directory holding the same file', 'swap/a', (repo: string) => {
      write(repo, 'other/a')
      symlinkSync('other', resolve(repo, 'swap'))
    }],
  ])('allows a committed swap where %s', (_label, original, replace) => {
    const repo = createRepo(original)
    swap(repo, () => replace(repo))
    expect(checkRewrite(repo)).not.toThrow()
  })

  it.each([
    ['an ignored file', (repo: string) => write(repo, 'swap/my.secret')],
    ['an untracked file', (repo: string) => write(repo, 'swap/notes.txt')],
    ['a nested repository', (repo: string) => {
      mkdirSync(resolve(repo, 'swap/nested'))
      git(resolve(repo, 'swap/nested'), 'init', '-q')
    }],
  ])('refuses to replace a directory that holds %s', (_label, addLocal) => {
    const repo = createRepo('swap')
    swap(repo, () => write(repo, 'swap/a'))
    addLocal(repo)
    expect(checkRewrite(repo)).toThrow('Local files would be overwritten by the rewrite: swap')
  })

  it('allows a case-only rename on a disk that finds the file under both names', () => {
    const repo = createRepo('Docs/a')
    git(repo, 'rm', '-q', '-r', 'Docs')
    write(repo, 'docs/A')
    commitAll(repo)
    git(repo, 'config', 'core.ignoreCase', 'true')
    // Stands in for the case-insensitive disk, where these are one file.
    if (!existsSync(resolve(repo, 'Docs/a'))) {
      mkdirSync(resolve(repo, 'Docs'))
      linkSync(resolve(repo, 'docs/A'), resolve(repo, 'Docs/a'))
    }
    expect(checkRewrite(repo)).not.toThrow()
  })

  it.runIf(process.platform === 'linux')('refuses to replace an untracked file whose name differs from a tracked one only in case', () => {
    const repo = createRepo('Notes')
    git(repo, 'rm', '-q', 'Notes')
    write(repo, 'NOTES')
    commitAll(repo)
    write(repo, 'Notes', 'local')
    expect(checkRewrite(repo)).toThrow('Local files would be overwritten by the rewrite: Notes')
  })

  it('refuses to replace a directory that contains a submodule', () => {
    const repo = createRepo('swap')
    swap(repo, () => {
      const nested = resolve(repo, 'swap/module')
      mkdirSync(nested, { recursive: true })
      git(nested, 'init', '-q')
      git(nested, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x')
    })
    expect(checkRewrite(repo)).toThrow('Local files would be overwritten by the rewrite: swap')
  })

  it('refuses to replace an untracked link, even a dangling one', () => {
    const repo = createRepo('swap/a')
    git(repo, 'rm', '-q', '-r', 'swap')
    git(repo, 'commit', '-q', '-m', 'remove')
    symlinkSync('missing', resolve(repo, 'swap'))
    expect(checkRewrite(repo)).toThrow('Local files would be overwritten by the rewrite: swap')
  })
})

describe('branches and diffs on a real repository', () => {
  it('names the current branch when a tag has the same name', () => {
    const repo = createRepo()
    git(repo, 'tag', 'ticket')
    expect(getCurrentBranch(repo)).toBe('ticket')
    git(repo, 'checkout', '-q', '-b', 'heads/odd')
    expect(getCurrentBranch(repo)).toBe('heads/odd')
    git(repo, 'checkout', '-q', '--detach')
    expect(getCurrentBranch(repo)).toBeNull()
  })

  it.runIf(process.platform !== 'win32')('keeps unpushed commits on the local base branch when its checkout hook fails', async () => {
    const repo = createRepo()
    const origin = makeTempDir('looptroop-github-origin-')
    roots.push(origin)
    git(origin, 'init', '-q', '--bare')
    git(repo, 'remote', 'add', 'origin', origin)
    git(repo, 'push', '-q', 'origin', 'main')
    git(repo, 'checkout', '-q', 'main')
    write(repo, 'unpushed')
    commitAll(repo)
    const unpushed = git(repo, 'rev-parse', 'main')
    git(repo, 'checkout', '-q', 'ticket')
    const hook = resolve(repo, '.git/hooks/post-checkout')
    write(repo, '.git/hooks/post-checkout', '#!/bin/sh\necho unhappy >&2\nexit 1\n')
    chmodSync(hook, 0o755)

    await expect(syncLocalBaseBranch(repo, 'main')).rejects.toThrow('unhappy')
    expect(git(repo, 'rev-parse', 'main')).toBe(unpushed)
    expect(existsSync(resolve(repo, 'unpushed'))).toBe(true)
  })

  it('reads a diff without the colours or external tool of the user\'s Git configuration', () => {
    const repo = createRepo()
    write(repo, 'added')
    commitAll(repo)
    const plain = readGitDiff(repo, 'main', 'ticket')
    git(repo, 'config', 'color.ui', 'always')
    git(repo, 'config', 'diff.external', 'false')
    git(repo, 'config', 'diff.noprefix', 'true')
    expect(readGitDiff(repo, 'main', 'ticket')).toEqual(plain)
    expect(plain.patch).toContain('+added')
    expect(readFileSync(resolve(repo, 'added'), 'utf8')).toBe('added')
  })
})
