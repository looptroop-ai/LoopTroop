import { execFileSync } from 'node:child_process'
import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createFixtureRepoManager } from '../../../test/fixtureRepo'
import { applyOpencodeStepsConfig, restoreOpencodeStepsConfig } from '../../execution/opencodeStepsConfig'
import { prepareSquashCandidate, rewriteCandidateCommitWithFiles } from '../squash'
import { TEST } from '../../../test/factories'

const BRANCH = TEST.externalId

const repoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-squash-',
  files: {
    'README.md': 'base\n',
  },
})

function git(repoDir: string, args: string[]): string {
  return execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim()
}

afterAll(() => {
  repoManager.cleanup()
})

/**
 * A branch with one committed candidate change, which is what every rewrite
 * test starts from. Returns the two commits the rewrite needs.
 */
function makeCandidate(repoDir: string): { candidate: string; mergeBase: string } {
  git(repoDir, ['checkout', '-b', BRANCH])
  writeFileSync(resolve(repoDir, 'src.ts'), 'export const feature = true\n')
  git(repoDir, ['add', 'src.ts'])
  git(repoDir, ['commit', '-m', 'candidate'])
  return {
    candidate: git(repoDir, ['rev-parse', 'HEAD']),
    mergeBase: git(repoDir, ['merge-base', 'HEAD', 'main']),
  }
}

/**
 * The merge base carries what `seed` writes; the candidate deletes it and adds
 * `src.ts` instead. Both untracked-collision tests need exactly that shape.
 */
function makeCandidateDeleting(
  repoDir: string,
  seed: { write: () => void; paths: string[]; force?: boolean },
): { candidate: string; mergeBase: string } {
  git(repoDir, ['checkout', '-b', BRANCH])
  seed.write()
  // `-f` for a seed the merge base tracks despite its own `.gitignore`, which
  // is how a path ends up both committed and ignored.
  git(repoDir, ['add', ...(seed.force ? ['-f'] : []), ...seed.paths])
  git(repoDir, ['commit', '-m', 'base content'])
  const mergeBase = git(repoDir, ['rev-parse', 'HEAD'])
  git(repoDir, ['rm', '-r', '-q', ...seed.paths])
  writeFileSync(resolve(repoDir, 'src.ts'), 'export const feature = true\n')
  git(repoDir, ['add', 'src.ts'])
  git(repoDir, ['commit', '-m', 'candidate'])
  return { candidate: git(repoDir, ['rev-parse', 'HEAD']), mergeBase }
}

/** The rewrite every test in this group runs, with only `src.ts` included. */
async function rewriteSrcOnly(repoDir: string, mergeBase: string, candidate: string) {
  return rewriteCandidateCommitWithFiles(
    repoDir,
    mergeBase,
    candidate,
    'Filtered candidate',
    BRANCH,
    ['src.ts'],
  )
}

describe('prepareSquashCandidate', () => {
  it.runIf(process.platform !== 'win32')('async squash keeps opaque POSIX filenames intact', async () => {
    const repoDir = repoManager.createRepo()
    git(repoDir, ['checkout', '-b', BRANCH])
    const names = ['a\tb', 'line\nfeed', 'sp ace ', 'back\\slash', 'ünï']
    for (const name of names) writeFileSync(resolve(repoDir, name), `content for ${name}\n`)
    git(repoDir, ['add', '--', ...names])
    git(repoDir, ['commit', '-m', 'unusual names'])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Keep names', BRANCH)

    expect(result.success).toBe(true)
    const tree = execFileSync('git', ['-C', repoDir, 'ls-tree', '-r', '-z', '--name-only', 'HEAD'], { encoding: 'utf8' })
    for (const name of names) expect(tree).toContain(`${name}\0`)
  })

  it.runIf(process.platform !== 'win32')('prepares a candidate whose only path is three spaces', async () => {
    const repoDir = repoManager.createRepo()
    const name = '   '
    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, name), 'spaces-only\n')
    git(repoDir, ['add', '--', name])
    git(repoDir, ['commit', '-m', 'spaces-only candidate'])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Keep spaces', BRANCH)

    expect(result.success).toBe(true)
    expect(execFileSync('git', ['-C', repoDir, 'ls-tree', '-r', '-z', '--name-only', 'HEAD'], { encoding: 'utf8' }))
      .toContain(`${name}\0`)
  })

  it('squashes multiple commits into one', async () => {
    const repoDir = repoManager.createRepo()

    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, 'a.txt'), 'aaa\n')
    git(repoDir, ['add', 'a.txt'])
    git(repoDir, ['commit', '-m', 'add a'])
    writeFileSync(resolve(repoDir, 'b.txt'), 'bbb\n')
    git(repoDir, ['add', 'b.txt'])
    git(repoDir, ['commit', '-m', 'add b'])
    writeFileSync(resolve(repoDir, 'c.txt'), 'ccc\n')
    git(repoDir, ['add', 'c.txt'])
    git(repoDir, ['commit', '-m', 'add c'])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Add features', BRANCH)

    expect(result.success).toBe(true)
    expect(result.commitCount).toBe(3)
    expect(result.commitHash).toMatch(/^[0-9a-f]{40}$/)
    expect(result.message).toContain(BRANCH)

    const commitMsg = git(repoDir, ['log', '-1', '--pretty=%s'])
    expect(commitMsg).toBe(`${BRANCH}: Add features`)
  })

  it('reports a successful no-change result without creating a commit', async () => {
    const repoDir = repoManager.createRepo()

    git(repoDir, ['checkout', '-b', BRANCH])

    const before = git(repoDir, ['rev-parse', 'HEAD'])
    const result = await prepareSquashCandidate(repoDir, 'main', 'Empty', BRANCH)

    expect(result).toMatchObject({ success: true, noChanges: true })
    expect(result.commitHash).toBeUndefined()
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(before)
    expect(result.message).toContain('No candidate changes')
  })

  it('keeps untracked local-only output when no candidate changes exist', async () => {
    const repoDir = repoManager.createRepo()
    git(repoDir, ['checkout', '-b', BRANCH])
    const output = resolve(repoDir, 'local-output.log')
    writeFileSync(output, 'keep locally\n')

    const result = await prepareSquashCandidate(repoDir, 'main', 'Empty', BRANCH)

    expect(result).toMatchObject({ success: true, noChanges: true })
    expect(readFileSync(output, 'utf8')).toBe('keep locally\n')
  })

  it('refuses no-change completion when unselected tracked work remains dirty', async () => {
    const repoDir = repoManager.createRepo()
    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, 'README.md'), 'local tracked work\n')
    const before = git(repoDir, ['rev-parse', 'HEAD'])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Empty', BRANCH)

    expect(result.success).toBe(false)
    expect(result.message).toContain('tracked changes')
    expect(readFileSync(resolve(repoDir, 'README.md'), 'utf8')).toBe('local tracked work\n')
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(before)
  })

  it('reports no changes when an explicitly selected file still matches the base', async () => {
    const repoDir = repoManager.createRepo()
    git(repoDir, ['checkout', '-b', BRANCH])
    const before = git(repoDir, ['rev-parse', 'HEAD'])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Verification only', BRANCH, ['README.md'])

    expect(result).toMatchObject({ success: true, noChanges: true })
    expect(result.commitHash).toBeUndefined()
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(before)
    expect(git(repoDir, ['status', '--porcelain'])).toBe('')
  })

  it('refuses an empty selected candidate when other tracked work remains dirty', async () => {
    const repoDir = repoManager.createRepo()
    writeFileSync(resolve(repoDir, 'other.ts'), 'base\n')
    git(repoDir, ['add', 'other.ts'])
    git(repoDir, ['commit', '-m', 'add unrelated tracked file'])
    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, 'README.md'), 'local tracked work\n')

    const result = await prepareSquashCandidate(repoDir, 'main', 'Verification only', BRANCH, ['other.ts'])

    expect(result.success).toBe(false)
    expect(result.message).toContain('tracked changes')
    expect(readFileSync(resolve(repoDir, 'README.md'), 'utf8')).toBe('local tracked work\n')
  })

  it('returns failure for an invalid worktree path', async () => {
    const result = await prepareSquashCandidate('/nonexistent/path', 'main', 'title', BRANCH)

    expect(result.success).toBe(false)
  })

  it('squashes a single commit', async () => {
    const repoDir = repoManager.createRepo()

    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, 'only.txt'), 'only\n')
    git(repoDir, ['add', 'only.txt'])
    git(repoDir, ['commit', '-m', 'only commit'])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Single change', BRANCH)

    expect(result.success).toBe(true)
    expect(result.commitCount).toBe(1)
    expect(result.commitHash).toMatch(/^[0-9a-f]{40}$/)

    const commitMsg = git(repoDir, ['log', '-1', '--pretty=%s'])
    expect(commitMsg).toBe(`${BRANCH}: Single change`)
  })

  it('squashes when the final test removed a file that an earlier bead had added', async () => {
    const repoDir = repoManager.createRepo()
    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, 'kept.txt'), 'kept')
    writeFileSync(resolve(repoDir, 'dropped.txt'), 'dropped')
    git(repoDir, ['add', 'kept.txt', 'dropped.txt'])
    git(repoDir, ['commit', '-m', 'bead work'])
    unlinkSync(resolve(repoDir, 'dropped.txt'))

    const result = await prepareSquashCandidate(repoDir, 'main', 'Squash title', BRANCH, ['dropped.txt'])

    expect(result).toMatchObject({ success: true })
    expect(git(repoDir, ['show', '--pretty=', '--name-only', 'HEAD'])).toBe('kept.txt')
    expect(git(repoDir, ['status', '--porcelain'])).toBe('')
  })

  it('squashes when a file took the place of a directory the base branch had', async () => {
    const repoDir = repoManager.createRepo()
    mkdirSync(resolve(repoDir, 'config'))
    writeFileSync(resolve(repoDir, 'config/settings'), 'old')
    git(repoDir, ['add', 'config/settings'])
    git(repoDir, ['commit', '-m', 'base config'])
    git(repoDir, ['checkout', '-b', BRANCH])
    rmSync(resolve(repoDir, 'config'), { recursive: true })
    writeFileSync(resolve(repoDir, 'config'), 'new')
    git(repoDir, ['add', '-A', '--', 'config'])
    git(repoDir, ['commit', '-m', 'bead work'])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Squash title', BRANCH)

    expect(result).toMatchObject({ success: true })
    expect(git(repoDir, ['ls-tree', '-r', '--name-only', 'HEAD', 'config'])).toBe('config')
  })

  it('still fails when an explicitly selected file never existed', async () => {
    const repoDir = repoManager.createRepo()
    git(repoDir, ['checkout', '-b', BRANCH])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Squash title', BRANCH, ['missing.txt'])

    expect(result.success).toBe(false)
  })

  it('keeps a pending capped root config out of final candidate staging', async () => {
    const repoDir = repoManager.createRepo()
    const ticketDir = resolve(repoDir, '.ticket')
    mkdirSync(ticketDir, { recursive: true })
    const applied = applyOpencodeStepsConfig({ ticketDir, worktreePath: repoDir, steps: 25, protocol: 'v1' })
    if (!applied.applied) throw new Error('expected the step cap to apply')
    writeFileSync(resolve(repoDir, 'opencode.json'), '{"edited":true}\n')
    expect(restoreOpencodeStepsConfig(applied.handle)).toBe('conflict')
    expect(existsSync(resolve(ticketDir, 'opencode-steps-restore.json'))).toBe(true)
    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, 'feature.ts'), 'export const feature = true\n')
    git(repoDir, ['add', 'opencode.json', 'feature.ts'])
    git(repoDir, ['commit', '-m', 'candidate with temporary cap'])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Filtered cap', BRANCH)

    expect(result.success).toBe(true)
    const committedFiles = git(repoDir, ['show', '--pretty=', '--name-only', 'HEAD'])
    expect(committedFiles).toContain('feature.ts')
    expect(committedFiles).not.toContain('opencode.json')
    expect(readFileSync(resolve(repoDir, 'opencode.json'), 'utf8')).toBe('{"edited":true}\n')
  })

  it('stages committed bead files plus explicit final-test files without sweeping unrelated worktree changes', async () => {
    const repoDir = repoManager.createRepo()

    writeFileSync(resolve(repoDir, 'generated.asset'), 'generated\n')
    git(repoDir, ['add', 'generated.asset'])
    git(repoDir, ['commit', '-m', 'add generated asset'])

    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, 'tracked.ts'), 'export const tracked = 1\n')
    git(repoDir, ['add', 'tracked.ts'])
    git(repoDir, ['commit', '-m', 'tracked change'])

    writeFileSync(resolve(repoDir, 'README.md'), 'base updated\n')
    writeFileSync(resolve(repoDir, 'final.test.ts'), 'export const final = true\n')
    writeFileSync(resolve(repoDir, 'runtime.db'), 'not for commit\n')
    unlinkSync(resolve(repoDir, 'generated.asset'))

    const result = await prepareSquashCandidate(repoDir, 'main', 'Selective stage', BRANCH, ['final.test.ts'])

    expect(result.success).toBe(true)
    const showFiles = git(repoDir, ['show', '--pretty=', '--name-only', 'HEAD'])
    expect(showFiles).toContain('tracked.ts')
    expect(showFiles).toContain('final.test.ts')
    expect(showFiles).not.toContain('README.md')
    expect(showFiles).not.toContain('generated.asset')
    expect(showFiles).not.toContain('runtime.db')

    const status = git(repoDir, ['status', '--porcelain'])
    expect(status).toContain('M README.md')
    expect(status).toContain(' D generated.asset')
    expect(status).toContain('?? runtime.db')
  })

  it('excludes committed LoopTroop ticket artifacts from the final candidate', async () => {
    const repoDir = repoManager.createRepo()

    git(repoDir, ['checkout', '-b', BRANCH])
    mkdirSync(resolve(repoDir, '.ticket'), { recursive: true })
    writeFileSync(resolve(repoDir, '.ticket/prd.yaml'), 'prd: internal\n')
    writeFileSync(resolve(repoDir, 'feature.ts'), 'export const feature = true\n')
    git(repoDir, ['add', '.ticket/prd.yaml', 'feature.ts'])
    git(repoDir, ['commit', '-m', 'feature with ticket metadata'])

    const result = await prepareSquashCandidate(repoDir, 'main', 'Exclude metadata', BRANCH)

    expect(result.success).toBe(true)
    const showFiles = git(repoDir, ['show', '--pretty=', '--name-only', 'HEAD'])
    expect(showFiles).toContain('feature.ts')
    expect(showFiles).not.toContain('.ticket/prd.yaml')
  })

  it('refuses to rewrite over a dirty worktree instead of resetting it away', async () => {
    const repoDir = repoManager.createRepo()

    const { candidate, mergeBase } = makeCandidate(repoDir)

    // Uncommitted work the rewrite's `reset --hard` would destroy.
    writeFileSync(resolve(repoDir, 'src.ts'), 'export const feature = "edited by hand"\n')

    const result = await rewriteSrcOnly(repoDir, mergeBase, candidate)

    expect(result.success).toBe(false)
    expect(result.message).toContain('the candidate rewrite')
    expect(readFileSync(resolve(repoDir, 'src.ts'), 'utf8')).toContain('edited by hand')
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(candidate)
  })

  it('still rewrites when the only residue is untracked local-only output', async () => {
    const repoDir = repoManager.createRepo()

    const { candidate, mergeBase } = makeCandidate(repoDir)

    // Manual QA and the final-test audit deliberately leave untracked
    // local-only output on disk, and `reset --hard` does not remove it. A
    // whole-tree clean check would refuse delivery over a file this step
    // cannot harm.
    writeFileSync(resolve(repoDir, 'local.tmp'), 'residue\n')

    const result = await rewriteSrcOnly(repoDir, mergeBase, candidate)

    expect(result.success).toBe(true)
    expect(readFileSync(resolve(repoDir, 'local.tmp'), 'utf8')).toBe('residue\n')
  })

  it('refuses when an untracked file sits where the merge base tracks one', async () => {
    const repoDir = repoManager.createRepo()

    // The merge base carries `obsolete.ts`; the candidate deletes it.
    const { candidate, mergeBase } = makeCandidateDeleting(repoDir, {
      write: () => writeFileSync(resolve(repoDir, 'obsolete.ts'), 'from the merge base\n'),
      paths: ['obsolete.ts'],
    })

    // Local-only output that happens to share the deleted file's name.
    // `reset --hard` writes the merge base's content straight over it — no
    // warning, no reflog — which is what the tracked-only relaxation opened.
    writeFileSync(resolve(repoDir, 'obsolete.ts'), 'LOCAL OUTPUT\n')

    const result = await rewriteSrcOnly(repoDir, mergeBase, candidate)

    expect(result.success).toBe(false)
    expect(result.message).toContain('obsolete.ts')
    expect(readFileSync(resolve(repoDir, 'obsolete.ts'), 'utf8')).toBe('LOCAL OUTPUT\n')
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(candidate)
  })

  it('refuses when the local file in the way is ignored rather than untracked', async () => {
    const repoDir = repoManager.createRepo()

    // Ignored build output is exactly what the earlier phases leave behind, and
    // `ls-files --others --exclude-standard` does not list it — so a check
    // written around untracked files missed the case it existed for. Verified:
    // the reset replaced this file's content with the merge base's.
    const { candidate, mergeBase } = makeCandidateDeleting(repoDir, {
      write: () => {
        writeFileSync(resolve(repoDir, '.gitignore'), '*.log\n')
        writeFileSync(resolve(repoDir, 'build.log'), 'from the merge base\n')
      },
      paths: ['.gitignore', 'build.log'],
      force: true,
    })
    writeFileSync(resolve(repoDir, 'build.log'), 'LOCAL BUILD OUTPUT\n')

    const result = await rewriteSrcOnly(repoDir, mergeBase, candidate)

    expect(result.success).toBe(false)
    expect(result.message).toContain('build.log')
    expect(readFileSync(resolve(repoDir, 'build.log'), 'utf8')).toBe('LOCAL BUILD OUTPUT\n')
  })

  it('names the local file, not the tree contents, when a directory takes its place', async () => {
    const repoDir = repoManager.createRepo()

    // The merge base carries `sub/` as a directory.
    const { candidate, mergeBase } = makeCandidateDeleting(repoDir, {
      write: () => {
        mkdirSync(resolve(repoDir, 'sub'))
        writeFileSync(resolve(repoDir, 'sub', 'a.txt'), 'from the merge base\n')
      },
      paths: ['sub/a.txt'],
    })

    // A local-only *file* on a path the merge base carries as a *directory*.
    // The reset replaces the file with the directory, silently — verified — and
    // `ls-tree -r` answers with `sub/a.txt`, which is not the file being lost.
    writeFileSync(resolve(repoDir, 'sub'), 'LOCAL OUTPUT\n')

    const result = await rewriteSrcOnly(repoDir, mergeBase, candidate)

    expect(result.success).toBe(false)
    expect(result.message).toContain('overwritten')
    expect(result.message).toContain('sub')
    expect(result.message).not.toContain('sub/a.txt')
    expect(readFileSync(resolve(repoDir, 'sub'), 'utf8')).toBe('LOCAL OUTPUT\n')
  })

  it('refuses when local output sits on a path the candidate adds', async () => {
    const repoDir = repoManager.createRepo()
    const { candidate, mergeBase } = makeCandidate(repoDir)

    // The reset is only half of what the rewrite writes: it then checks out
    // every file the candidate *added*, and `git checkout <sha> -- <path>`
    // replaces an untracked file silently and exits 0 — verified. A merge-base
    // comparison never names those paths, so the first guard cannot see this.
    // Reachable when HEAD is not the candidate, which a rollback that itself
    // failed leaves behind.
    git(repoDir, ['reset', '--hard', mergeBase])
    writeFileSync(resolve(repoDir, 'src.ts'), 'LOCAL OUTPUT\n')

    const result = await rewriteSrcOnly(repoDir, mergeBase, candidate)

    expect(result.success).toBe(false)
    expect(result.message).toContain('src.ts')
    expect(readFileSync(resolve(repoDir, 'src.ts'), 'utf8')).toBe('LOCAL OUTPUT\n')
  })

  it('rewrites a candidate commit with only AI-audited included files', async () => {
    const repoDir = repoManager.createRepo()

    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, 'src.ts'), 'export const feature = true\n')
    writeFileSync(resolve(repoDir, 'tmp.log'), 'temporary output\n')
    writeFileSync(resolve(repoDir, 'generated.js'), 'generated output\n')
    git(repoDir, ['add', 'src.ts', 'tmp.log', 'generated.js'])
    git(repoDir, ['commit', '-m', 'candidate with byproducts'])

    const candidate = git(repoDir, ['rev-parse', 'HEAD'])
    const mergeBase = git(repoDir, ['merge-base', 'HEAD', 'main'])
    const result = await rewriteCandidateCommitWithFiles(
      repoDir,
      mergeBase,
      candidate,
      'Filtered candidate',
      BRANCH,
      ['src.ts', 'generated.js'],
    )

    expect(result.success).toBe(true)
    expect(result.commitHash).toMatch(/^[0-9a-f]{40}$/)
    expect(result.commitHash).not.toBe(candidate)

    const showFiles = git(repoDir, ['show', '--pretty=', '--name-only', 'HEAD'])
    expect(showFiles).toContain('src.ts')
    expect(showFiles).toContain('generated.js')
    expect(showFiles).not.toContain('tmp.log')
    expect(git(repoDir, ['status', '--porcelain'])).toBe('')
  })

  it.runIf(process.platform !== 'win32')('rewrites a candidate whose only audited path is three spaces', async () => {
    const repoDir = repoManager.createRepo()
    const name = '   '
    git(repoDir, ['checkout', '-b', BRANCH])
    writeFileSync(resolve(repoDir, name), 'spaces-only\n')
    git(repoDir, ['add', '--', name])
    git(repoDir, ['commit', '-m', 'spaces-only candidate'])
    const candidate = git(repoDir, ['rev-parse', 'HEAD'])
    const mergeBase = git(repoDir, ['merge-base', 'HEAD', 'main'])

    const result = await rewriteCandidateCommitWithFiles(
      repoDir,
      mergeBase,
      candidate,
      'Filtered spaces-only candidate',
      BRANCH,
      [name],
    )

    expect(result.success).toBe(true)
    expect(execFileSync('git', ['-C', repoDir, 'ls-tree', '-r', '-z', '--name-only', 'HEAD'], { encoding: 'utf8' }))
      .toContain(`${name}\0`)
  })
})
