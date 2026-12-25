import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInitializedTestTicket, createTestRepoManager, resetTestDb } from '../../../test/integration'
import { insertPhaseArtifact } from '../../../storage/tickets'
import {
  buildFinalTestFileEffectsAudit,
  captureFinalTestDirtyFiles,
} from '../../finalTest/fileEffectsAudit'
import {
  discardManualQaWorkspaceDrift,
  includeManualQaWorkspaceDrift,
  prepareManualQaCheckpoint,
} from '../checkpoint'
import { getManualQaStoragePaths, readManualQaEvents } from '../storage'

const race = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
  sourceIdentity: undefined as { dev: number; ino: number } | undefined,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readSync: (...args: Parameters<typeof actual.readSync>) => {
      const count = actual.readSync(...args)
      const descriptor = actual.fstatSync(args[0])
      if (
        race.sourceIdentity
        && race.afterRead
        && descriptor.dev === race.sourceIdentity.dev
        && descriptor.ino === race.sourceIdentity.ino
      ) {
        race.afterRead()
        race.afterRead = undefined
        race.sourceIdentity = undefined
      }
      return count
    },
  }
})

const repoManager = createTestRepoManager('manual-qa-checkpoint-')

function git(worktreePath: string, ...args: string[]): string {
  const result = spawnSync('git', ['-C', worktreePath, ...args], { encoding: 'utf8' })
  if (result.status !== 0 || result.error) {
    throw new Error(result.error?.message ?? result.stderr ?? `git ${args.join(' ')} failed`)
  }
  return (result.stdout ?? '').trim()
}

async function prepareFixture() {
  const setup = await createInitializedTestTicket(repoManager, { title: 'Manual QA checkpoint' })
  const baseline = captureFinalTestDirtyFiles(setup.paths.worktreePath)
  writeFileSync(resolve(setup.paths.worktreePath, 'README.md'), '# Candidate after final tests\n')
  writeFileSync(resolve(setup.paths.worktreePath, 'final-test.tmp'), 'temporary runtime output\n')
  const after = captureFinalTestDirtyFiles(setup.paths.worktreePath)
  const audit = buildFinalTestFileEffectsAudit({
    baselineDirtyFiles: baseline,
    dirtyFilesAfterTesting: after,
    declaredEffects: [
      { path: 'README.md', intent: 'candidate' },
      { path: 'final-test.tmp', intent: 'temporary' },
    ],
  })
  insertPhaseArtifact(setup.ticket.id, {
    phase: 'RUNNING_FINAL_TEST',
    artifactType: 'final_test_file_effects_audit',
    content: JSON.stringify(audit),
  })
  return setup
}

describe('Manual QA workspace checkpoints', () => {
  beforeEach(() => resetTestDb())
  afterEach(() => {
    race.afterRead = undefined
    race.sourceIdentity = undefined
    vi.restoreAllMocks()
  })
  afterAll(() => {
    resetTestDb()
    repoManager.cleanup()
  })

  it('commits accepted final-test effects, keeps local-only residue, and records a delivery-clean baseline', async () => {
    const setup = await prepareFixture()
    const result = await prepareManualQaCheckpoint(setup.ticket.id, 1)

    expect(result.checkpointCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(result.candidateFiles).toEqual(['README.md'])
    expect(result.quarantinedFiles).toEqual([])
    expect(readFileSync(resolve(setup.paths.worktreePath, 'README.md'), 'utf8')).toContain('Candidate after final tests')
    expect(existsSync(resolve(setup.paths.worktreePath, 'final-test.tmp'))).toBe(true)
    expect(existsSync(resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine/final-test.tmp'))).toBe(false)
    expect(captureFinalTestDirtyFiles(setup.paths.worktreePath).map(file => file.path)).toEqual(['final-test.tmp'])
    expect(result.baseline.status).toEqual([])
    expect(result.baseline.localOnlyPaths).toEqual(['final-test.tmp'])
    expect(result.baseline.head).toBe(git(setup.paths.worktreePath, 'rev-parse', 'HEAD'))
    expect(result.baseline.trackedSignatures['README.md']).toMatch(/^[0-9a-f]{40}$/)
  })

  it('keeps a whitespace-only filename present through NUL staged-field detection', async () => {
    const setup = await createInitializedTestTicket(repoManager, { title: 'Manual QA whitespace path' })
    const baseline = captureFinalTestDirtyFiles(setup.paths.worktreePath)
    // A whitespace-only basename is valid on POSIX but Windows strips trailing
    // spaces. Internal whitespace keeps the NUL field-presence assertion
    // portable without pretending the POSIX-only name is legal everywhere.
    const unusual = process.platform === 'win32' ? 'qa whitespace.txt' : '   '
    writeFileSync(resolve(setup.paths.worktreePath, unusual), 'candidate\n')
    const after = captureFinalTestDirtyFiles(setup.paths.worktreePath)
    insertPhaseArtifact(setup.ticket.id, {
      phase: 'RUNNING_FINAL_TEST',
      artifactType: 'final_test_file_effects_audit',
      content: JSON.stringify(buildFinalTestFileEffectsAudit({
        baselineDirtyFiles: baseline,
        dirtyFilesAfterTesting: after,
        declaredEffects: [{ path: unusual, intent: 'candidate' }],
      })),
    })

    const result = await prepareManualQaCheckpoint(setup.ticket.id, 1)
    expect(result.candidateFiles).toEqual([unusual])
    const shown = spawnSync(
      'git',
      ['-C', setup.paths.worktreePath, 'show', '--format=', '--name-only', '-z', result.checkpointCommit!],
      { encoding: 'buffer' },
    )
    expect(shown.status).toBe(0)
    expect((shown.stdout as Buffer).includes(Buffer.from(`${unusual}\0`))).toBe(true)
  })

  it('does not include unrelated pre-staged residue in the candidate checkpoint', async () => {
    const setup = await prepareFixture()
    git(setup.paths.worktreePath, 'add', 'final-test.tmp')

    const result = await prepareManualQaCheckpoint(setup.ticket.id, 1)

    expect(result.checkpointCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(git(setup.paths.worktreePath, 'show', '--format=', '--name-only', result.checkpointCommit!))
      .toBe('README.md')
    expect(existsSync(resolve(setup.paths.worktreePath, 'final-test.tmp'))).toBe(true)
    expect(git(setup.paths.worktreePath, 'status', '--porcelain')).toContain('final-test.tmp')
  })

  it('includes dirty drift in a checkpoint and discards only explicitly audited drift', async () => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)

    writeFileSync(resolve(setup.paths.worktreePath, 'README.md'), '# User accepted application change\n')
    const included = await includeManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'include-drift')
    expect(included.decision).toBe('include')
    await expect(includeManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'include-drift')).resolves.toEqual(included)
    expect(captureFinalTestDirtyFiles(setup.paths.worktreePath).map(file => file.path)).toEqual(['final-test.tmp'])

    const acceptedContent = readFileSync(resolve(setup.paths.worktreePath, 'README.md'), 'utf8')
    writeFileSync(resolve(setup.paths.worktreePath, 'README.md'), '# Discard this application change\n')
    const discarded = await discardManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'discard-drift')
    expect(discarded.decision).toBe('discard')
    expect(readFileSync(resolve(setup.paths.worktreePath, 'README.md'), 'utf8')).toBe(acceptedContent)
    expect(captureFinalTestDirtyFiles(setup.paths.worktreePath).map(file => file.path)).toEqual(['final-test.tmp'])
    expect(readManualQaEvents(setup.paths.ticketDir).map((event) => event.eventType))
      .toEqual(['drift_included', 'drift_discarded'])
  })

  it.each(['staged', 'committed'])('includes a file whose deletion the user already %s', async (stage) => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const { worktreePath } = setup.paths
    git(worktreePath, 'rm', '-q', 'README.md')
    if (stage === 'committed') {
      git(worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-verify', '-m', 'drop readme')
    }

    const included = await includeManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'include-deletion')

    expect(included.resultingHead).toBe(git(worktreePath, 'rev-parse', 'HEAD'))
    expect(git(worktreePath, 'ls-tree', '--name-only', 'HEAD', 'README.md')).toBe('')
  })

  it.each([
    ['a directory became a file, uncommitted', 'nested/sub/a.ts', 'nested', 'discard', false],
    ['a directory became a file, committed', 'nested/sub/a.ts', 'nested', 'discard', true],
    ['a directory became a file, uncommitted', 'nested/sub/a.ts', 'nested', 'include', false],
    ['a file became a directory, uncommitted', 'nested', 'nested/sub/a.ts', 'discard', false],
    ['a file became a directory, committed', 'nested', 'nested/sub/a.ts', 'discard', true],
    ['a file became a directory, uncommitted', 'nested', 'nested/sub/a.ts', 'include', false],
  ] as const)('resolves drift where %s (%s to %s, %s)', async (_label, before, after, decision, committed) => {
    const setup = await prepareFixture()
    const { worktreePath, ticketDir } = setup.paths
    const commit = () => git(worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-verify', '-m', 'edit')
    const write = (file: string, content: string) => {
      mkdirSync(dirname(resolve(worktreePath, file)), { recursive: true })
      writeFileSync(resolve(worktreePath, file), content)
    }
    write(before, 'original\n')
    git(worktreePath, 'add', '--', before)
    commit()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    rmSync(resolve(worktreePath, 'nested'), { recursive: true })
    write(after, 'replacement\n')
    if (committed) {
      git(worktreePath, 'add', '-A', '--', 'nested')
      commit()
    }

    const resolveDrift = decision === 'include' ? includeManualQaWorkspaceDrift : discardManualQaWorkspaceDrift
    await resolveDrift(setup.ticket.id, 1, [before, after], 'type-change')

    const kept = decision === 'include' ? after : before
    expect(git(worktreePath, 'ls-tree', '-r', '--name-only', 'HEAD', 'nested')).toBe(kept)
    expect(git(worktreePath, 'status', '--porcelain', '--', 'nested')).toBe('')
    if (decision === 'discard') {
      expect(readFileSync(resolve(ticketDir, 'manual-qa/v1/quarantine', after), 'utf8')).toBe('replacement\n')
    }
  })

  it.each(['include', 'discard'] as const)('resolves drift where a directory became a link (%s)', async (decision) => {
    const setup = await prepareFixture()
    const { worktreePath } = setup.paths
    const commit = (message: string) => git(worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-verify', '-m', message)
    for (const directory of ['nested', 'other']) {
      mkdirSync(resolve(worktreePath, directory))
      writeFileSync(resolve(worktreePath, directory, 'a.ts'), `${directory}\n`)
    }
    git(worktreePath, 'add', '--', 'nested', 'other')
    commit('fixture')
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    rmSync(resolve(worktreePath, 'nested'), { recursive: true })
    symlinkSync('other', resolve(worktreePath, 'nested'))

    const resolveDrift = decision === 'include' ? includeManualQaWorkspaceDrift : discardManualQaWorkspaceDrift
    await resolveDrift(setup.ticket.id, 1, ['nested', 'nested/a.ts'], 'link-swap')

    expect(git(worktreePath, 'ls-tree', '-r', '--name-only', 'HEAD', 'nested', 'other').split('\n'))
      .toEqual([decision === 'include' ? 'nested' : 'nested/a.ts', 'other/a.ts'])
    expect(readFileSync(resolve(worktreePath, 'other/a.ts'), 'utf8')).toBe('other\n')
    expect(git(worktreePath, 'status', '--porcelain', '--', 'nested', 'other')).toBe('')
  })

  it.each([true, false])('never commits ignored files below a directory that replaced a file (other changes: %s)', async (withOther) => {
    const setup = await prepareFixture()
    const { worktreePath } = setup.paths
    writeFileSync(resolve(worktreePath, '.gitignore'), '*.secret\n')
    writeFileSync(resolve(worktreePath, 'nested'), 'original\n')
    git(worktreePath, 'add', '--', '.gitignore', 'nested')
    git(worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-verify', '-m', 'fixture')
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    rmSync(resolve(worktreePath, 'nested'))
    mkdirSync(resolve(worktreePath, 'nested'))
    writeFileSync(resolve(worktreePath, 'nested/my.secret'), 'PASSWORD\n')
    if (withOther) writeFileSync(resolve(worktreePath, 'nested/a.ts'), 'code\n')

    await includeManualQaWorkspaceDrift(setup.ticket.id, 1, withOther ? ['nested', 'nested/a.ts'] : ['nested'], 'ignored-swap')

    expect(git(worktreePath, 'ls-tree', '-r', '--name-only', 'HEAD', 'nested')).toBe(withOther ? 'nested/a.ts' : '')
    expect(existsSync(resolve(worktreePath, 'nested/my.secret'))).toBe(true)
  })

  it('refuses to commit a deletion it cannot name while an unrelated file is staged', async () => {
    const setup = await prepareFixture()
    const { worktreePath } = setup.paths
    writeFileSync(resolve(worktreePath, '.gitignore'), '*.secret\n')
    git(worktreePath, 'add', '--', '.gitignore')
    git(worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-verify', '-m', 'fixture')
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const head = git(worktreePath, 'rev-parse', 'HEAD')
    git(worktreePath, 'add', '-f', 'final-test.tmp')
    rmSync(resolve(worktreePath, 'README.md'))
    mkdirSync(resolve(worktreePath, 'README.md'))
    writeFileSync(resolve(worktreePath, 'README.md/my.secret'), 'PASSWORD\n')

    await expect(includeManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'mixed-index')).rejects.toThrow('while unrelated files are staged')
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(worktreePath, 'diff', '--cached', '--name-only')).toBe('final-test.tmp')
  })

  it.each(['include', 'discard'] as const)('resolves more files than fit one command line (%s)', async (decision) => {
    const setup = await prepareFixture()
    const { worktreePath } = setup.paths
    const names = Array.from({ length: 130 }, (_, index) => `many/[${index}] file.ts`)
    mkdirSync(resolve(worktreePath, 'many'))
    for (const name of names) writeFileSync(resolve(worktreePath, name), 'original\n')
    git(worktreePath, 'add', '--', 'many')
    git(worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-verify', '-m', 'fixture')
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const added = names.map(name => name.replace('many/', 'more/'))
    mkdirSync(resolve(worktreePath, 'more'))
    for (const name of [...names, ...added]) writeFileSync(resolve(worktreePath, name), 'changed\n')

    const resolveDrift = decision === 'include' ? includeManualQaWorkspaceDrift : discardManualQaWorkspaceDrift
    await resolveDrift(setup.ticket.id, 1, [...names, ...added], 'many-files')

    expect(git(worktreePath, 'status', '--porcelain', '--', 'many', 'more')).toBe('')
    expect(readFileSync(resolve(worktreePath, names[129]!), 'utf8')).toBe(decision === 'include' ? 'changed\n' : 'original\n')
    expect(existsSync(resolve(worktreePath, added[129]!))).toBe(decision === 'include')
    expect(git(worktreePath, 'log', '-1', '--format=%s').includes('include audited')).toBe(decision === 'include')
  })

  it.each(['lost', 'staged', 'committed', 'unstaged'] as const)('tells a lost accepted file from a known deletion (%s)', async (kind) => {
    const setup = await createInitializedTestTicket(repoManager, { title: 'Manual QA missing candidate' })
    const { worktreePath } = setup.paths
    const commit = (message: string) => git(worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-verify', '-m', message)
    const path = 'accepted.ts'
    if (kind !== 'lost') {
      writeFileSync(resolve(worktreePath, path), 'ticket work\n')
      git(worktreePath, 'add', '--', path)
      commit('ticket work')
    }
    const baseline = captureFinalTestDirtyFiles(worktreePath)
    writeFileSync(resolve(worktreePath, path), 'accepted\n')
    insertPhaseArtifact(setup.ticket.id, {
      phase: 'RUNNING_FINAL_TEST',
      artifactType: 'final_test_file_effects_audit',
      content: JSON.stringify(buildFinalTestFileEffectsAudit({
        baselineDirtyFiles: baseline,
        dirtyFilesAfterTesting: captureFinalTestDirtyFiles(worktreePath),
        declaredEffects: [{ path, intent: 'candidate' }],
      })),
    })
    rmSync(resolve(worktreePath, path))
    if (kind === 'staged' || kind === 'committed') git(worktreePath, 'rm', '-q', '--cached', path)
    if (kind === 'committed') commit('delete it')

    const prepared = prepareManualQaCheckpoint(setup.ticket.id, 1)
    if (kind === 'lost') {
      await expect(prepared).rejects.toThrow('cannot find accepted final-test files that were never committed: accepted.ts')
      return
    }
    await prepared
    expect(git(worktreePath, 'ls-tree', '--name-only', 'HEAD', path)).toBe('')
    expect(git(worktreePath, 'status', '--porcelain', '--', path)).toBe('')
  })

  it('commits both sides of a file the user renamed', async () => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const { worktreePath } = setup.paths
    renameSync(resolve(worktreePath, 'README.md'), resolve(worktreePath, 'RENAMED.md'))

    await includeManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md', 'RENAMED.md'], 'include-rename')

    expect(git(worktreePath, 'ls-tree', '--name-only', 'HEAD', 'README.md', 'RENAMED.md')).toBe('RENAMED.md')
  })

  it('repeats a checkpoint whose accepted deletion was committed before its baseline was saved', async () => {
    const setup = await createInitializedTestTicket(repoManager, { title: 'Manual QA interrupted checkpoint' })
    const baseline = captureFinalTestDirtyFiles(setup.paths.worktreePath)
    rmSync(resolve(setup.paths.worktreePath, 'README.md'))
    insertPhaseArtifact(setup.ticket.id, {
      phase: 'RUNNING_FINAL_TEST',
      artifactType: 'final_test_file_effects_audit',
      content: JSON.stringify(buildFinalTestFileEffectsAudit({
        baselineDirtyFiles: baseline,
        dirtyFilesAfterTesting: captureFinalTestDirtyFiles(setup.paths.worktreePath),
        declaredEffects: [{ path: 'README.md', intent: 'candidate' }],
      })),
    })
    const first = await prepareManualQaCheckpoint(setup.ticket.id, 1)
    expect(first.candidateFiles).toEqual(['README.md'])
    rmSync(getManualQaStoragePaths(setup.paths.ticketDir, 1).baselinePath)

    const second = await prepareManualQaCheckpoint(setup.ticket.id, 1)

    expect(second.checkpointCommit).toBeNull()
    expect(second.baseline.head).toBe(first.baseline.head)
  })

  it('reuses identical quarantine bytes and preserves later same-sized drift separately', async () => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const source = resolve(setup.paths.worktreePath, 'README.md')
    const content = Buffer.alloc(128 * 1024 + 7, 'a')
    const destination = resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine/README.md')
    mkdirSync(resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine'), { recursive: true })
    writeFileSync(source, content)
    writeFileSync(destination, content)

    const first = await discardManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'same-backup')
    expect(first.quarantinePaths?.['README.md']).toBe(destination)
    content[content.length - 1] = 98
    writeFileSync(source, content)
    const second = await discardManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'new-backup')
    const retryPath = second.quarantinePaths?.['README.md']
    expect(retryPath).toContain(`${destination}.attempt-`)
    expect(readFileSync(destination).at(-1)).toBe(97)
    expect(readFileSync(retryPath!)).toEqual(content)
  })

  it('keeps a replacement that arrives while comparing an existing quarantine copy', async () => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const source = resolve(setup.paths.worktreePath, 'README.md')
    const original = Buffer.alloc(128 * 1024 + 7, 'a')
    const replacement = Buffer.alloc(original.length, 'b')
    const destination = resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine/README.md')
    mkdirSync(resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine'), { recursive: true })
    writeFileSync(source, original)
    writeFileSync(destination, original)

    const sourceIdentity = lstatSync(source)
    race.sourceIdentity = { dev: sourceIdentity.dev, ino: sourceIdentity.ino }
    race.afterRead = () => {
      renameSync(source, resolve(setup.paths.ticketDir, 'held-original-during-compare'))
      writeFileSync(source, replacement)
    }

    const result = await discardManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'replacement-during-compare')
    const retryPath = result.quarantinePaths?.['README.md']
    expect(retryPath).toContain(`${destination}.attempt-`)
    expect(readFileSync(destination)).toEqual(original)
    expect(readFileSync(retryPath!)).toEqual(replacement)
  })

  it('reverts an explicitly audited committed drift path instead of accepting a changed HEAD silently', async () => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)

    writeFileSync(resolve(setup.paths.worktreePath, 'app-runtime.txt'), 'committed application residue\n')
    git(setup.paths.worktreePath, 'add', 'app-runtime.txt')
    git(
      setup.paths.worktreePath,
      '-c', 'user.name=Test',
      '-c', 'user.email=test@example.com',
      'commit', '--no-verify', '-m', 'manual application drift',
    )

    await expect(discardManualQaWorkspaceDrift(setup.ticket.id, 1, [], 'empty-discard'))
      .rejects.toThrow(/resolve every audited file/)
    await discardManualQaWorkspaceDrift(setup.ticket.id, 1, ['app-runtime.txt'], 'committed-discard')
    expect(existsSync(resolve(setup.paths.worktreePath, 'app-runtime.txt'))).toBe(false)
    expect(captureFinalTestDirtyFiles(setup.paths.worktreePath).map(file => file.path)).toEqual(['final-test.tmp'])
  })

  it('rejects an escaping quarantine link before copying or discarding drift', async () => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const source = resolve(setup.paths.worktreePath, 'README.md')
    writeFileSync(source, '# Keep this drift\n')
    const outside = resolve(setup.paths.worktreePath, 'quarantine-outside')
    mkdirSync(outside)
    mkdirSync(resolve(setup.paths.ticketDir, 'manual-qa/v1'), { recursive: true })
    symlinkSync(outside, resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine'), process.platform === 'win32' ? 'junction' : 'dir')

    await expect(discardManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'unsafe-quarantine'))
      .rejects.toThrow('Manual QA path escapes its contained root')
    expect(readFileSync(source, 'utf8')).toBe('# Keep this drift\n')
    expect(existsSync(resolve(outside, 'README.md'))).toBe(false)
  })

  it('quarantines outward and dangling links without following or losing their targets', async () => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const outward = resolve(setup.paths.worktreePath, 'qa-outward-link')
    const dangling = resolve(setup.paths.worktreePath, 'qa-dangling-link')
    const outside = resolve(setup.paths.worktreePath, '..', '..', 'outside-qa-target.txt')
    writeFileSync(outside, 'private target\n')
    symlinkSync(outside, outward)
    symlinkSync(resolve(setup.paths.worktreePath, 'missing-qa-target.txt'), dangling)

    const result = await discardManualQaWorkspaceDrift(
      setup.ticket.id,
      1,
      ['qa-outward-link', 'qa-dangling-link'],
      'discard-links',
    )

    expect(result.files).toEqual(['qa-outward-link', 'qa-dangling-link'])
    for (const name of ['qa-outward-link', 'qa-dangling-link']) {
      const quarantined = resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine', name)
      expect(lstatSync(quarantined).isSymbolicLink()).toBe(true)
      expect(readlinkSync(quarantined)).toBe(name === 'qa-outward-link' ? outside : resolve(setup.paths.worktreePath, 'missing-qa-target.txt'))
      expect(existsSync(resolve(setup.paths.worktreePath, name))).toBe(false)
    }
    expect(readFileSync(outside, 'utf8')).toBe('private target\n')
  })

  it('rejects a quarantine link into other ticket artifacts before overwriting or discarding drift', async () => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const source = resolve(setup.paths.worktreePath, 'README.md')
    writeFileSync(source, '# Keep this drift\n')
    const protectedArtifacts = resolve(setup.paths.ticketDir, 'protected-artifacts')
    mkdirSync(protectedArtifacts)
    writeFileSync(resolve(protectedArtifacts, 'README.md'), 'original artifact')
    mkdirSync(resolve(setup.paths.ticketDir, 'manual-qa/v1'), { recursive: true })
    symlinkSync(protectedArtifacts, resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine'), process.platform === 'win32' ? 'junction' : 'dir')

    await expect(discardManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'redirected-quarantine'))
      .rejects.toThrow('quarantine path redirects')
    expect(readFileSync(source, 'utf8')).toBe('# Keep this drift\n')
    expect(readFileSync(resolve(protectedArtifacts, 'README.md'), 'utf8')).toBe('original artifact')
  })

  it('keeps an existing final quarantine symlink and writes a retry copy', async () => {
    const setup = await prepareFixture()
    await prepareManualQaCheckpoint(setup.ticket.id, 1)
    const source = resolve(setup.paths.worktreePath, 'README.md')
    const protectedTarget = resolve(setup.paths.ticketDir, 'quarantine-target.txt')
    const destination = resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine/README.md')
    writeFileSync(source, '# Keep this drift\n')
    writeFileSync(protectedTarget, 'protected target\n')
    mkdirSync(resolve(setup.paths.ticketDir, 'manual-qa/v1/quarantine'), { recursive: true })
    symlinkSync(protectedTarget, destination)

    const result = await discardManualQaWorkspaceDrift(setup.ticket.id, 1, ['README.md'], 'symlink-retry')
    const retryPath = result.quarantinePaths?.['README.md']

    expect(retryPath).toContain(`${destination}.attempt-`)
    expect(lstatSync(destination).isSymbolicLink()).toBe(true)
    expect(readFileSync(protectedTarget, 'utf8')).toBe('protected target\n')
    expect(readFileSync(retryPath!, 'utf8')).toBe('# Keep this drift\n')
  })

  it('rejects escaped baseline storage before committing the candidate', async () => {
    const setup = await prepareFixture()
    const outside = resolve(setup.paths.worktreePath, 'outside-receipts')
    mkdirSync(outside)
    symlinkSync(outside, resolve(setup.paths.ticketDir, 'manual-qa'), process.platform === 'win32' ? 'junction' : 'dir')
    const head = git(setup.paths.worktreePath, 'rev-parse', 'HEAD')

    await expect(prepareManualQaCheckpoint(setup.ticket.id, 1)).rejects.toThrow('Manual QA path escapes its contained root')
    expect(git(setup.paths.worktreePath, 'rev-parse', 'HEAD')).toBe(head)
    expect(existsSync(resolve(outside, 'workspace-baseline-v1.json'))).toBe(false)
  })

  it('rejects a linked baseline file before reading it or committing the candidate', async () => {
    const setup = await prepareFixture()
    const outside = resolve(setup.paths.worktreePath, 'outside-baseline')
    mkdirSync(outside)
    mkdirSync(resolve(setup.paths.ticketDir, 'manual-qa'))
    symlinkSync(outside, resolve(setup.paths.ticketDir, 'manual-qa/workspace-baseline-v1.json'), process.platform === 'win32' ? 'junction' : 'dir')
    const head = git(setup.paths.worktreePath, 'rev-parse', 'HEAD')

    await expect(prepareManualQaCheckpoint(setup.ticket.id, 1)).rejects.toThrow('Manual QA path escapes its contained root')
    expect(git(setup.paths.worktreePath, 'rev-parse', 'HEAD')).toBe(head)
  })
})
