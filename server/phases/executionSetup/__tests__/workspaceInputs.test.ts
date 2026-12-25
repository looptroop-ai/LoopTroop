import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExecutionSetupWorkspaceInputPayload } from '../../../structuredOutput/types'
import {
  materializeExecutionSetupWorkspaceInputs,
  validateExecutionSetupWorkspaceInputs,
} from '../workspaceInputs'
import { withCommandLoggingAsync } from '../../../log/commandLogger'
import { makeTempDir, pinGitLineEndings, removeTempDir } from '../../../test/tempDir'

vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
}))

interface WorkspaceFixture {
  projectRoot: string
  worktreePath: string
}

const fixtureRoots: string[] = []

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

function createWorkspaceFixture(): WorkspaceFixture {
  const fixtureRoot = makeTempDir('execution-setup-workspace-inputs-')
  fixtureRoots.push(fixtureRoot)
  const projectRoot = join(fixtureRoot, 'original')
  const worktreePath = join(fixtureRoot, 'ticket-worktree')
  mkdirSync(projectRoot, { recursive: true })
  runGit(projectRoot, ['init', '--initial-branch=main'])
  pinGitLineEndings(projectRoot)
  runGit(projectRoot, ['config', 'user.email', 'test@example.com'])
  runGit(projectRoot, ['config', 'user.name', 'Test'])
  writeFileSync(join(projectRoot, '.gitignore'), 'ignored-inputs/\nignored-file.json\n')
  mkdirSync(join(projectRoot, 'mixed-inputs'), { recursive: true })
  writeFileSync(join(projectRoot, 'mixed-inputs', 'tracked.txt'), 'tracked baseline\n')
  writeFileSync(join(projectRoot, 'README.md'), 'fixture\n')
  runGit(projectRoot, ['add', '.gitignore', 'README.md', 'mixed-inputs/tracked.txt'])
  runGit(projectRoot, ['commit', '-m', 'initial'])
  runGit(projectRoot, ['worktree', 'add', '-b', 'ticket-test', worktreePath, 'HEAD'])
  return { projectRoot, worktreePath }
}

function input(
  path: string,
  kind: ExecutionSetupWorkspaceInputPayload['kind'],
  sourceStatus: ExecutionSetupWorkspaceInputPayload['sourceStatus'],
): ExecutionSetupWorkspaceInputPayload {
  return {
    path,
    kind,
    sourceStatus,
    category: kind === 'file' ? 'local_config' : 'fixture',
    reason: 'Required by the workspace setup.',
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of fixtureRoots.splice(0)) removeTempDir(root)
})

describe('execution setup workspace inputs', () => {
  it('detects an empty destination directory replaced during creation', () => {
    const fixture = createWorkspaceFixture()
    mkdirSync(join(fixture.projectRoot, 'ignored-inputs'))
    const outside = join(fixture.projectRoot, '..', 'outside-empty')
    mkdirSync(outside)
    const destination = join(fixture.worktreePath, 'ignored-inputs')
    const originalMkdir = fs.mkdirSync
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((path, options) => {
      if (path === destination) symlinkSync(outside, destination, 'junction')
      return originalMkdir(path, options)
    }) as typeof fs.mkdirSync)
    expect(() => materializeExecutionSetupWorkspaceInputs({
      ...fixture, workspaceInputs: [input('ignored-inputs', 'directory', 'ignored')],
    })).toThrow('escapes the project')
    expect(fs.readdirSync(outside)).toEqual([])
  })
  it('validates ignored files and untracked directories from the original checkout', () => {
    const fixture = createWorkspaceFixture()
    writeFileSync(join(fixture.projectRoot, 'ignored-file.json'), '{}\n')
    mkdirSync(join(fixture.projectRoot, 'untracked-inputs', 'nested'), { recursive: true })
    writeFileSync(join(fixture.projectRoot, 'untracked-inputs', 'nested', 'fixture.txt'), 'fixture\n')

    expect(validateExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [
        input('./ignored-file.json', 'file', 'ignored'),
        input('untracked-inputs', 'directory', 'untracked'),
      ],
    })).toEqual([
      { ...input('ignored-file.json', 'file', 'ignored'), fileCount: 1, totalBytes: 3 },
      { ...input('untracked-inputs', 'directory', 'untracked'), fileCount: 1, totalBytes: 8 },
    ])
  })

  it.each([
    ['parent traversal', '../outside.txt', 'file', 'untracked', 'must stay inside the project'],
    ['normalized internal traversal', 'inputs/../.git/config', 'file', 'untracked', 'must stay inside the project'],
    ['Git internals', '.git/config', 'file', 'untracked', 'cannot target Git or LoopTroop internals'],
    ['ticket internals', '.ticket/runtime/state.json', 'file', 'untracked', 'cannot target Git or LoopTroop internals'],
    ['LoopTroop internals', '.looptroop/project.json', 'file', 'untracked', 'cannot target Git or LoopTroop internals'],
    ['missing source', 'missing.txt', 'file', 'untracked', 'does not exist in the original checkout'],
    ['tracked source', 'README.md', 'file', 'untracked', 'is not untracked in the original checkout'],
  ] as const)('rejects %s workspace inputs', (_label, path, kind, sourceStatus, message) => {
    const fixture = createWorkspaceFixture()

    expect(() => validateExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [input(path, kind, sourceStatus)],
    })).toThrow(message)
  })

  it.each(['././.looptroop/db.sqlite', './/.looptroop/db.sqlite', '.LoopTroop/db.sqlite', '.GIT/config'])(
    'refuses the internal path %s however it is spelled',
    (path) => {
      const fixture = createWorkspaceFixture()
      writeFileSync(join(fixture.projectRoot, '.git/info/exclude'), '.looptroop/\n')
      runGit(fixture.projectRoot, ['config', 'core.ignorecase', 'true'])
      for (const directory of ['.looptroop', '.LoopTroop']) {
        mkdirSync(join(fixture.projectRoot, directory), { recursive: true })
        writeFileSync(join(fixture.projectRoot, directory, 'db.sqlite'), 'secret')
      }

      expect(() => validateExecutionSetupWorkspaceInputs({
        ...fixture,
        workspaceInputs: [input(path, 'file', 'ignored')],
      })).toThrow('cannot target Git or LoopTroop internals')
    },
  )

  it('normalizes ordinary relative spellings', () => {
    const fixture = createWorkspaceFixture()
    mkdirSync(join(fixture.projectRoot, 'ignored-inputs'))
    writeFileSync(join(fixture.projectRoot, 'ignored-inputs/a.txt'), 'a')

    expect(validateExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [input('./ignored-inputs//a.txt', 'file', 'ignored')],
    })[0]?.path).toBe('ignored-inputs/a.txt')
  })

  it('rejects incorrect source classification, kind mismatches, duplicate paths, and empty reasons', () => {
    const fixture = createWorkspaceFixture()
    writeFileSync(join(fixture.projectRoot, 'ignored-file.json'), '{}\n')
    mkdirSync(join(fixture.projectRoot, 'untracked-directory'), { recursive: true })
    writeFileSync(join(fixture.projectRoot, 'untracked-directory', 'fixture.txt'), 'fixture\n')

    expect(() => validateExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [input('ignored-file.json', 'file', 'untracked')],
    })).toThrow('is not untracked in the original checkout')
    expect(() => validateExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [input('ignored-file.json', 'directory', 'ignored')],
    })).toThrow('is not a directory')
    expect(() => validateExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [
        input('ignored-file.json', 'file', 'ignored'),
        input('./ignored-file.json', 'file', 'ignored'),
      ],
    })).toThrow('is duplicated')
    expect(() => validateExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [{ ...input('ignored-file.json', 'file', 'ignored'), reason: '  ' }],
    })).toThrow('requires a reason')
  })

  it('rejects paths that escape the original checkout through a symlinked ancestor', () => {
    const fixture = createWorkspaceFixture()
    const outside = join(fixture.projectRoot, '..', 'outside-inputs')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'manifest.json'), '{}\n')
    symlinkSync(outside, join(fixture.projectRoot, 'linked-inputs'), 'junction')

    expect(() => validateExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [input('linked-inputs/manifest.json', 'file', 'untracked')],
    })).toThrow('escapes the project')
  })

  it('recursively materializes eligible inputs without overwriting tracked worktree files', () => {
    const fixture = createWorkspaceFixture()
    writeFileSync(join(fixture.projectRoot, 'mixed-inputs', 'tracked.txt'), 'original dirty tracked content\n')
    mkdirSync(join(fixture.projectRoot, 'mixed-inputs', 'nested'), { recursive: true })
    writeFileSync(join(fixture.projectRoot, 'mixed-inputs', 'local.txt'), 'local input\n')
    writeFileSync(join(fixture.projectRoot, 'mixed-inputs', 'nested', 'fixture.txt'), 'nested input\n')

    const result = materializeExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [input('mixed-inputs', 'directory', 'untracked')],
    })

    expect(result.copiedPaths).toEqual(['mixed-inputs'])
    expect(readFileSync(join(fixture.worktreePath, 'mixed-inputs', 'tracked.txt'), 'utf8')).toBe('tracked baseline\n')
    expect(readFileSync(join(fixture.worktreePath, 'mixed-inputs', 'local.txt'), 'utf8')).toBe('local input\n')
    expect(readFileSync(join(fixture.worktreePath, 'mixed-inputs', 'nested', 'fixture.txt'), 'utf8')).toBe('nested input\n')
  })

  it('rejects an escaping destination ancestor before creating missing descendants', () => {
    const fixture = createWorkspaceFixture()
    mkdirSync(join(fixture.projectRoot, 'untracked-inputs/nested'), { recursive: true })
    writeFileSync(join(fixture.projectRoot, 'untracked-inputs/nested/input.txt'), 'local input\n')
    const outside = join(fixture.projectRoot, '..', 'outside-copy')
    mkdirSync(outside)
    symlinkSync(outside, join(fixture.worktreePath, 'untracked-inputs'), 'junction')

    expect(() => materializeExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [input('untracked-inputs/nested', 'directory', 'untracked')],
    })).toThrow('escapes the project through a symbolic link')
  })

  it('rematerializes approved inputs after a retry reset removes them', () => {
    const fixture = createWorkspaceFixture()
    mkdirSync(join(fixture.projectRoot, 'ignored-inputs', 'nested'), { recursive: true })
    writeFileSync(join(fixture.projectRoot, 'ignored-inputs', 'nested', 'state.txt'), 'prepared input\n')
    const workspaceInputs = [input('ignored-inputs', 'directory', 'ignored')]

    materializeExecutionSetupWorkspaceInputs({ ...fixture, workspaceInputs })
    removeTempDir(join(fixture.worktreePath, 'ignored-inputs'))
    materializeExecutionSetupWorkspaceInputs({ ...fixture, workspaceInputs })

    expect(readFileSync(join(fixture.worktreePath, 'ignored-inputs', 'nested', 'state.txt'), 'utf8')).toBe('prepared input\n')
  })

  it.each(['ignored', 'untracked'] as const)('copies only the %s files of a mixed folder, with few git commands', async (sourceStatus) => {
    const fixture = createWorkspaceFixture()
    const root = join(fixture.projectRoot, 'mixed-inputs')
    writeFileSync(join(fixture.projectRoot, '.git/info/exclude'), '*.log\nbuild/\n!keep.log\n')
    mkdirSync(join(root, 'build', 'deep'), { recursive: true })
    const files = {
      ignored: ['[a] caf\u00e9.log', 'build/deep/out.js'],
      untracked: ['plain [1].txt', 'keep.log', 'e\u0301.txt'],
    }
    for (const file of [...files.ignored, ...files.untracked, 'only-in-ticket']) writeFileSync(join(root, file), 'x')
    for (let index = 0; index < 30; index += 1) {
      writeFileSync(join(root, `many-${index}.${sourceStatus === 'ignored' ? 'log' : 'txt'}`), 'x')
    }
    mkdirSync(join(fixture.worktreePath, 'mixed-inputs', 'only-in-ticket'), { recursive: true })
    writeFileSync(join(fixture.worktreePath, 'mixed-inputs', 'only-in-ticket', 'file'), 'ticket')
    runGit(fixture.worktreePath, ['add', '.'])

    const commands: string[] = []
    const result = await withCommandLoggingAsync('T-1', 'T-1', 'PREPARING_EXECUTION_ENV', async () => (
      materializeExecutionSetupWorkspaceInputs({
        ...fixture, workspaceInputs: [input('mixed-inputs', 'directory', sourceStatus)],
      })
    ), (_phase, _type, content) => { commands.push(content) })

    expect(result.previews[0]!.fileCount).toBe(30 + files[sourceStatus].length)
    for (const [status, names] of Object.entries(files)) {
      for (const name of names) {
        expect(fs.existsSync(join(fixture.worktreePath, 'mixed-inputs', name)), name).toBe(status === sourceStatus)
      }
    }
    expect(readFileSync(join(fixture.worktreePath, 'mixed-inputs/only-in-ticket/file'), 'utf8')).toBe('ticket')
    expect(commands.length).toBeGreaterThan(0)
    expect(commands.length).toBeLessThan(40)
  })

  it('requires an explicit override before copying a large workspace input', () => {
    const fixture = createWorkspaceFixture()
    const path = join(fixture.projectRoot, 'ignored-file.json')
    writeFileSync(path, '')
    truncateSync(path, 101 * 1024 * 1024)

    expect(() => materializeExecutionSetupWorkspaceInputs({
      ...fixture,
      workspaceInputs: [input('ignored-file.json', 'file', 'ignored')],
    })).toThrow('exceeds the default copy limit')
  })
})
