import { spawnSync } from 'node:child_process'
import { writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runGitSync, type RunCommandResult } from '../../../git/runCommand'
import { withCommandLogging } from '../../../log/commandLogger'
import { makeTempDir, pinGitLineEndings, removeTempDir } from '../../../test/tempDir'
import {
  buildFinalTestFileEffectsAudit,
  captureFinalTestDirtyFiles,
  restoreTrackedFinalTestLocalFilesAsync,
  type FinalTestDirtyFile,
} from '../fileEffectsAudit'

vi.mock('../../../git/runCommand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../git/runCommand')>()
  return { ...actual, runGitSync: vi.fn(actual.runGitSync) }
})

function dirtyFile(path: string, overrides: Partial<FinalTestDirtyFile> = {}): FinalTestDirtyFile {
  return {
    path,
    indexStatus: '?',
    worktreeStatus: '?',
    rawStatus: '??',
    untracked: true,
    contentSignature: 'hash',
    ...overrides,
  }
}

describe('buildFinalTestFileEffectsAudit', () => {
  it('captures an explicitly declared ignored file without exposing other ignored files', () => {
    const repo = makeTempDir('final-test-explicit-ignore-')
    try {
      spawnSync('git', ['init', '-q', repo])
      pinGitLineEndings(repo)
      writeFileSync(join(repo, '.gitignore'), 'coverage/\n')
      mkdirSync(join(repo, 'coverage'), { recursive: true })
      writeFileSync(join(repo, 'coverage', 'candidate.json'), '{"keep":true}\n')
      writeFileSync(join(repo, 'coverage', 'local.json'), '{"keep":false}\n')

      expect(captureFinalTestDirtyFiles(repo).map((file) => file.path)).toEqual(['.gitignore'])
      expect(
        captureFinalTestDirtyFiles(repo, ['coverage/candidate.json']).map((file) => file.path),
      ).toEqual(['.gitignore', 'coverage/candidate.json'])
    } finally {
      removeTempDir(repo)
    }
  })

  it('audits both halves of a rename, not just where the file landed', () => {
    const repo = makeTempDir('final-test-rename-')
    try {
      spawnSync('git', ['init', '-q', repo])
      pinGitLineEndings(repo)
      spawnSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
      spawnSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
      writeFileSync(join(repo, 'original.ts'), 'export const value = 1\n')
      spawnSync('git', ['-C', repo, 'add', '.'])
      spawnSync('git', ['-C', repo, 'commit', '-m', 'initial'])
      spawnSync('git', ['-C', repo, 'mv', 'original.ts', 'moved.ts'])

      // git -z reports a rename as one record carrying two paths. Reading only
      // the first left the file's disappearance out of the audit entirely.
      const audited = captureFinalTestDirtyFiles(repo)
      expect(audited.map((file) => file.path).sort()).toEqual(['moved.ts', 'original.ts'])
      expect(audited.find((file) => file.path === 'original.ts')?.indexStatus).toBe('D')
    } finally {
      removeTempDir(repo)
    }
  })

  it('does not report the source of a copy as deleted', () => {
    const repo = makeTempDir('final-test-copy-')
    try {
      spawnSync('git', ['init', '-q', repo])
      pinGitLineEndings(repo)
      spawnSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
      spawnSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
      spawnSync('git', ['-C', repo, 'config', 'status.renames', 'copies'])
      writeFileSync(join(repo, 'source.ts'), 'export const value = 1\n')
      spawnSync('git', ['-C', repo, 'add', '.'])
      spawnSync('git', ['-C', repo, 'commit', '-m', 'initial'])
      writeFileSync(join(repo, 'copy.ts'), 'export const value = 1\n')
      spawnSync('git', ['-C', repo, 'add', '.'])

      const audited = captureFinalTestDirtyFiles(repo)
      expect(audited.map((file) => file.path)).toContain('copy.ts')
      // The source is untouched; recording it as deleted would stage a removal
      // nobody asked for.
      expect(audited.some((file) => file.path === 'source.ts' && file.indexStatus === 'D')).toBe(false)
    } finally {
      removeTempDir(repo)
    }
  })

  it('restores tracked local-only mutations without removing untracked local outputs', async () => {
    const repo = makeTempDir('final-test-tracked-local-')
    try {
      spawnSync('git', ['init', '-q', repo])
      pinGitLineEndings(repo)
      spawnSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
      spawnSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
      writeFileSync(join(repo, 'tracked.txt'), 'committed\n')
      spawnSync('git', ['-C', repo, 'add', 'tracked.txt'])
      spawnSync('git', ['-C', repo, 'commit', '-qm', 'fixture'])
      const baseline = captureFinalTestDirtyFiles(repo)
      writeFileSync(join(repo, 'tracked.txt'), 'temporary mutation\n')
      writeFileSync(join(repo, 'local.tmp'), 'keep locally\n')
      const after = captureFinalTestDirtyFiles(repo)
      const audit = buildFinalTestFileEffectsAudit({
        baselineDirtyFiles: baseline,
        dirtyFilesAfterTesting: after,
        declaredEffects: [
          { path: 'tracked.txt', intent: 'temporary' },
          { path: 'local.tmp', intent: 'temporary' },
        ],
      })

      expect(await restoreTrackedFinalTestLocalFilesAsync(repo, audit)).toEqual(['tracked.txt'])
      expect(captureFinalTestDirtyFiles(repo).map((file) => file.path)).toEqual(['local.tmp'])
    } finally {
      removeTempDir(repo)
    }
  })

  it('repeats the restore after a staged temporary file was already removed', async () => {
    const repo = makeTempDir('final-test-staged-local-')
    try {
      spawnSync('git', ['init', '-q', repo])
      pinGitLineEndings(repo)
      spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'fixture'])
      writeFileSync(join(repo, 'staged.tmp'), 'scratch\n')
      spawnSync('git', ['-C', repo, 'add', 'staged.tmp'])
      const audit = buildFinalTestFileEffectsAudit({
        baselineDirtyFiles: [],
        dirtyFilesAfterTesting: captureFinalTestDirtyFiles(repo),
        declaredEffects: [{ path: 'staged.tmp', intent: 'temporary' }],
      })

      expect(await restoreTrackedFinalTestLocalFilesAsync(repo, audit)).toEqual(['staged.tmp'])
      expect(captureFinalTestDirtyFiles(repo)).toEqual([])
      expect(await restoreTrackedFinalTestLocalFilesAsync(repo, audit)).toEqual([])
    } finally {
      removeTempDir(repo)
    }
  })

  it('uses explicit candidate intent even for generated-looking files', () => {
    const audit = buildFinalTestFileEffectsAudit({
      baselineDirtyFiles: [],
      dirtyFilesAfterTesting: [dirtyFile('coverage/final-report.json')],
      declaredEffects: [{
        path: 'coverage/final-report.json',
        intent: 'candidate',
        reason: 'Requested versioned fixture',
      }],
      capturedAt: '2026-05-26T00:00:00.000Z',
    })

    expect(audit.status).toBe('passed')
    expect(audit.candidateFiles).toEqual(['coverage/final-report.json'])
    expect(audit.localOnlyFiles).toEqual([])
    expect(audit.resolvedEffects).toEqual([{
      path: 'coverage/final-report.json',
      disposition: 'candidate',
      reason: 'declared_candidate',
      detail: 'Requested versioned fixture',
    }])
  })

  it.each([
    ['temporary', 'declared_temporary'],
    ['unexpected', 'declared_unexpected'],
  ] as const)('keeps an explicitly declared %s file local even when tracked', (intent, reason) => {
    const audit = buildFinalTestFileEffectsAudit({
      baselineDirtyFiles: [],
      dirtyFilesAfterTesting: [dirtyFile('tracked-output.txt', {
        indexStatus: 'M',
        worktreeStatus: ' ',
        rawStatus: 'M ',
        untracked: false,
      })],
      declaredEffects: [{ path: 'tracked-output.txt', intent }],
      capturedAt: '2026-05-26T00:00:00.000Z',
    })

    expect(audit.candidateFiles).toEqual([])
    expect(audit.localOnlyFiles).toEqual(['tracked-output.txt'])
    expect(audit.resolvedEffects[0]).toMatchObject({
      disposition: 'local_only',
      reason,
    })
  })

  it('keeps undeclared tracked or staged files in the candidate', () => {
    const audit = buildFinalTestFileEffectsAudit({
      baselineDirtyFiles: [],
      dirtyFilesAfterTesting: [
        dirtyFile('src/tracked.ts', {
          indexStatus: ' ',
          worktreeStatus: 'M',
          rawStatus: ' M',
          untracked: false,
        }),
        dirtyFile('src/staged-new.ts', {
          indexStatus: 'A',
          worktreeStatus: ' ',
          rawStatus: 'A ',
          untracked: false,
        }),
      ],
      declaredEffects: [],
    })

    expect(audit.candidateFiles).toEqual(['src/tracked.ts', 'src/staged-new.ts'])
    expect(audit.resolvedEffects.map(({ path, reason }) => ({ path, reason }))).toEqual([
      { path: 'src/tracked.ts', reason: 'tracked' },
      { path: 'src/staged-new.ts', reason: 'tracked' },
    ])
  })

  it('keeps untracked generated and setup outputs local without warnings', () => {
    const audit = buildFinalTestFileEffectsAudit({
      baselineDirtyFiles: [],
      dirtyFilesAfterTesting: [
        dirtyFile('node_modules/.vite/vitest/results.json'),
        dirtyFile('.ticket-tools/downloads/compiler'),
      ],
      declaredEffects: [],
      setupExcludedRoots: ['.ticket-tools'],
    })

    expect(audit.status).toBe('passed')
    expect(audit.candidateFiles).toEqual([])
    expect(audit.localOnlyFiles).toEqual([
      'node_modules/.vite/vitest/results.json',
      '.ticket-tools/downloads/compiler',
    ])
    expect(audit.classificationRequiredFiles).toEqual([])
    expect(audit.classificationRetry).toEqual({
      status: 'not_needed',
      requestedFiles: [],
    })
    expect(audit.warnings).toEqual([])
    expect(audit.resolvedEffects.map(({ reason }) => reason)).toEqual([
      'generated_noise',
      'setup_temporary',
    ])
  })

  it('keeps an unknown untracked file local and exposes it for one classification retry', () => {
    const audit = buildFinalTestFileEffectsAudit({
      baselineDirtyFiles: [],
      dirtyFilesAfterTesting: [dirtyFile('diagnostics/final-output.txt')],
      declaredEffects: [],
      capturedAt: '2026-05-26T00:00:00.000Z',
    })

    expect(audit.status).toBe('passed')
    expect(audit.candidateFiles).toEqual([])
    expect(audit.localOnlyFiles).toEqual(['diagnostics/final-output.txt'])
    expect(audit.classificationRequiredFiles).toEqual(['diagnostics/final-output.txt'])
    expect(audit.classificationRetry).toEqual({
      status: 'fallback',
      requestedFiles: ['diagnostics/final-output.txt'],
    })
    expect(audit.warnings).toEqual([
      'Undeclared untracked file was kept locally and excluded from delivery: diagnostics/final-output.txt',
    ])
    expect(audit.message).toBe('Final-test file effects were resolved with 1 warning(s).')
  })

  it('ignores files that were already dirty and unchanged before final testing', () => {
    const baseline = dirtyFile('README.md', {
      indexStatus: ' ',
      worktreeStatus: 'M',
      rawStatus: ' M',
      untracked: false,
      contentSignature: 'before',
    })

    const audit = buildFinalTestFileEffectsAudit({
      baselineDirtyFiles: [baseline],
      dirtyFilesAfterTesting: [baseline],
      declaredEffects: [],
      capturedAt: '2026-05-26T00:00:00.000Z',
    })

    expect(audit.status).toBe('passed')
    expect(audit.producedByFinalTesting).toEqual([])
    expect(audit.resolvedEffects).toEqual([])
  })
})

describe('captureFinalTestDirtyFiles content signatures', () => {
  function initRepo(prefix: string): string {
    const repo = makeTempDir(prefix)
    spawnSync('git', ['init', '-q', repo])
    pinGitLineEndings(repo)
    spawnSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    spawnSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
    return repo
  }

  /** The per-file contract: what one `git hash-object --no-filters -- <path>` reports. */
  function perFileSignature(worktreePath: string, path: string): string | null {
    const result = spawnSync('git', ['hash-object', '--no-filters', '--', path], { cwd: worktreePath, encoding: 'utf8' })
    return result.status === 0 ? result.stdout.trim() || null : null
  }

  function hashObjectCalls(): string[][] {
    return vi.mocked(runGitSync).mock.calls.map(([, args]) => args).filter((args) => args[0] === 'hash-object')
  }

  function captureInCommandLogScope(worktreePath: string): { files: FinalTestDirtyFile[]; logged: string[] } {
    const logged: string[] = []
    const files = withCommandLogging(
      '1:T-1',
      'T-1',
      'RUNNING_FINAL_TEST',
      () => captureFinalTestDirtyFiles(worktreePath),
      (_phase, _type, content) => { logged.push(content) },
    )
    return { files, logged }
  }

  it('hashes regular files in one process and gets the per-file signatures', () => {
    const repo = initRepo('final-test-signatures-')
    try {
      writeFileSync(join(repo, '.gitattributes'), '*.txt text eol=crlf\n')
      writeFileSync(join(repo, 'tracked.txt'), 'committed\n')
      writeFileSync(join(repo, 'deleted.txt'), 'removed later\n')
      spawnSync('git', ['-C', repo, 'add', '.'])
      spawnSync('git', ['-C', repo, 'commit', '-qm', 'fixture'])
      writeFileSync(join(repo, 'tracked.txt'), 'changed\r\nwith CRLF\r\n')
      rmSync(join(repo, 'deleted.txt'))
      mkdirSync(join(repo, 'dir'))
      writeFileSync(join(repo, 'dir', 'nested file.txt'), 'nested\n')
      const perFilePaths = ['deleted.txt']
      if (process.platform !== 'win32') {
        symlinkSync('tracked.txt', join(repo, 'link'))
        symlinkSync('missing-target', join(repo, 'dangling'))
        writeFileSync(join(repo, '"quoted.txt'), 'quoted\n')
        writeFileSync(join(repo, 'line\nbreak.txt'), 'newline\n')
        perFilePaths.push('dangling', 'line\nbreak.txt')
      }

      vi.mocked(runGitSync).mockClear()
      const batched = captureFinalTestDirtyFiles(repo)
      const batchedCalls = hashObjectCalls()
      vi.mocked(runGitSync).mockClear()
      const { files: perFile, logged } = captureInCommandLogScope(repo)

      expect(batched).toEqual(perFile)
      for (const file of batched) expect(file.contentSignature).toBe(perFileSignature(repo, file.path))
      expect(batched.find((file) => file.path === 'deleted.txt')?.contentSignature).toBeNull()
      expect(batched.find((file) => file.path === 'tracked.txt')?.contentSignature).toMatch(/^[0-9a-f]{40,64}$/)
      expect(batchedCalls[0]).toEqual(['hash-object', '--no-filters', '--stdin-paths'])
      expect(batchedCalls.slice(1).map((args) => args.at(-1)).sort()).toEqual(perFilePaths.sort())
      // Inside a command-log scope every file keeps its own call and its own [CMD] line.
      expect(hashObjectCalls()).toEqual(perFile.map((file) => ['hash-object', '--no-filters', '--', file.path]))
      expect(logged.filter((line) => line.includes('hash-object'))).toHaveLength(perFile.length)
    } finally {
      removeTempDir(repo)
    }
  })

  it('opens the file a per-file call opens when the worktree path is a subdirectory', () => {
    const repo = initRepo('final-test-signature-subdir-')
    try {
      mkdirSync(join(repo, 'sub', 'sub'), { recursive: true })
      writeFileSync(join(repo, 'sub', 'x.txt'), 'outer\n')
      writeFileSync(join(repo, 'sub', 'sub', 'x.txt'), 'inner\n')
      const worktreePath = join(repo, 'sub')

      vi.mocked(runGitSync).mockClear()
      const batched = captureFinalTestDirtyFiles(worktreePath)

      expect(hashObjectCalls()).toContainEqual(['hash-object', '--no-filters', '--stdin-paths'])
      // Status names `sub/x.txt` from the top level, but a file argument resolves from the cwd.
      expect(batched.find((file) => file.path === 'sub/x.txt')?.contentSignature)
        .toBe(perFileSignature(worktreePath, 'sub/x.txt'))
      expect(batched).toEqual(captureInCommandLogScope(worktreePath).files)
    } finally {
      removeTempDir(repo)
    }
  })

  it.each([
    ['fails', (result: RunCommandResult) => ({ ...result, ok: false, status: 128, stdout: '', errorDetail: 'fatal' })],
    ['is a line short', (result: RunCommandResult) => ({ ...result, stdout: result.stdout.split('\n').slice(1).join('\n') })],
    ['is not one object id per line', (result: RunCommandResult) => ({ ...result, stdout: result.stdout.replaceAll('\n', '\r\n') })],
  ])('hashes every file on its own when the batch %s', async (_outcome, tamper) => {
    const actual = await vi.importActual<typeof import('../../../git/runCommand')>('../../../git/runCommand')
    const repo = initRepo('final-test-signature-fallback-')
    vi.mocked(runGitSync).mockImplementation((path, args, options) => {
      const result = actual.runGitSync(path, args, options)
      return args.includes('--stdin-paths') ? tamper(result) : result
    })
    try {
      const names = ['a.txt', 'b.txt', 'c.txt']
      for (const name of names) writeFileSync(join(repo, name), `${name}\n`)

      vi.mocked(runGitSync).mockClear()
      const files = captureFinalTestDirtyFiles(repo)

      expect(files.map((file) => file.contentSignature)).toEqual(names.map((name) => perFileSignature(repo, name)))
      expect(hashObjectCalls()).toEqual([
        ['hash-object', '--no-filters', '--stdin-paths'],
        ...names.map((name) => ['hash-object', '--no-filters', '--', name]),
      ])
    } finally {
      vi.mocked(runGitSync).mockImplementation(actual.runGitSync)
      removeTempDir(repo)
    }
  })
})
