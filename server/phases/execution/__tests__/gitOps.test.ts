import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { disableGitAutoMaintenance, makeTempDir, pinGitLineEndings, removeTempDir } from '../../../test/tempDir'
import {
  captureBeadDiff,
  commitBeadChanges,
  getExecutionSetupCommitExcludedRoots,
  recordBeadStartCommit,
  resetToBeadStart,
} from '../gitOps'
import {
  applyOpencodeStepsConfig,
  getOpencodeStepsRestoreMarkerPath,
  hasPendingOpencodeStepsRestore,
  isRootOpencodeConfigPath,
  restoreOpencodeStepsConfig,
} from '../opencodeStepsConfig'
import { TEST } from '../../../test/factories'

const BRANCH = TEST.externalId

// ---------------------------------------------------------------------------
// Helpers for integration tests — real git repos in OS temp directories
// ---------------------------------------------------------------------------

function buildGitRepo(): string {
  const dir = makeTempDir('gitops-template-')
  execFileSync('git', ['-C', dir, 'init'], { stdio: 'pipe' })
  disableGitAutoMaintenance(dir)
  pinGitLineEndings(dir)
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'pipe' })
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'pipe' })
  writeFileSync(join(dir, 'hello.ts'), 'const x = 1\n')
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'pipe' })
  execFileSync('git', ['-C', dir, 'commit', '-m', 'initial'], { stdio: 'pipe' })
  return dir
}

let templateRepo: string | undefined

afterAll(() => {
  if (templateRepo) removeTempDir(templateRepo)
})

/**
 * A fresh repository per test, copied from one built once per file: a build
 * is seven git processes, a copy is one. The repository records no absolute
 * path (no remote, no worktree), so the copy differs only in its files' stat
 * data, and refreshing the index makes it match them as a fresh build would.
 */
function createGitRepo(): string {
  templateRepo ??= buildGitRepo()
  const dir = makeTempDir('gitops-test-')
  cpSync(templateRepo, dir, { recursive: true })
  execFileSync('git', ['-C', dir, 'update-index', '--refresh'], { stdio: 'pipe' })
  return dir
}

function headSha(dir: string): string {
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
}

function createBareRemote(): string {
  const dir = makeTempDir('gitops-remote-')
  execFileSync('git', ['init', '--bare', dir], { stdio: 'pipe' })
  // Tests push here, and a received push starts the same detached maintenance
  // the template avoids; it would race the directory's removal.
  disableGitAutoMaintenance(dir)
  pinGitLineEndings(dir)
  return dir
}

// ---------------------------------------------------------------------------
// recordBeadStartCommit
// ---------------------------------------------------------------------------

describe('recordBeadStartCommit', () => {
  let repoDir: string

  beforeAll(() => {
    repoDir = createGitRepo()
  })

  afterAll(() => {
    removeTempDir(repoDir)
  })

  it('returns a valid 40-char hex SHA', () => {
    expect(recordBeadStartCommit(repoDir)).toMatch(/^[0-9a-f]{40}$/)
  })

  it('matches git rev-parse HEAD', () => {
    expect(recordBeadStartCommit(repoDir)).toBe(headSha(repoDir))
  })
})

// ---------------------------------------------------------------------------
// resetToBeadStart
// ---------------------------------------------------------------------------

describe('resetToBeadStart', () => {
  const repoDirs: string[] = []
  const externalMarkers: string[] = []

  function makeFreshRepo(): [dir: string, sha: string] {
    const dir = createGitRepo()
    repoDirs.push(dir)
    return [dir, headSha(dir)]
  }

  afterAll(() => {
    for (const dir of repoDirs) removeTempDir(dir)
    for (const marker of externalMarkers) rmSync(marker, { force: true })
  })

  it.each([1, 2])('stops later reset mutations when recovery ownership is lost at stage %s', async (lostStage) => {
    const [dir, sha] = makeFreshRepo()
    writeFileSync(join(dir, 'hello.ts'), 'changed tracked work')
    writeFileSync(join(dir, 'untracked.ts'), 'new local work')
    let stage = 0
    await expect(resetToBeadStart(dir, sha, { beforeMutation: () => {
      if (++stage === lostStage) throw new Error('Recovery ownership changed')
    } })).rejects.toThrow('Recovery ownership changed')
    expect(readFileSync(join(dir, 'untracked.ts'), 'utf8')).toBe('new local work')
    expect(readFileSync(join(dir, 'hello.ts'), 'utf8')).toBe(lostStage === 1 ? 'changed tracked work' : 'const x = 1\n')
  })

  it('reverts uncommitted file changes to tracked files', async () => {
    const [dir, sha] = makeFreshRepo()
    writeFileSync(join(dir, 'hello.ts'), 'const x = CHANGED\n')
    await resetToBeadStart(dir, sha)
    expect(readFileSync(join(dir, 'hello.ts'), 'utf8')).toBe('const x = 1\n')
  })

  it('removes untracked files (git clean -fd)', async () => {
    const [dir, sha] = makeFreshRepo()
    writeFileSync(join(dir, 'untracked.ts'), 'export const y = 2\n')
    await resetToBeadStart(dir, sha)
    expect(() => readFileSync(join(dir, 'untracked.ts'), 'utf8')).toThrow()
  })

  it('removes untracked directories created by local bootstrap steps', async () => {
    const [dir, sha] = makeFreshRepo()
    mkdirSync(join(dir, '.tools', 'go', 'bin'), { recursive: true })
    mkdirSync(join(dir, '.cache', 'go-mod'), { recursive: true })
    writeFileSync(join(dir, '.tools', 'go', 'bin', 'go'), 'binary\n')
    writeFileSync(join(dir, '.cache', 'go-mod', 'state.txt'), 'cached\n')
    await resetToBeadStart(dir, sha)
    expect(() => readFileSync(join(dir, '.tools', 'go', 'bin', 'go'), 'utf8')).toThrow()
    expect(() => readFileSync(join(dir, '.cache', 'go-mod', 'state.txt'), 'utf8')).toThrow()
  })

  it('leaves git status clean after reset', async () => {
    const [dir, sha] = makeFreshRepo()
    writeFileSync(join(dir, 'hello.ts'), 'modified content\n')
    writeFileSync(join(dir, 'extra.ts'), 'extra\n')
    await resetToBeadStart(dir, sha)
    const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'], {
      encoding: 'utf8',
    }).trim()
    expect(status).toBe('')
  })

  it('preserves ignored files (git clean -fd does NOT remove .gitignore entries)', async () => {
    // Demonstrates that `clean -fd` (without -x) leaves ignored files intact.
    // Only `clean -fdx` would remove them — a future accidental change to -fdx
    // would cause this test to fail, surfacing the semantic regression.
    const [dir] = makeFreshRepo()
    // Commit a .gitignore so *.log files are ignored from this point on
    writeFileSync(join(dir, '.gitignore'), '*.log\n')
    execFileSync('git', ['-C', dir, 'add', '.gitignore'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add gitignore'], { stdio: 'pipe' })
    const shaWithGitignore = headSha(dir)

    // Create an ignored file — it should survive resetToBeadStart
    writeFileSync(join(dir, 'debug.log'), 'log content\n')

    await resetToBeadStart(dir, shaWithGitignore)

    expect(readFileSync(join(dir, 'debug.log'), 'utf8')).toBe('log content\n')
  })

  it('preserves LoopTroop ticket artifacts when the .ticket exclusion is supplied', async () => {
    const [dir, sha] = makeFreshRepo()
    mkdirSync(join(dir, '.ticket', 'beads', 'master', '.beads'), { recursive: true })
    mkdirSync(join(dir, '.ticket', 'meta'), { recursive: true })
    mkdirSync(join(dir, '.ticket', 'approvals'), { recursive: true })
    mkdirSync(join(dir, '.ticket', 'ui', 'artifact-companions'), { recursive: true })
    mkdirSync(join(dir, '.ticket', 'runtime', 'execution-setup'), { recursive: true })
    writeFileSync(join(dir, '.ticket', 'beads', 'master', '.beads', 'issues.jsonl'), '{"id":"bead-1"}\n')
    writeFileSync(join(dir, '.ticket', 'prd.yaml'), 'artifact: prd\n')
    writeFileSync(join(dir, '.ticket', 'relevant-files.yaml'), 'files: []\n')
    writeFileSync(join(dir, '.ticket', 'meta', 'ticket.meta.json'), '{"baseBranch":"master"}\n')
    writeFileSync(join(dir, '.ticket', 'approvals', 'beads.json'), '{"approved":true}\n')
    writeFileSync(join(dir, '.ticket', 'ui', 'artifact-companions', 'beads_expanded.json'), '{"ok":true}\n')
    writeFileSync(join(dir, '.ticket', 'runtime', 'execution-log.jsonl'), '{"message":"kept"}\n')
    writeFileSync(join(dir, '.ticket', 'runtime', 'execution-setup-profile.json'), '{"status":"ready"}\n')
    writeFileSync(join(dir, '.ticket', 'runtime', 'execution-setup', 'cache.txt'), 'warm\n')
    writeFileSync(join(dir, 'scratch.ts'), 'throw new Error("remove")\n')

    await resetToBeadStart(dir, sha, {
      preservePaths: ['.ticket'],
    })

    expect(readFileSync(join(dir, '.ticket', 'beads', 'master', '.beads', 'issues.jsonl'), 'utf8')).toContain('bead-1')
    expect(readFileSync(join(dir, '.ticket', 'prd.yaml'), 'utf8')).toContain('artifact: prd')
    expect(readFileSync(join(dir, '.ticket', 'relevant-files.yaml'), 'utf8')).toContain('files: []')
    expect(readFileSync(join(dir, '.ticket', 'meta', 'ticket.meta.json'), 'utf8')).toContain('master')
    expect(readFileSync(join(dir, '.ticket', 'approvals', 'beads.json'), 'utf8')).toContain('approved')
    expect(readFileSync(join(dir, '.ticket', 'ui', 'artifact-companions', 'beads_expanded.json'), 'utf8')).toContain('ok')
    expect(readFileSync(join(dir, '.ticket', 'runtime', 'execution-log.jsonl'), 'utf8')).toContain('"kept"')
    expect(readFileSync(join(dir, '.ticket', 'runtime', 'execution-setup-profile.json'), 'utf8')).toContain('"ready"')
    expect(readFileSync(join(dir, '.ticket', 'runtime', 'execution-setup', 'cache.txt'), 'utf8')).toBe('warm\n')
    expect(() => readFileSync(join(dir, 'scratch.ts'), 'utf8')).toThrow()
  })

  it('preserves only the root config when clean uses a root-anchored exclusion', async () => {
    const [dir] = makeFreshRepo()
    writeFileSync(join(dir, 'opencode.json'), '{}\n')
    mkdirSync(join(dir, 'nested'), { recursive: true })
    writeFileSync(join(dir, 'nested', 'opencode.json'), '{}\n')

    await resetToBeadStart(dir, headSha(dir), { preservePaths: ['/opencode.json'] })

    expect(readFileSync(join(dir, 'opencode.json'), 'utf8')).toBe('{}\n')
    expect(() => readFileSync(join(dir, 'nested', 'opencode.json'), 'utf8')).toThrow()
  })

  it('refuses to reset a tracked config with an unresolved cap restore', async () => {
    const [dir] = makeFreshRepo()
    const configPath = join(dir, 'opencode.json')
    writeFileSync(configPath, '{"agent":{"build":{"steps":25}},"edited":true}\n')
    execFileSync('git', ['-C', dir, 'add', 'opencode.json'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'track OpenCode config'], { stdio: 'pipe' })
    mkdirSync(join(dir, '.ticket'), { recursive: true })
    const markerPath = getOpencodeStepsRestoreMarkerPath(join(dir, '.ticket'))
    externalMarkers.push(markerPath)
    mkdirSync(dirname(markerPath), { recursive: true })
    writeFileSync(markerPath, `${JSON.stringify({
      schemaVersion: 1,
      owner: 'looptroop/opencode-steps',
      configPath: resolve(dir, 'opencode.json'),
      createdAt: new Date().toISOString(),
      pid: process.pid,
      originalType: 'file',
      originalContent: '{}\n',
      writtenSha256: '0'.repeat(64),
    }, null, 2)}\n`)

    await expect(resetToBeadStart(dir, headSha(dir))).rejects.toThrow(/restore is unresolved/)
    expect(readFileSync(configPath, 'utf8')).toContain('"edited":true')
  })

  it('refuses to reset an edited config created by a real cap application', async () => {
    const [dir] = makeFreshRepo()
    const ticketDir = join(dir, '.ticket')
    mkdirSync(ticketDir, { recursive: true })
    const applied = applyOpencodeStepsConfig({ ticketDir, worktreePath: dir, steps: 25, protocol: 'v1' })
    externalMarkers.push(getOpencodeStepsRestoreMarkerPath(ticketDir))
    if (!applied.applied) throw new Error('expected the step cap to apply')
    writeFileSync(join(dir, 'opencode.json'), '{"edited":true}\n')

    expect(restoreOpencodeStepsConfig(applied.handle)).toBe('conflict')
    expect(existsSync(join(ticketDir, 'opencode-steps-restore.json'))).toBe(true)
    expect(hasPendingOpencodeStepsRestore(ticketDir, dir)).toBe(true)
    await expect(resetToBeadStart(dir, headSha(dir))).rejects.toThrow(/restore is unresolved/)
    expect(readFileSync(join(dir, 'opencode.json'), 'utf8')).toBe('{"edited":true}\n')
  })
})

// ---------------------------------------------------------------------------
// captureBeadDiff
// ---------------------------------------------------------------------------

describe('captureBeadDiff', () => {
  const repoDirs: string[] = []

  function makeFreshRepo(): [dir: string, sha: string] {
    const dir = createGitRepo()
    repoDirs.push(dir)
    return [dir, headSha(dir)]
  }

  afterAll(() => {
    for (const dir of repoDirs) removeTempDir(dir)
  })

  it('reports an empty diff when there are no changes since the start commit', () => {
    const [dir, sha] = makeFreshRepo()
    expect(captureBeadDiff(dir, sha)).toEqual({ ok: true, diff: '' })
  })

  it('reports a git failure as an error rather than as an empty diff', () => {
    const [dir] = makeFreshRepo()
    const result = captureBeadDiff(dir, 'not-a-commit')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('Expected the bogus start commit to fail')
    expect(result.error).toBeTruthy()
  })

  it('returns non-empty diff when files are changed and committed after the start commit', () => {
    const [dir, sha] = makeFreshRepo()
    writeFileSync(join(dir, 'hello.ts'), 'const x = 2\n')
    execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'update hello'], { stdio: 'pipe' })
    const result = captureBeadDiff(dir, sha)
    if (!result.ok) throw new Error(result.error)
    expect(result.diff.length).toBeGreaterThan(0)
    expect(result.diff).toContain('hello.ts')
  })

  it('writes the plain file headers the diff viewer reads, whatever the Git configuration', () => {
    const [dir, sha] = makeFreshRepo()
    writeFileSync(join(dir, 'café.ts'), 'export {}\n')
    execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add'], { stdio: 'pipe' })
    for (const key of ['diff.noprefix', 'diff.mnemonicPrefix']) {
      execFileSync('git', ['-C', dir, 'config', key, 'true'], { stdio: 'pipe' })
    }
    const result = captureBeadDiff(dir, sha)
    if (!result.ok) throw new Error(result.error)
    expect(result.diff.split('\n')[0]).toBe('diff --git a/café.ts b/café.ts')
  })

  it('excludes both LoopTroop control directories from the diff', () => {
    const [dir, sha] = makeFreshRepo()
    // Commit a regular file change
    writeFileSync(join(dir, 'feature.ts'), 'export const f = true\n')
    execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add feature'], { stdio: 'pipe' })
    // Commit a .ticket/ file alongside it
    mkdirSync(join(dir, '.ticket'), { recursive: true })
    writeFileSync(join(dir, '.ticket', 'prd.yaml'), 'title: test\n')
    execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add ticket artifact'], { stdio: 'pipe' })
    mkdirSync(join(dir, '.looptroop'), { recursive: true })
    writeFileSync(join(dir, '.looptroop', 'state.json'), '{}\n')
    execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add looptroop state'], { stdio: 'pipe' })
    const result = captureBeadDiff(dir, sha)
    if (!result.ok) throw new Error(result.error)
    expect(result.diff).toContain('feature.ts')
    expect(result.diff).not.toContain('.ticket')
    expect(result.diff).not.toContain('.looptroop')
  })
})

// ---------------------------------------------------------------------------
// commitBeadChanges
// ---------------------------------------------------------------------------

describe('commitBeadChanges', () => {
  const repoDirs: string[] = []
  const externalMarkers: string[] = []

  function makeFreshRepo(): string {
    const dir = createGitRepo()
    repoDirs.push(dir)
    return dir
  }

  afterAll(() => {
    for (const dir of repoDirs) removeTempDir(dir)
    for (const marker of externalMarkers) rmSync(marker, { force: true })
  })

  function status(dir: string): string {
    return execFileSync('git', ['-C', dir, 'status', '--porcelain=v1'], { encoding: 'utf8' }).trim()
  }

  function commitAll(dir: string, message: string): void {
    execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', message], { stdio: 'pipe' })
  }

  function lastCommit(dir: string): string[] {
    return execFileSync('git', ['-C', dir, 'show', '--format=', '--name-status', '--no-renames', 'HEAD'], { encoding: 'utf8' }).trim().split('\n')
  }

  it('commits what is below a directory that replaced a file, and nothing ignored', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'config'), 'x\n')
    writeFileSync(join(dir, '.gitignore'), '*.secret\n')
    commitAll(dir, 'seed')
    rmSync(join(dir, 'config'))
    mkdirSync(join(dir, 'config'))
    writeFileSync(join(dir, 'config', 'a.ts'), 'a\n')
    writeFileSync(join(dir, 'config', 'my.secret'), 'PASSWORD')

    expect(await commitBeadChanges(dir, 'b', 'Split config')).toMatchObject({ committed: true })
    expect(lastCommit(dir)).toEqual(['D\tconfig', 'A\tconfig/a.ts'])
    expect(status(dir)).toBe('')
  })

  it('commits the deletion when the replacing directory holds only ignored files', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'config'), 'x\n')
    writeFileSync(join(dir, '.gitignore'), '*.secret\n')
    commitAll(dir, 'seed')
    rmSync(join(dir, 'config'))
    mkdirSync(join(dir, 'config'))
    writeFileSync(join(dir, 'config', 'my.secret'), 'PASSWORD')

    expect(await commitBeadChanges(dir, 'b', 'Move config')).toMatchObject({ committed: true })
    expect(lastCommit(dir)).toEqual(['D\tconfig'])
    expect(status(dir)).toBe('')
  })

  it('reports a deletion it cannot commit without taking other staged files along', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'config'), 'x\n')
    writeFileSync(join(dir, '.gitignore'), '*.secret\n')
    commitAll(dir, 'seed')
    rmSync(join(dir, 'config'))
    mkdirSync(join(dir, 'config'))
    writeFileSync(join(dir, 'config', 'my.secret'), 'PASSWORD')
    writeFileSync(join(dir, 'opencode.json'), '{}')
    execFileSync('git', ['-C', dir, 'add', 'opencode.json'])
    const before = headSha(dir)

    const result = await commitBeadChanges(dir, 'b', 'Move config', { excludePaths: ['opencode.json'] })

    expect(result).toMatchObject({ committed: false, error: expect.stringContaining('opencode.json') })
    expect(headSha(dir)).toBe(before)
  })

  it.runIf(process.platform !== 'win32')('commits a directory that became a symlink and a symlink that became a directory', async () => {
    const dir = makeFreshRepo()
    mkdirSync(join(dir, 'dir'))
    writeFileSync(join(dir, 'dir', 'a'), 'a\n')
    symlinkSync('dir', join(dir, 'link'))
    commitAll(dir, 'seed')
    rmSync(join(dir, 'dir'), { recursive: true })
    symlinkSync('hello.ts', join(dir, 'dir'))
    rmSync(join(dir, 'link'))
    mkdirSync(join(dir, 'link'))
    writeFileSync(join(dir, 'link', 'b'), 'b\n')

    expect(await commitBeadChanges(dir, 'b', 'Swap kinds')).toMatchObject({ committed: true })
    expect(lastCommit(dir)).toEqual(['A\tdir', 'D\tdir/a', 'D\tlink', 'A\tlink/b'])
    expect(status(dir)).toBe('')
  })

  it('keeps long path lists off the command line and leaves other staged files alone', async () => {
    const dir = makeFreshRepo()
    mkdirSync(join(dir, 'src'))
    for (let index = 0; index < 150; index += 1) writeFileSync(join(dir, 'src', `old-${index}.ts`), `${index}\n`)
    commitAll(dir, 'seed')
    for (let index = 0; index < 150; index += 1) {
      rmSync(join(dir, 'src', `old-${index}.ts`))
      writeFileSync(join(dir, 'src', `new-[${index}] ț.ts`), `new ${index}\n`)
    }
    writeFileSync(join(dir, 'opencode.json'), '{}\n')
    execFileSync('git', ['-C', dir, 'add', 'opencode.json'], { stdio: 'pipe' })
    const trace = join(dir, '.git', 'trace')
    process.env.GIT_TRACE = trace
    let result: Awaited<ReturnType<typeof commitBeadChanges>>
    try {
      result = await commitBeadChanges(dir, 'b', 'Many files', { excludePaths: ['opencode.json'] })
    } finally {
      delete process.env.GIT_TRACE
    }

    expect(result.committed).toBe(true)
    expect(result.committableFiles).toHaveLength(300)
    expect(lastCommit(dir)).toHaveLength(300)
    expect(status(dir)).toBe('A  opencode.json')
    // Windows refuses a command line over 32,767 characters.
    const longest = Math.max(...readFileSync(trace, 'utf8').split('\n').map((line) => (line.match(/:\(literal\)/g) ?? []).length))
    expect(longest).toBeLessThanOrEqual(100)
  })

  it('stores a plain diff whatever the user configured git to show', async () => {
    const dir = makeFreshRepo()
    const start = headSha(dir)
    writeFileSync(join(dir, 'feature.ts'), 'feature\n')
    commitAll(dir, 'work')
    const plain = captureBeadDiff(dir, start)
    execFileSync('git', ['-C', dir, 'config', 'color.ui', 'always'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'config', 'diff.external', 'echo'], { stdio: 'pipe' })

    expect(plain).toMatchObject({ ok: true, diff: expect.stringContaining('+feature') })
    expect(captureBeadDiff(dir, start)).toEqual(plain)
  })

  it('leaves nothing staged when the commit fails', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'feature.ts'), 'export const feature = true\n')
    const before = status(dir)
    // Signing with a program that does not exist fails the commit after the
    // index has already been written by `git add`.
    execFileSync('git', ['-C', dir, 'config', 'commit.gpgSign', 'true'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'config', 'gpg.program', join(dir, 'no-such-gpg')], { stdio: 'pipe' })

    const result = await commitBeadChanges(dir, 'bead-fail', 'Failing commit')

    expect(result.committed).toBe(false)
    expect(result.error).toContain('git commit failed')
    // Byte for byte what it was before the attempt. A failed commit used to
    // leave `feature.ts` staged, where it distorted the next bead's own
    // staged-changes probe.
    expect(status(dir)).toBe(before)
  })

  it('leaves a clean status after a successful commit', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'feature.ts'), 'export const feature = true\n')

    expect((await commitBeadChanges(dir, 'bead-clean', 'Add feature')).committed).toBe(true)

    // Committing from a throwaway index would produce the same commit and leave
    // the real index describing the state before it, so git would report the
    // freshly committed file as a staged reversal.
    expect(status(dir)).toBe('')
  })

  it('commits a staged rename as a move rather than leaving both copies', async () => {
    const dir = makeFreshRepo()
    execFileSync('git', ['-C', dir, 'mv', 'hello.ts', 'renamed.ts'], { stdio: 'pipe' })

    const result = await commitBeadChanges(dir, 'bead-rename', 'Rename a file')

    expect(result.committed).toBe(true)
    expect(status(dir)).toBe('')
    const tracked = execFileSync('git', ['-C', dir, 'ls-tree', '--name-only', '-r', 'HEAD'], { encoding: 'utf8' }).trim().split('\n')
    expect(tracked).toContain('renamed.ts')
    expect(tracked).not.toContain('hello.ts')
  })

  it('commits a case-only rename made on a case-insensitive disk', async () => {
    const dir = makeFreshRepo()
    execFileSync('git', ['-C', dir, 'config', 'core.ignoreCase', 'true'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'mv', '-f', 'hello.ts', 'Hello.ts'], { stdio: 'pipe' })
    // Such a disk answers to both names with the same file.
    if (!existsSync(join(dir, 'hello.ts'))) linkSync(join(dir, 'Hello.ts'), join(dir, 'hello.ts'))
    writeFileSync(join(dir, 'other.ts'), 'export {}\n')

    expect(await commitBeadChanges(dir, 'bead-case', 'Rename a file')).toMatchObject({ committed: true })

    expect(lastCommit(dir)).toEqual(['A\tHello.ts', 'D\thello.ts', 'A\tother.ts'])
  })

  it('commits the source deletion when a staged rename destination is deleted', async () => {
    const dir = makeFreshRepo()
    execFileSync('git', ['-C', dir, 'mv', 'hello.ts', 'renamed.ts'], { stdio: 'pipe' })
    rmSync(join(dir, 'renamed.ts'))

    const result = await commitBeadChanges(dir, 'bead-renamed-delete', 'Delete a renamed file')

    expect(result.committed).toBe(true)
    expect(status(dir)).toBe('')
    const tracked = execFileSync('git', ['-C', dir, 'ls-tree', '--name-only', '-r', 'HEAD'], { encoding: 'utf8' }).trim()
    expect(tracked).toBe('')
  })

  it('clears a staged copy destination deleted before the bead commit', async () => {
    const dir = makeFreshRepo()
    execFileSync('git', ['-C', dir, 'config', 'status.renames', 'copies'], { stdio: 'pipe' })
    copyFileSync(join(dir, 'hello.ts'), join(dir, 'copied.ts'))
    writeFileSync(join(dir, 'hello.ts'), 'const x = 2\n')
    execFileSync('git', ['-C', dir, 'add', '--', 'hello.ts', 'copied.ts'], { stdio: 'pipe' })
    rmSync(join(dir, 'copied.ts'))

    const result = await commitBeadChanges(dir, 'bead-copy-delete', 'Delete a copied file')

    expect(result.committed).toBe(true)
    expect(status(dir)).toBe('')
    expect(execFileSync('git', ['-C', dir, 'show', 'HEAD:hello.ts'], { encoding: 'utf8' })).toBe('const x = 2\n')
    const tracked = execFileSync('git', ['-C', dir, 'ls-tree', '--name-only', '-r', 'HEAD'], { encoding: 'utf8' })
    expect(tracked).not.toContain('copied.ts')
  })

  it('commits a glob-shaped rename without disturbing an excluded neighbour', async () => {
    const dir = makeFreshRepo()
    // Characterization, not a guard: `[id].tsx` is a dynamic route whose name
    // is a character class matching the `i.tsx` beside it, and this exercises
    // the hardest shape — a staged rename, whose *source* the commit pathspec
    // carries deliberately (that is what records the deletion) and which exists
    // in neither the worktree nor the index.
    //
    // It passes with or without `literalPathspec` at these call sites: git
    // resolves index entries exactly here, so the glob never wins. The hazard
    // is real but reachable only when the named path exists nowhere at all —
    // `server/git/__tests__/pathspecs.test.ts` pins that against real git. This
    // test exists to keep glob-shaped filenames working end to end.
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', '[id].tsx'), 'export const route = true\n')
    writeFileSync(join(dir, 'src', 'i.tsx'), 'export const sibling = true\n')
    execFileSync('git', ['-C', dir, 'add', '--', 'src'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add the route and its neighbour'], { stdio: 'pipe' })

    execFileSync('git', ['-C', dir, 'mv', 'src/[id].tsx', 'src/[slug].tsx'], { stdio: 'pipe' })
    writeFileSync(join(dir, 'src', 'i.tsx'), 'export const sibling = "edited elsewhere"\n')

    const result = await commitBeadChanges(dir, 'bead-glob-rename', 'Rename the route', {
      excludePaths: ['src/i.tsx'],
    })
    expect(result.committed).toBe(true)

    // The rename landed: the source name is gone from the tree, the new one is
    // there. (`--name-only` alone would hide this behind rename detection.)
    const tracked = execFileSync('git', ['-C', dir, 'ls-tree', '--name-only', '-r', 'HEAD'], { encoding: 'utf8' }).trim().split('\n')
    expect(tracked).toContain('src/[slug].tsx')
    expect(tracked).not.toContain('src/[id].tsx')

    // The discriminator: the excluded neighbour's edit must not be in the
    // commit. With a bare pathspec the glob matches it and it is committed
    // anyway, silently overriding `excludePaths`.
    const committedSibling = execFileSync('git', ['-C', dir, 'show', 'HEAD:src/i.tsx'], { encoding: 'utf8' })
    expect(committedSibling).toBe('export const sibling = true\n')
    expect(status(dir)).toContain('src/i.tsx')
  })

  it('returns { committed: false, pushed: false } when there are no changes', async () => {
    const dir = makeFreshRepo()
    expect(await commitBeadChanges(dir, 'bead-1', 'No changes')).toEqual({
      committed: false,
      pushed: false,
    })
  })

  it('clears a staged-then-deleted scratch file without poisoning the real commit', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'scratch.tmp'), 'temporary\n')
    execFileSync('git', ['-C', dir, 'add', '--', 'scratch.tmp'], { stdio: 'pipe' })
    rmSync(join(dir, 'scratch.tmp'))
    writeFileSync(join(dir, 'feature.ts'), 'export const feature = true\n')

    const result = await commitBeadChanges(dir, 'bead-ad', 'Clear deleted scratch')

    expect(result.committed).toBe(true)
    expect(execFileSync('git', ['-C', dir, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' }))
      .toContain('feature.ts')
    expect(execFileSync('git', ['-C', dir, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' }))
      .not.toContain('scratch.tmp')
    expect(status(dir)).toBe('')
    expect(await commitBeadChanges(dir, 'bead-ad-repeat', 'No stale scratch')).toEqual({
      committed: false,
      pushed: false,
    })
  })

  it('excludes the root config without excluding nested copies', async () => {
    const dir = makeFreshRepo()
    const ticketDir = join(dir, '.ticket')
    mkdirSync(ticketDir, { recursive: true })
    const applied = applyOpencodeStepsConfig({ ticketDir, worktreePath: dir, steps: 25, protocol: 'v1' })
    externalMarkers.push(getOpencodeStepsRestoreMarkerPath(ticketDir))
    if (!applied.applied) throw new Error('expected the step cap to apply')
    writeFileSync(join(dir, 'opencode.json'), '{"edited":true}\n')
    expect(restoreOpencodeStepsConfig(applied.handle)).toBe('conflict')
    expect(hasPendingOpencodeStepsRestore(ticketDir, dir)).toBe(true)
    mkdirSync(join(dir, 'nested'), { recursive: true })
    writeFileSync(join(dir, 'nested', 'opencode.json'), '{"nested": true}\n')

    const result = await commitBeadChanges(dir, 'bead-root-config', 'Exclude root config', {
      excludePaths: hasPendingOpencodeStepsRestore(ticketDir, dir) ? ['opencode.json'] : [],
    })

    expect(result.committed).toBe(true)
    const committedFiles = execFileSync('git', [
      '-C',
      dir,
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      'HEAD',
    ], { encoding: 'utf8' })
    expect(committedFiles).toContain('nested/opencode.json')
    expect(committedFiles).not.toContain('\nopencode.json\n')
    expect(status(dir)).toContain('opencode.json')
  })

  it.runIf(process.platform !== 'win32' && process.platform !== 'darwin')('keeps legal Linux config casing distinct', () => {
    expect(isRootOpencodeConfigPath('opencode.json')).toBe(true)
    expect(isRootOpencodeConfigPath('Opencode.json')).toBe(false)
    expect(isRootOpencodeConfigPath('nested/opencode.json')).toBe(false)
  })

  it('follows actual root filesystem casing without treating nested paths as root', () => {
    const dir = makeFreshRepo()
    const rootPath = resolve(dir, 'opencode.json')
    const alternatePath = resolve(dir, 'Opencode.json')
    writeFileSync(rootPath, 'root spelling\n')
    writeFileSync(alternatePath, 'alternate spelling\n')
    // This observes the filesystem without repeating the implementation's
    // canonical-path comparison: an equivalent case spelling overwrites the
    // first file, while a distinct spelling leaves its bytes intact.
    const equivalent = readFileSync(rootPath, 'utf8') === 'alternate spelling\n'
    mkdirSync(join(dir, 'nested'), { recursive: true })
    writeFileSync(join(dir, 'nested', 'Opencode.json'), 'nested spelling\n')

    expect(isRootOpencodeConfigPath('opencode.json', dir)).toBe(true)
    expect(isRootOpencodeConfigPath('Opencode.json', dir)).toBe(equivalent)
    expect(isRootOpencodeConfigPath('nested/Opencode.json', dir)).toBe(false)
  })

  it('commits allowed files and reports committed:true, pushed:false when no remote', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'feature.ts'), 'export const feature = true\n')
    const result = await commitBeadChanges(dir, 'bead-2', 'Add feature')
    expect(result.committed).toBe(true)
    expect(result.pushed).toBe(false)
    expect(result.error).toMatch(/push failed/)
  })

  it.each(['observe_only', 'validate_advisory', 'validate_required'] as const)('bypasses failing internal hooks for %s', async (policy) => {
    const dir = makeFreshRepo()
    const hookPath = join(dir, '.git', 'hooks', 'pre-commit')
    writeFileSync(hookPath, '#!/bin/sh\nexit 7\n')
    chmodSync(hookPath, 0o755)
    mkdirSync(join(dir, '.ticket/runtime'), { recursive: true })
    writeFileSync(join(dir, '.ticket/runtime/execution-setup-profile.json'), JSON.stringify({ git_hooks: { policy } }))
    writeFileSync(join(dir, 'feature.ts'), `export const policy = '${policy}'\n`)

    expect(await commitBeadChanges(dir, 'bead-hook', 'Hook policy')).toMatchObject({ committed: true })
  })

  it('runs failing internal hooks for use_native_hooks', async () => {
    const dir = makeFreshRepo()
    const hookPath = join(dir, '.git', 'hooks', 'pre-commit')
    writeFileSync(hookPath, '#!/bin/sh\nexit 7\n')
    chmodSync(hookPath, 0o755)
    mkdirSync(join(dir, '.ticket/runtime'), { recursive: true })
    writeFileSync(join(dir, '.ticket/runtime/execution-setup-profile.json'), JSON.stringify({
      git_hooks: { policy: 'use_native_hooks' },
    }))
    writeFileSync(join(dir, 'feature.ts'), 'export const policy = true\n')

    const result = await commitBeadChanges(dir, 'bead-hook', 'Hook policy')
    expect(result).toMatchObject({ committed: false, pushed: false })
    expect(result.error).toContain('git commit failed')
  })

  it('pushes the current ticket branch explicitly to origin without an upstream', async () => {
    const dir = makeFreshRepo()
    const remoteDir = createBareRemote()
    repoDirs.push(remoteDir)

    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remoteDir], { stdio: 'pipe' })
    const baseBranch = execFileSync('git', ['-C', dir, 'branch', '--show-current'], { encoding: 'utf8' }).trim()
    execFileSync('git', ['-C', dir, 'push', '-u', 'origin', baseBranch], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'checkout', '-b', BRANCH], { stdio: 'pipe' })
    writeFileSync(join(dir, 'feature.ts'), 'export const feature = 42\n')

    const result = await commitBeadChanges(dir, 'bead-remote', 'Push explicitly')

    expect(result).toMatchObject({ committed: true, pushed: true })
    const remoteSha = execFileSync('git', ['-C', dir, 'ls-remote', '--heads', 'origin', `refs/heads/${BRANCH}`], {
      encoding: 'utf8',
    }).trim().split(/\s+/)[0]
    expect(remoteSha).toBe(headSha(dir))
  })

  it('returns no commit and records skipped files when only generated noise exists', async () => {
    const dir = makeFreshRepo()
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')

    const result = await commitBeadChanges(dir, 'bead-3', 'Generated only')

    expect(result).toMatchObject({
      committed: false,
      pushed: false,
    })
    expect(result.skippedFiles).toEqual(['node_modules/pkg/index.js'])
    expect(result.generatedNoiseWarning).toContain('Suggested .gitignore entries: node_modules/')
  })

  it('returns { committed: false, pushed: false } when only .ticket files changed', async () => {
    const dir = makeFreshRepo()
    mkdirSync(join(dir, '.ticket', 'beads', 'master', '.beads'), { recursive: true })
    mkdirSync(join(dir, '.ticket', 'ui', 'artifact-companions'), { recursive: true })
    writeFileSync(join(dir, '.ticket', 'beads', 'master', '.beads', 'issues.jsonl'), '{"id":"bead-1"}\n')
    writeFileSync(join(dir, '.ticket', 'prd.yaml'), 'artifact: prd\n')
    writeFileSync(join(dir, '.ticket', 'ui', 'artifact-companions', 'beads_expanded.json'), '{"ok":true}\n')

    const result = await commitBeadChanges(dir, 'bead-ticket-only', 'Skip ticket state')

    expect(result).toMatchObject({
      committed: false,
      pushed: false,
    })
    expect(result.skippedFiles).toEqual(expect.arrayContaining([
      '.ticket/beads/master/.beads/issues.jsonl',
      '.ticket/prd.yaml',
      '.ticket/ui/artifact-companions/beads_expanded.json',
    ]))

    const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' })
    expect(status).toContain('.ticket/')
  })

  it('formats the commit message as bead(<beadId>): <beadTitle>', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'msg-test.ts'), 'export const m = 1\n')
    await commitBeadChanges(dir, 'bead-42', 'My Feature Title')
    const log = execFileSync('git', ['-C', dir, 'log', '--oneline', '-1'], {
      encoding: 'utf8',
    }).trim()
    expect(log).toContain('bead(bead-42): My Feature Title')
  })

  it('stages only committable files, leaving untracked generated noise alone', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'app.ts'), 'export const app = 1\n')
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'generated.js'), 'module.exports = true\n')
    const result = await commitBeadChanges(dir, 'bead-5', 'Mixed files')

    expect(result.skippedFiles).toEqual(['node_modules/generated.js'])
    // app.ts should be in the commit
    const showFiles = execFileSync('git', ['-C', dir, 'show', '--name-only', 'HEAD'], {
      encoding: 'utf8',
    })
    expect(showFiles).toContain('app.ts')
    // node_modules/generated.js should remain untracked
    const untrackedFiles = execFileSync('git', ['-C', dir, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' })
    expect(untrackedFiles).toContain('node_modules/generated.js')
  })

  it('commits code changes while leaving .ticket files untracked', async () => {
    const dir = makeFreshRepo()
    mkdirSync(join(dir, '.ticket', 'beads', 'master', '.beads'), { recursive: true })
    writeFileSync(join(dir, 'app.ts'), 'export const app = 1\n')
    writeFileSync(join(dir, '.ticket', 'beads', 'master', '.beads', 'issues.jsonl'), '{"id":"bead-1"}\n')

    const result = await commitBeadChanges(dir, 'bead-mixed-ticket', 'Commit code only')

    expect(result.committed).toBe(true)
    const committedFiles = execFileSync('git', [
      '-C',
      dir,
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      'HEAD',
    ], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    expect(committedFiles).toEqual(['app.ts'])

    const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' })
    expect(status).toContain('.ticket/')
  })

  it('does not commit pre-staged LoopTroop files alongside project changes', async () => {
    const dir = makeFreshRepo()
    mkdirSync(join(dir, '.ticket', 'runtime'), { recursive: true })
    writeFileSync(join(dir, '.ticket', 'runtime', 'secret.bin'), 'do not commit\n')
    execFileSync('git', ['-C', dir, 'add', '.ticket/runtime/secret.bin'], { stdio: 'pipe' })
    writeFileSync(join(dir, 'app.ts'), 'export const app = 1\n')

    const result = await commitBeadChanges(dir, 'bead-6', 'Skip staged LoopTroop file')

    expect(result.committed).toBe(true)
    const committedFiles = execFileSync('git', [
      '-C',
      dir,
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      'HEAD',
    ], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    expect(committedFiles).toContain('app.ts')
    expect(committedFiles).not.toContain('.ticket/runtime/secret.bin')

    const treeFiles = execFileSync('git', ['-C', dir, 'ls-tree', '-r', '--name-only', 'HEAD'], {
      encoding: 'utf8',
    })
    expect(treeFiles).not.toContain('.ticket/runtime/secret.bin')

    const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' })
    expect(status).toContain('.ticket/runtime/secret.bin')
  })

  it('commits arbitrary project file extensions and extensionless files', async () => {
    const dir = makeFreshRepo()
    writeFileSync(join(dir, 'asset.bin'), 'binary data\n')
    writeFileSync(join(dir, 'Makefile'), 'test:\n\t@echo ok\n')

    const result = await commitBeadChanges(dir, 'bead-any-file', 'Commit arbitrary project files')

    expect(result.committed).toBe(true)
    const committedFiles = execFileSync('git', [
      '-C',
      dir,
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      'HEAD',
    ], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    expect(committedFiles).toEqual(expect.arrayContaining(['asset.bin', 'Makefile']))
  })

  it.runIf(process.platform !== 'win32')('commits POSIX filenames with tabs, spaces, backslashes and non-ASCII bytes', async () => {
    const dir = makeFreshRepo()
    const names = ['a\tb', 'line\nfeed', 'sp ace ', 'back\\slash', 'ünï']
    for (const name of names) writeFileSync(join(dir, name), `content for ${name}\n`)

    const result = await commitBeadChanges(dir, 'bead-weird-paths', 'Keep opaque paths')

    expect(result.committed).toBe(true)
    const tree = execFileSync('git', ['-C', dir, 'ls-tree', '-r', '-z', '--name-only', 'HEAD'], { encoding: 'utf8' })
    for (const name of names) expect(tree).toContain(`${name}\0`)
    expect(status(dir)).toBe('')
  })

  it('commits tracked generated-output changes but skips untracked generated noise', async () => {
    const dir = makeFreshRepo()
    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(join(dir, 'dist', 'bundle.js'), 'tracked baseline\n')
    execFileSync('git', ['-C', dir, 'add', 'dist/bundle.js'], { stdio: 'pipe' })
    execFileSync('git', ['-C', dir, 'commit', '-m', 'track bundle'], { stdio: 'pipe' })

    writeFileSync(join(dir, 'dist', 'bundle.js'), 'tracked change\n')
    writeFileSync(join(dir, 'dist', 'scratch.js'), 'untracked scratch\n')

    const result = await commitBeadChanges(dir, 'bead-tracked-generated', 'Commit tracked generated file')

    expect(result.committed).toBe(true)
    expect(result.skippedFiles).toEqual(['dist/scratch.js'])
    const committedFiles = execFileSync('git', [
      '-C',
      dir,
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      'HEAD',
    ], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    expect(committedFiles).toEqual(['dist/bundle.js'])
  })

  it('commits deleted project files', async () => {
    const dir = makeFreshRepo()
    rmSync(join(dir, 'hello.ts'))

    const result = await commitBeadChanges(dir, 'bead-delete', 'Delete file')

    expect(result.committed).toBe(true)
    const committedFiles = execFileSync('git', [
      '-C',
      dir,
      'diff-tree',
      '--no-commit-id',
      '--name-status',
      '-r',
      'HEAD',
    ], { encoding: 'utf8' }).trim()
    expect(committedFiles).toContain('D\thello.ts')
  })

  it('does not commit files under execution setup profile temp roots or reusable artifacts', async () => {
    const dir = makeFreshRepo()
    mkdirSync(join(dir, '.ticket', 'runtime'), { recursive: true })
    mkdirSync(join(dir, '.ticket', 'runtime', 'execution-setup', 'tool-cache', 'go', 'src'), { recursive: true })
    mkdirSync(join(dir, '.repo-tool-cache', 'deps'), { recursive: true })
    writeFileSync(join(dir, '.ticket', 'runtime', 'execution-setup-profile.json'), JSON.stringify({
      schema_version: 1,
      ticket_id: 'T-1',
      artifact: 'execution_setup_profile',
      status: 'ready',
      summary: 'runtime roots',
      temp_roots: ['.ticket/runtime/execution-setup/tool-cache'],
      tooling_probe_commands: [],
      reusable_artifacts: [
        { path: '.repo-tool-cache', kind: 'cache', purpose: 'repository-required cache' },
      ],
      project_commands: {
        prepare: [],
        test_full: [],
        lint_full: [],
        typecheck_full: [],
      },
      quality_gate_policy: {
        tests: 'bead-test-commands-first',
        lint: 'impacted-or-package',
        typecheck: 'impacted-or-package',
        full_project_fallback: 'never-block-on-unrelated-baseline',
      },
      cautions: [],
    }))
    writeFileSync(join(dir, 'app.ts'), 'export const app = 1\n')
    writeFileSync(join(dir, '.ticket', 'runtime', 'execution-setup', 'tool-cache', 'go', 'src', 'runtime.go'), 'package runtime\n')
    writeFileSync(join(dir, '.repo-tool-cache', 'deps', 'state.ts'), 'export const cache = true\n')

    expect(getExecutionSetupCommitExcludedRoots(dir)).toEqual(expect.arrayContaining([
      '.ticket/runtime/execution-setup/tool-cache',
      '.repo-tool-cache',
    ]))

    const result = await commitBeadChanges(dir, 'bead-setup-roots', 'Skip setup roots')

    expect(result.committed).toBe(true)
    const committedFiles = execFileSync('git', [
      '-C',
      dir,
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      'HEAD',
    ], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    expect(committedFiles).toEqual(['app.ts'])

    const untrackedFiles = execFileSync('git', ['-C', dir, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' })
    expect(untrackedFiles).toContain('.repo-tool-cache/deps/state.ts')
    expect(untrackedFiles).toContain('.ticket/runtime/execution-setup-profile.json')
  })

  it('classifies approved workspace inputs as setup-only and excludes them from commits', async () => {
    const dir = makeFreshRepo()
    mkdirSync(join(dir, '.ticket', 'runtime'), { recursive: true })
    mkdirSync(join(dir, 'local-config'), { recursive: true })
    writeFileSync(join(dir, '.ticket', 'runtime', 'execution-setup-profile.json'), JSON.stringify({
      schema_version: 1,
      ticket_id: 'T-1',
      artifact: 'execution_setup_profile',
      status: 'ready',
      summary: 'approved workspace inputs',
      temp_roots: ['.ticket/runtime/execution-setup'],
      workspace_inputs: [
        {
          path: 'local-config',
          kind: 'directory',
          source_status: 'untracked',
          reason: 'The workspace needs local generated configuration.',
        },
      ],
      tooling_probe_commands: [],
      reusable_artifacts: [],
      project_commands: {
        prepare: [],
        test_full: [],
        lint_full: [],
        typecheck_full: [],
      },
      quality_gate_policy: {
        tests: 'bead-test-commands-first',
        lint: 'impacted-or-package',
        typecheck: 'impacted-or-package',
        full_project_fallback: 'never-block-on-unrelated-baseline',
      },
      cautions: [],
    }))
    writeFileSync(join(dir, 'local-config', 'project.json'), '{"local":true}\n')
    writeFileSync(join(dir, 'app.ts'), 'export const app = 1\n')

    expect(getExecutionSetupCommitExcludedRoots(dir)).toContain('local-config')

    const result = await commitBeadChanges(dir, 'bead-workspace-inputs', 'Skip approved workspace inputs')

    expect(result.committed).toBe(true)
    expect(result.skippedFiles).toContain('local-config/project.json')
    const committedFiles = execFileSync('git', [
      '-C',
      dir,
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      'HEAD',
    ], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    expect(committedFiles).toEqual(['app.ts'])
    expect(execFileSync('git', ['-C', dir, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' }))
      .toContain('local-config/project.json')
  })
})
