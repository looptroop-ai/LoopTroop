import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  getHookValidationRestoreMarkerPath,
  runExplicitGitHookValidation,
  runGitHookValidationCommand,
  runGitHookValidationCommands,
} from '../hookValidation'
import { createShellCommandSpec } from '@shared/commandSpec'
import { DEFAULT_GIT_HOOK_POLICY } from '@shared/gitHookPolicy'
import { CancelledError } from '../../../council/types'
import { detectHostContext } from '../../../lib/hostContext'
import { COMMAND_OUTPUT_EXCERPT_LENGTH } from '../../../lib/constants'

/** A command spec for whichever shell this machine actually runs. */
function shellSpec(script: string) {
  return createShellCommandSpec(script, detectHostContext().preferredShell)
}
import { disableGitAutoMaintenance, makeTempDir, pinGitLineEndings, removeTempDir } from '../../../test/tempDir'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTempDir(root)
})

let templateRepo: string | undefined
afterAll(() => {
  if (templateRepo) removeTempDir(templateRepo)
})

/**
 * Validation only runs where its side effects can be undone, so every fixture
 * is a real repository — which is what production always hands it.
 *
 * Each is a copy of one built per file: a build is seven git processes, a copy
 * is one. The repository records no absolute path (no remote, no worktree), so
 * the copy differs only in its files' stat data, which the refresh brings into
 * the index as a fresh build would have it.
 */
function makeRepo(root = makeTempDir('looptroop-hook-validation-')): string {
  roots.push(root)
  templateRepo ??= buildRepo(makeTempDir('looptroop-hook-validation-template-'))
  cpSync(templateRepo, root, { recursive: true })
  execFileSync('git', ['-C', root, 'update-index', '--refresh'], { stdio: 'ignore' })
  return root
}

function buildRepo(root: string): string {
  execFileSync('git', ['init', root], { stdio: 'ignore' })
  disableGitAutoMaintenance(root)
  pinGitLineEndings(root)
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Test'])
  writeFileSync(join(root, 'tracked.txt'), 'before\n')
  execFileSync('git', ['-C', root, 'add', 'tracked.txt'])
  execFileSync('git', ['-C', root, 'commit', '-m', 'initial'], { stdio: 'ignore' })
  return root
}

function profile(policy: string, command = ''): string {
  return JSON.stringify({
    git_hooks: {
      policy,
      validation_commands: command ? [{ id: 'pre-commit', hook: 'pre-commit', command, purpose: 'test' }] : [],
    },
  })
}

function writeInterruptedValidationMarker(root: string, overrides: Record<string, unknown> = {}) {
  const gitLine = (args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).replace(/\r?\n$/, '')
  const tree = gitLine(['write-tree'])
  const worktreePath = gitLine(['rev-parse', '--show-toplevel'])
  const gitDirectory = gitLine(['rev-parse', '--absolute-git-dir'])
  const markerPath = getHookValidationRestoreMarkerPath(root)
  mkdirSync(dirname(markerPath), { recursive: true })
  writeFileSync(markerPath, `${JSON.stringify({
    schemaVersion: 2,
    owner: 'looptroop/git-hook-validation',
    worktreePath,
    gitDirectory,
    tree,
    indexTree: tree,
    indexBase64: readFileSync(join(gitDirectory, 'index')).toString('base64'),
    untrackedPaths: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  }, null, 2)}\n`)
  return markerPath
}

describe('runExplicitGitHookValidation', () => {
  it('runs approved commands and persists a passing receipt', async () => {
    const root = makeRepo()
    const result = await runExplicitGitHookValidation({
      profileContent: profile('validate_advisory', 'node -e "process.exit(0)"'),
      worktreePath: root,
    })
    expect(result.errors).toEqual([])
    expect(result.receipts).toEqual([expect.objectContaining({ id: 'pre-commit', status: 'passed', exitCode: 0 })])
  })

  it('reports advisory validation failure without blocking', async () => {
    const root = makeRepo()
    const result = await runExplicitGitHookValidation({
      // Single quotes for the inner JS string: PowerShell has no backslash
      // escape, so \" would end the argument and node would get a broken script.
      profileContent: profile('validate_advisory', 'node -e "process.stderr.write(\'missing prerequisite\'); process.exit(4)"'),
      worktreePath: root,
    })
    expect(result.receipts[0]).toMatchObject({ status: 'failed', exitCode: 4, outputExcerpt: expect.stringContaining('missing prerequisite') })
    expect(result.errors).toEqual([])
    expect(result.warnings[0]).toContain('missing prerequisite')
  })

  /**
   * The receipt is stored and rendered, so a hook that prints a whole build log
   * must not carry it. The bound is `COMMAND_OUTPUT_EXCERPT_LENGTH`, which the
   * execution-setup receipts share and which is deliberately not the
   * model-output preview length: one bounds what a command printed, the other
   * what a model wrote.
   */
  it('truncates a receipt excerpt at the command-output bound', async () => {
    const root = makeRepo()
    const oversize = COMMAND_OUTPUT_EXCERPT_LENGTH + 500
    const result = await runExplicitGitHookValidation({
      profileContent: profile(
        'validate_advisory',
        `node -e "process.stdout.write('x'.repeat(${oversize})); process.exit(3)"`,
      ),
      worktreePath: root,
    })

    expect(result.receipts[0]?.status).toBe('failed')
    expect(result.receipts[0]?.outputExcerpt).toHaveLength(COMMAND_OUTPUT_EXCERPT_LENGTH)
  })

  it('returns required validation failure as a blocking error', async () => {
    const root = makeRepo()
    const result = await runExplicitGitHookValidation({
      profileContent: profile('validate_required', 'node -e "process.exit(4)"'),
      worktreePath: root,
    })
    expect(result.errors[0]).toContain('validation failed')
    expect(result.warnings).toEqual([])
  })

  it.each(['use_native_hooks', 'observe_only'] as const)('does not run explicit commands for %s', async (policy) => {
    const root = makeRepo()
    const result = await runExplicitGitHookValidation({
      profileContent: profile(policy, 'node -e "process.exit(9)"'),
      worktreePath: root,
    })
    expect(result).toMatchObject({
      policy,
      errors: [],
      receipts: [expect.objectContaining({ status: 'skipped' })],
      fileAudit: { mutated: false, candidatePaths: [], temporaryPaths: [], internalPaths: [] },
    })
  })

  it('skips a profile whose command entries cannot be normalized', async () => {
    const root = makeRepo()
    const result = await runExplicitGitHookValidation({
      profileContent: JSON.stringify({
        git_hooks: {
          policy: 'validate_advisory',
          validation_commands: [
            null,
            [],
            { id: 1, hook: 'pre-commit', command: { mode: 'process', program: 'node' } },
            { id: 'unsafe', hook: 'pre-commit', command: { mode: 'unknown', program: 'node' } },
          ],
        },
      }),
      worktreePath: root,
    })

    expect(result.receipts).toEqual([expect.objectContaining({
      id: 'git-hook-policy',
      status: 'skipped',
      outputExcerpt: 'No explicit Git hook validation commands were approved.',
    })])
    expect(result.errors).toEqual([])
    expect(result.warnings).toEqual([])
  })

  it('reports an unreadable profile instead of claiming validation was disabled', async () => {
    const result = await runExplicitGitHookValidation({
      profileContent: '{not valid JSON',
      worktreePath: makeRepo(),
    })

    expect(result).toMatchObject({
      policy: DEFAULT_GIT_HOOK_POLICY,
      receipts: [expect.objectContaining({
        id: 'git-hook-policy',
        status: 'skipped',
        outputExcerpt: 'Explicit validation was skipped: the workspace profile declares no readable git hook policy.',
      })],
      errors: [],
      warnings: ['The workspace profile declares no readable git hook policy, so explicit hook validation was skipped.'],
    })
  })

  it('audits files mutated by an explicit hook command', async () => {
    const root = makeRepo()

    const result = await runExplicitGitHookValidation({
      profileContent: profile('validate_advisory', 'node -e "require(\'fs\').writeFileSync(\'tracked.txt\', \'after\\n\')"'),
      worktreePath: root,
    })
    expect(result.fileAudit).toMatchObject({ mutated: true, candidatePaths: ['tracked.txt'] })
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('before\n')
  })

  it('restores the worktree when a command fails part-way through', async () => {
    const root = makeRepo()

    const result = await runExplicitGitHookValidation({
      profileContent: profile('validate_required', 'node -e "require(\'fs\').writeFileSync(\'tracked.txt\', \'after\\n\'); process.exit(1)"'),
      worktreePath: root,
    })

    // The restore used to sit after the loop, so a failing command's file
    // changes survived alongside the error it reported.
    expect(result.errors).toHaveLength(1)
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('before\n')
    expect(result.fileAudit.mutated).toBe(true)
  })

  it('unstages what a hook staged, not just what it wrote', async () => {
    const root = makeRepo()

    await runExplicitGitHookValidation({
      profileContent: profile(
        'validate_advisory',
        'node -e "require(\'fs\').writeFileSync(\'added.txt\', \'x\'); require(\'child_process\').execFileSync(\'git\', [\'add\', \'added.txt\'])"',
      ),
      worktreePath: root,
    })

    // Restoring the worktree alone left the hook's `git add` in the index, so
    // the file came back as `AD` — staged as added, missing from the worktree.
    const status = execFileSync('git', ['-C', root, 'status', '--porcelain=v1'], { encoding: 'utf8' })
    expect(status).toBe('')
  })

  it('restores the worktree when the run is aborted between commands', async () => {
    const root = makeRepo()
    // Aborted once the first command has run, so the run throws before the
    // second — the path that used to skip the restore entirely, because it sat
    // after the loop rather than in a finally.
    const signal = Object.defineProperty(new AbortController().signal, 'aborted', {
      get: () => readFileSync(join(root, 'tracked.txt'), 'utf8') === 'after\n',
    })

    const twoCommands = JSON.stringify({
      git_hooks: {
        policy: 'validate_advisory',
        validation_commands: [
          { id: 'first', hook: 'pre-commit', command: 'node -e "require(\'fs\').writeFileSync(\'tracked.txt\', \'after\\n\')"', purpose: 'test' },
          { id: 'second', hook: 'pre-push', command: 'node -e "process.exit(0)"', purpose: 'test' },
        ],
      },
    })

    await expect(runExplicitGitHookValidation({
      profileContent: twoCommands,
      worktreePath: root,
      signal,
    })).rejects.toThrow(CancelledError)

    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('before\n')
  })

  it('stops a running command on abort, then restores the files and the index', async () => {
    const root = makeRepo()
    const controller = new AbortController()
    const script = [
      "const fs = require('fs')",
      "fs.writeFileSync('tracked.txt', 'after\\n')",
      "require('child_process').execFileSync('git', ['add', 'tracked.txt'])",
      "fs.writeFileSync('added.txt', 'x')",
      'setTimeout(() => {}, 60000)',
    ].join('; ')
    const abortWhenBusy = setInterval(() => {
      if (existsSync(join(root, 'added.txt'))) controller.abort()
    }, 20)

    try {
      await expect(runExplicitGitHookValidation({
        profileContent: profile('validate_required', `node -e "${script}"`),
        worktreePath: root,
        signal: controller.signal,
      })).rejects.toThrow(CancelledError)
    } finally {
      clearInterval(abortWhenBusy)
    }

    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('before\n')
    expect(existsSync(join(root, 'added.txt'))).toBe(false)
    expect(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('')
    expect(existsSync(getHookValidationRestoreMarkerPath(root))).toBe(false)
  })

  it('refuses to run at all when the worktree cannot be snapshotted', async () => {
    const root = makeTempDir('looptroop-hook-validation-')
    roots.push(root)

    const result = await runExplicitGitHookValidation({
      profileContent: profile('validate_required', 'node -e "require(\'fs\').writeFileSync(\'ran.txt\', \'x\')"'),
      worktreePath: root,
    })

    // Not a git repository, so nothing could be undone. Running the commands
    // anyway is how hook side effects used to survive.
    expect(result.receipts).toEqual([expect.objectContaining({ status: 'skipped' })])
    expect(result.errors).toHaveLength(1)
    expect(() => readFileSync(join(root, 'ran.txt'), 'utf8')).toThrow()
  })

  it('blocks advisory validation when an interrupted restore marker is unreadable', async () => {
    const root = makeRepo()
    const markerPath = writeInterruptedValidationMarker(root)
    writeFileSync(markerPath, '{not valid JSON')

    const result = await runExplicitGitHookValidation({
      profileContent: profile('validate_advisory', 'node -e "require(\'fs\').writeFileSync(\'ran.txt\', \'x\')"'),
      worktreePath: root,
    })

    expect(result.receipts).toEqual([expect.objectContaining({ id: 'git-hook-policy', status: 'skipped' })])
    expect(result.errors).toEqual([expect.stringContaining('the restore marker is not valid JSON')])
    expect(result.warnings).toEqual([])
    expect(existsSync(join(root, 'ran.txt'))).toBe(false)
    expect(existsSync(markerPath)).toBe(true)
  })

  it('reports a failed restore as an error instead of throwing over the run', async () => {
    const root = makeRepo()

    // Moving the repository out from under the run is the one sabotage that
    // reliably breaks both halves of the restore. Reaching the assertions at
    // all is the point: a restore that throws replaces everything the
    // validation found with an exception about the cleanup.
    const result = await runExplicitGitHookValidation({
      profileContent: profile('validate_advisory', 'node -e "require(\'fs\').renameSync(\'.git\', \'.git-moved\')"'),
      worktreePath: root,
    })

    expect(result.receipts).toEqual([expect.objectContaining({ id: 'pre-commit', status: 'passed' })])
    // Blocking under either policy: the next phase would otherwise start from
    // whatever the hooks left behind.
    expect(result.errors).toEqual([expect.stringContaining('could not restore the worktree')])
  })
})

describe('runGitHookValidationCommands', () => {
  /** One approved command, described the way a profile describes it. */
  function hookCommand(id: string, script: string) {
    return { id, hook: id, command: shellSpec(script) }
  }

  const writesTrackedFile = 'node -e "require(\'fs\').writeFileSync(\'tracked.txt\', \'after\\n\')"'
  const fails = 'node -e "process.exit(3)"'
  const passes = 'node -e "process.exit(0)"'

  it('stops at the first failure, or runs every command, as asked', async () => {
    const commands = [hookCommand('first', fails), hookCommand('second', passes)]

    const stopping = await runGitHookValidationCommands({
      commands,
      worktreePath: makeRepo(),
      stopOnFirstFailure: true,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })
    expect(stopping.outcomes.map((outcome) => outcome.command.id)).toEqual(['first'])

    // The setup-profile validator wants every command run: its hooks are part
    // of preparing the workspace, not a check that has to stop at the first no.
    const continuing = await runGitHookValidationCommands({
      commands,
      worktreePath: makeRepo(),
      stopOnFirstFailure: false,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })
    expect(continuing.outcomes.map((outcome) => outcome.command.id)).toEqual(['first', 'second'])
    expect(continuing.outcomes.map((outcome) => outcome.status)).toEqual(['failed', 'passed'])
  })

  it('restores what the commands wrote only when asked to protect the worktree', async () => {
    const protectedRoot = makeRepo()
    const protectedRun = await runGitHookValidationCommands({
      commands: [hookCommand('writer', writesTrackedFile)],
      worktreePath: protectedRoot,
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })
    expect(protectedRun.restoreFailure).toBeNull()
    expect(readFileSync(join(protectedRoot, 'tracked.txt'), 'utf8')).toBe('before\n')

    const unprotectedRoot = makeRepo()
    await runGitHookValidationCommands({
      commands: [hookCommand('writer', writesTrackedFile)],
      worktreePath: unprotectedRoot,
      stopOnFirstFailure: false,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })
    expect(readFileSync(join(unprotectedRoot, 'tracked.txt'), 'utf8')).toBe('after\n')
  })

  it('leaves uncommitted LF files alone under autocrlf when the hook changed nothing', async () => {
    const root = makeRepo()
    execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'true'])
    writeFileSync(join(root, 'tracked.txt'), 'edited\n')
    writeFileSync(join(root, 'draft.txt'), 'draft\n')

    const run = await runGitHookValidationCommands({
      commands: [hookCommand('noop', passes)],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })

    expect(run).toMatchObject({ refused: false, restoreFailure: null })
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('edited\n')
    expect(readFileSync(join(root, 'draft.txt'), 'utf8')).toBe('draft\n')
  })

  it.each([
    // The same length, so only the bytes or the timestamps can give it away.
    ['rewrites', "fs.writeFileSync('draft.txt', 'hooks!')"],
    ['deletes', "fs.rmSync('draft.txt')"],
  ])('restores an existing untracked file the hook %s', async (_, script) => {
    const root = makeRepo()
    writeFileSync(join(root, 'draft.txt'), 'draft\n')

    const run = await runGitHookValidationCommands({
      commands: [hookCommand('edit', `node -e "const fs = require('fs'); ${script}"`)],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })

    expect(run.outcomes[0]?.status).toBe('passed')
    expect(run.restoreFailure).toBeNull()
    expect(readFileSync(join(root, 'draft.txt'), 'utf8')).toBe('draft\n')
  })

  it('reports what the commands changed only when asked to audit', async () => {
    const audited = await runGitHookValidationCommands({
      commands: [hookCommand('writer', writesTrackedFile)],
      worktreePath: makeRepo(),
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })
    // Captured before the restore erases it, which is the only moment it exists.
    expect(audited.fileAudit).toMatchObject({ mutated: true, candidatePaths: ['tracked.txt'] })

    const unaudited = await runGitHookValidationCommands({
      commands: [hookCommand('writer', writesTrackedFile)],
      worktreePath: makeRepo(),
      stopOnFirstFailure: false,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })
    expect(unaudited.fileAudit).toEqual({
      mutated: false,
      candidatePaths: [],
      temporaryPaths: [],
      internalPaths: [],
    })
  })

  it('reports LoopTroop state and generated output separately in the mutation audit', async () => {
    const root = makeRepo()
    const run = await runGitHookValidationCommands({
      commands: [hookCommand(
        'writer',
        'node -e "const fs=require(\'fs\');fs.mkdirSync(\'.ticket\',{recursive:true});fs.mkdirSync(\'tmp\',{recursive:true});fs.writeFileSync(\'.ticket/hook.json\',\'internal\');fs.writeFileSync(\'tmp/output.log\',\'generated\')"',
      )],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })

    expect(run.fileAudit).toEqual({
      mutated: true,
      candidatePaths: [],
      temporaryPaths: ['tmp/output.log'],
      internalPaths: ['.ticket/hook.json'],
    })
    expect(existsSync(join(root, '.ticket', 'hook.json'))).toBe(false)
    expect(existsSync(join(root, 'tmp', 'output.log'))).toBe(false)
  })

  it('does not audit its own durable restore marker on a protected no-op', async () => {
    const run = await runGitHookValidationCommands({
      commands: [],
      worktreePath: makeRepo(),
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })

    expect(run.fileAudit).toEqual({
      mutated: false,
      candidatePaths: [],
      temporaryPaths: [],
      internalPaths: [],
    })
    expect(run.restoreFailure).toBeNull()
  })

  it('ends the run when the caller has no budget left for the next command', async () => {
    const run = await runGitHookValidationCommands({
      commands: [hookCommand('first', passes), hookCommand('second', passes)],
      worktreePath: makeRepo(),
      stopOnFirstFailure: false,
      protectWorktree: false,
      auditFileMutation: false,
      // The execution-setup attempt has its own deadline, and a command it
      // cannot fit is not started rather than started with no time.
      nextTimeoutMs: (command) => (command.id === 'second' ? null : 30_000),
    })
    expect(run.outcomes.map((outcome) => outcome.command.id)).toEqual(['first'])
    expect(run.receipts).toHaveLength(1)
  })

  it('refuses to run at all when protection was asked for and cannot be arranged', async () => {
    const root = makeTempDir('looptroop-hook-validation-')
    roots.push(root)

    const run = await runGitHookValidationCommands({
      commands: [hookCommand('writer', 'node -e "require(\'fs\').writeFileSync(\'ran.txt\', \'x\')"')],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })

    expect(run.refused).toBe(true)
    expect(run.outcomes).toEqual([])
    expect(() => readFileSync(join(root, 'ran.txt'), 'utf8')).toThrow()
  })

  it('recovers an interrupted snapshot on reentry and preserves unknown additions', async () => {
    const root = makeRepo()
    const markerPath = writeInterruptedValidationMarker(root)
    writeFileSync(join(root, 'tracked.txt'), 'hook was interrupted\n')
    writeFileSync(join(root, 'created concurrently.txt'), 'keep me\n')

    const refused = await runGitHookValidationCommands({
      commands: [hookCommand('must-not-run', 'node -e "process.exit(9)"')],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })
    expect(refused.refused).toBe(true)
    expect(refused.recoveryFailure).toMatch(/could not be attributed safely/)
    expect(refused.recoveryFailure).toContain(markerPath)

    // Recovery must inspect first. The hook's tracked edit is preserved rather
    // than silently overwritten by the stale snapshot.
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('hook was interrupted\n')
    expect(readFileSync(join(root, 'created concurrently.txt'), 'utf8')).toBe('keep me\n')
    expect(existsSync(markerPath)).toBe(true)

    rmSync(join(root, 'created concurrently.txt'))
    writeFileSync(join(root, 'tracked.txt'), 'before\n')
    const recovered = await runGitHookValidationCommands({
      commands: [hookCommand('reentry', 'node -e "process.exit(0)"')],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })

    expect(recovered.outcomes.map((outcome) => outcome.command.id)).toEqual(['reentry'])
    expect(existsSync(markerPath)).toBe(false)
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('before\n')
  })

  it('deletes again a deleted tracked file the hook writes back', async () => {
    const root = makeRepo()
    rmSync(join(root, 'tracked.txt'))

    const run = await runGitHookValidationCommands({
      commands: [hookCommand('regenerate', `node -e "require('fs').writeFileSync('tracked.txt', 'again')"`)],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })

    expect(run).toMatchObject({ refused: false, restoreFailure: null })
    expect(existsSync(join(root, 'tracked.txt'))).toBe(false)
  })

  it('recovers an unchanged interrupted snapshot without rewriting LF files under autocrlf', async () => {
    const root = makeRepo()
    execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'true'])
    writeFileSync(join(root, 'tracked.txt'), 'edited\n')
    const tree = execFileSync('git', ['-C', root, 'stash', 'create'], { encoding: 'utf8' }).trim()
    const markerPath = writeInterruptedValidationMarker(root, {
      tree: execFileSync('git', ['-C', root, 'rev-parse', `${tree}^{tree}`], { encoding: 'utf8' }).trim(),
    })

    const run = await runGitHookValidationCommands({
      commands: [],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })

    expect(run.recoveryFailure).toBeNull()
    expect(existsSync(markerPath)).toBe(false)
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('edited\n')
  })

  it('refuses interrupted recovery when a tracked file changed and does not run hooks', async () => {
    const root = makeRepo()
    const markerPath = writeInterruptedValidationMarker(root)
    writeFileSync(join(root, 'tracked.txt'), 'edited after interruption\n')

    const refused = await runGitHookValidationCommands({
      commands: [hookCommand('must-not-run', 'node -e "require(\'fs\').writeFileSync(\'hook-ran.txt\', \'yes\')"')],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: true,
      auditFileMutation: true,
      nextTimeoutMs: () => 30_000,
    })

    expect(refused.refused).toBe(true)
    expect(refused.recoveryFailure).toContain('tracked worktree files changed after the restore marker was written')
    expect(refused.recoveryFailure).toContain(markerPath)
    expect(refused.outcomes).toEqual([])
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('edited after interruption\n')
    expect(existsSync(markerPath)).toBe(true)
    expect(existsSync(join(root, 'hook-ran.txt'))).toBe(false)
  })

  it('refuses an index flag change even when its tree is unchanged', async () => {
    const root = makeRepo()
    const markerPath = writeInterruptedValidationMarker(root)
    execFileSync('git', ['-C', root, 'update-index', '--assume-unchanged', 'tracked.txt'])

    try {
      const refused = await runGitHookValidationCommands({
        commands: [],
        worktreePath: root,
        stopOnFirstFailure: true,
        protectWorktree: false,
        auditFileMutation: false,
        nextTimeoutMs: () => 30_000,
      })
      expect(refused.recoveryFailure).toMatch(/exact index bytes changed/)
      expect(refused.recoveryFailure).toContain(markerPath)
      expect(existsSync(markerPath)).toBe(true)
    } finally {
      execFileSync('git', ['-C', root, 'update-index', '--no-assume-unchanged', 'tracked.txt'])
    }
  })

  it('refuses a marker containing bytes that are not a Git index', async () => {
    const root = makeRepo()
    const markerPath = writeInterruptedValidationMarker(root, {
      indexBase64: Buffer.from('not a Git index').toString('base64'),
    })

    const refused = await runGitHookValidationCommands({
      commands: [],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })
    expect(refused.recoveryFailure).toMatch(/valid Git index/)
    expect(refused.recoveryFailure).toContain(markerPath)
    expect(existsSync(markerPath)).toBe(true)
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('before\n')
  })

  it('reads the persisted index of a large repository without overflowing the stack', async () => {
    const root = makeRepo()
    writeInterruptedValidationMarker(root, {
      indexBase64: Buffer.alloc(12 * 1024 * 1024, 7).toString('base64'),
    })

    const refused = await runGitHookValidationCommands({
      commands: [],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })
    expect(refused.recoveryFailure).toMatch(/valid Git index/)
  })

  it.each([
    ['incomplete padding', 'A', /persisted index is not valid base64/],
    ['noncanonical bytes', 'AB==', /persisted index is not canonical base64/],
  ])('refuses a marker with %s before reading its index', async (_label, indexBase64, reason) => {
    const root = makeRepo()
    const markerPath = writeInterruptedValidationMarker(root, { indexBase64 })

    const refused = await runGitHookValidationCommands({
      commands: [],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })

    expect(refused.refused).toBe(true)
    expect(refused.recoveryFailure).toMatch(reason)
    expect(refused.recoveryFailure).toContain(markerPath)
    expect(existsSync(markerPath)).toBe(true)
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('before\n')
  })

  it.runIf(process.platform !== 'win32')('refuses a marker symlink even when its target remains inside app data', async () => {
    const root = makeRepo()
    const markerPath = writeInterruptedValidationMarker(root)
    const targetPath = `${markerPath}.retained`
    const marker = readFileSync(markerPath, 'utf8')
    writeFileSync(targetPath, marker)
    rmSync(markerPath)
    symlinkSync(targetPath, markerPath)
    try {
      const refused = await runGitHookValidationCommands({
        commands: [hookCommand('must-not-run', 'node -e "process.exit(9)"')],
        worktreePath: root,
        stopOnFirstFailure: true,
        protectWorktree: false,
        auditFileMutation: false,
        nextTimeoutMs: () => 30_000,
      })
      expect(refused.recoveryFailure).toContain('Final path must not be a symbolic link')
      expect(refused.recoveryFailure).toContain(markerPath)
      expect(readFileSync(targetPath, 'utf8')).toBe(marker)
    } finally {
      rmSync(markerPath, { force: true })
      rmSync(targetPath, { force: true })
    }
  })

  it('keeps the durable marker outside the worktree', async () => {
    const root = makeRepo()
    const markerPath = writeInterruptedValidationMarker(root)
    expect(markerPath.startsWith(root)).toBe(false)
    expect(existsSync(markerPath)).toBe(true)
  })

  it('preserves Git identities containing a trailing space', async () => {
    if (process.platform === 'win32') return
    const parent = makeTempDir('looptroop-hook-validation-parent-')
    roots.push(parent)
    const root = makeRepo(join(parent, 'repo '))
    const markerPath = writeInterruptedValidationMarker(root)

    const recovered = await runGitHookValidationCommands({
      commands: [],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })

    expect(recovered.outcomes).toEqual([])
    expect(existsSync(markerPath)).toBe(false)
  })

  it.each([
    ['malformed', '{}'],
    ['wrong worktree', 'wrong-worktree'],
  ])('refuses a %s durable restore marker without running hooks', async (label, value) => {
    const root = makeRepo()
    const markerPath = label === 'malformed'
      ? (() => {
          const path = getHookValidationRestoreMarkerPath(root)
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, value)
          return path
        })()
      : writeInterruptedValidationMarker(root, { worktreePath: value })

    const refused = await runGitHookValidationCommands({
      commands: [hookCommand('must-not-run', 'node -e "process.exit(9)"')],
      worktreePath: root,
      stopOnFirstFailure: true,
      protectWorktree: false,
      auditFileMutation: false,
      nextTimeoutMs: () => 30_000,
    })
    expect(refused.refused).toBe(true)
    expect(refused.recoveryFailure).toMatch(/restore marker|different worktree/)
    expect(refused.recoveryFailure).toContain(markerPath)
    expect(existsSync(markerPath)).toBe(true)
  })

  it.each(['../outside', 'absolute', 'bad\0name'])(
    'refuses a restore marker containing unsafe untracked path %j',
    async (candidate) => {
      const root = makeRepo()
      const unsafePath = candidate === 'absolute' ? join(root, 'outside') : candidate
      const markerPath = writeInterruptedValidationMarker(root, { untrackedPaths: [unsafePath] })

      const refused = await runGitHookValidationCommands({
        commands: [hookCommand('must-not-run', 'node -e "process.exit(9)"')],
        worktreePath: root,
        stopOnFirstFailure: true,
        protectWorktree: false,
        auditFileMutation: false,
        nextTimeoutMs: () => 30_000,
      })

      expect(refused.refused).toBe(true)
      expect(refused.recoveryFailure).toContain('restore marker is malformed')
      expect(refused.recoveryFailure).toContain(markerPath)
      expect(existsSync(markerPath)).toBe(true)
    },
  )
})

describe('runGitHookValidationCommand', () => {
  it('scores a passing, a failing and a timed-out command the same way for both callers', async () => {
    const root = makeRepo()

    const passed = await runGitHookValidationCommand({
      id: 'ok',
      command: shellSpec('node -e "process.exit(0)"'),
      worktreePath: root,
      timeoutMs: 30_000,
    })
    expect(passed.status).toBe('passed')
    expect(passed.receipt).toMatchObject({ id: 'ok', status: 'passed', exitCode: 0 })

    const failed = await runGitHookValidationCommand({
      id: 'bad',
      command: shellSpec('node -e "process.stderr.write(\'nope\'); process.exit(7)"'),
      worktreePath: root,
      timeoutMs: 30_000,
    })
    expect(failed.status).toBe('failed')
    expect(failed.receipt).toMatchObject({ id: 'bad', status: 'failed', exitCode: 7 })
    expect(failed.outputExcerpt).toContain('nope')

    const timedOut = await runGitHookValidationCommand({
      id: 'slow',
      command: shellSpec('node -e "setTimeout(() => {}, 60000)"'),
      worktreePath: root,
      timeoutMs: 200,
    })
    expect(timedOut.status).toBe('timed_out')
    expect(timedOut.receipt.status).toBe('timed_out')
  })

  it('leaves a command that carries its own timeout alone', async () => {
    const root = makeRepo()
    const outcome = await runGitHookValidationCommand({
      id: 'own-timeout',
      command: { ...shellSpec('node -e "process.exit(0)"'), timeoutMs: 5_000 },
      worktreePath: root,
      timeoutMs: 200,
    })
    expect(outcome.status).toBe('passed')
    expect(outcome.receipt.command).toMatchObject({ timeoutMs: 5_000 })
  })
})
