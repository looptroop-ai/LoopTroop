import { ensureNoTrackedWorktreeChanges, ensureNoUntrackedPathsClobberedBy, ensureNoUntrackedPathsOverwrittenBy } from '../../git/github'
import { batchPaths, literalPathspec, REPO_SCOPE_PATHSPECS } from '../../git/pathspecs'
import { resolveBaseBranchRef } from '../../git/repository'
import { readWorktreeGitHookPolicy, shouldBypassGitHooks } from '../../git/hookPolicy'
import { uniqueRepoScopedPaths } from '../../git/repoScopedPath'
import { parseGitPathListZ } from '../../git/statusPorcelain'
import { runGit, runGitMutationOrThrow } from '../../git/runCommand'
import { getErrorMessage } from '@shared/typeGuards'
import { hasPendingOpencodeStepsRestore, isRootOpencodeConfigPath } from '../execution/opencodeStepsConfig'
import { filterIndexedFiles, filterStageableFiles, stageFiles } from '../execution/gitOps'
import { join } from 'node:path'

/**
 * Where a rewrite records the head it is about to leave.
 *
 * Both functions below move the branch to the merge base and commit on top of
 * it. If the process ends in between, the ticket's work is reachable only
 * through this ref. The name states which operation wrote it and the merge base
 * it moved to, so a ref that does not describe the current state is never used.
 * `refs/worktree/` belongs to one worktree and disappears with it.
 */
const PRE_REWRITE_REF_ROOT = 'refs/worktree/looptroop'
type RewriteOperation = 'squash' | 'filter'

function preRewriteRef(operation: RewriteOperation, mergeBase: string): string {
  return `${PRE_REWRITE_REF_ROOT}/${operation}/${mergeBase}`
}

/**
 * Puts the branch back where an interrupted rewrite found it, and drops every
 * record that does not match.
 *
 * Call it before anything reads or changes the worktree: until then HEAD is the
 * merge base and the ticket's work looks as if it never happened.
 */
export async function recoverInterruptedRewrite(worktreePath: string): Promise<boolean> {
  const runGit = (args: string[]) => runSquashGit(worktreePath, args)
  const refs = (await runGit(['for-each-ref', '--format=%(refname)', `${PRE_REWRITE_REF_ROOT}/`])).split('\n').filter(Boolean)
  if (refs.length === 0) return false

  // Either one: a ticket can come back to the squash after its filter was cut short. The filter runs last.
  const head = await runGit(['rev-parse', 'HEAD'])
  const operation = (['filter', 'squash'] as const).find((candidate) => refs.includes(preRewriteRef(candidate, head)))
  if (operation) {
    // The squash never touched the files, so only the branch and index go back.
    // The filter emptied them: `--keep` brings them back and refuses, changing
    // nothing, if that would overwrite an edit made since.
    await runGit(['reset', operation === 'squash' ? '--mixed' : '--keep', preRewriteRef(operation, head)])
  }
  for (const ref of refs) await runGit(['update-ref', '-d', ref])
  return operation !== undefined
}

/**
 * The one runner for this file.
 *
 * There used to be three private copies, none of which set `maxBuffer`, so a
 * diff large enough to succeed in the execution phase truncated here.
 */
const GIT_MUTATION_COMMANDS = new Set(['add', 'checkout', 'commit', 'merge', 'reset', 'rm'])

async function runSquashGit(worktreePath: string, args: string[]): Promise<string> {
  if (args.some((arg) => GIT_MUTATION_COMMANDS.has(arg))) {
    return runGitMutationOrThrow(worktreePath, args, args.includes('-z') ? { trimOutput: false } : undefined)
  }
  const result = await runGit(worktreePath, args, args.includes('-z') ? { trimOutput: false } : undefined)
  if (!result.ok) throw new Error(result.errorDetail)
  return result.stdout
}

export interface SquashResult {
  success: boolean
  noChanges?: boolean
  message: string
  commitHash?: string
  mergeBase?: string
  preSquashHead?: string
  commitCount?: number
}

const GIT_ADD_BATCH_SIZE = 100

function uniqueCandidatePaths(worktreePath: string, files: readonly string[]): string[] {
  // Explicit candidate paths are later handed to `git add`/`checkout -f`; do
  // not let a symlinked ancestor redirect one outside this worktree.
  return uniqueRepoScopedPaths(files, worktreePath)
}

function parsePathList(output: string): string[] {
  return parseGitPathListZ(output)
}

function parseNameStatus(output: string): Array<{ status: string; path: string }> {
  const fields = parseGitPathListZ(output)
  const entries: Array<{ status: string; path: string }> = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index] ?? ''
    const path = fields[index + 1] ?? ''
    if (status && path) entries.push({ status, path })
  }
  return entries
}

function excludePendingOpencodeConfig(worktreePath: string, files: readonly string[]): string[] {
  const ticketDir = join(worktreePath, '.ticket')
  if (!hasPendingOpencodeStepsRestore(ticketDir, worktreePath)) return [...files]
  return files.filter((file) => !isRootOpencodeConfigPath(file, worktreePath))
}

/** A leftover record is harmless: it no longer matches HEAD, and the next run removes it. */
async function forgetPreRewriteHead(worktreePath: string, ref: string): Promise<void> {
  await runGit(worktreePath, ['update-ref', '-d', ref])
}

/** The given paths that the index, the merge base and every commit since it have never held. */
export async function filterUnknownFiles(worktreePath: string, files: string[], mergeBase: string): Promise<string[]> {
  const known = new Set(filterIndexedFiles(worktreePath, files))
  for (let index = 0; index < files.length; index += GIT_ADD_BATCH_SIZE) {
    const batch = files.slice(index, index + GIT_ADD_BATCH_SIZE).map(literalPathspec)
    const touched = await runSquashGit(worktreePath, [
      'log', '--no-show-signature', '-m', '--format=', '--name-only', '--no-renames', '-z', `${mergeBase}..HEAD`, '--', ...batch,
    ])
    const inBase = await runSquashGit(worktreePath, ['ls-tree', '-r', '--name-only', '-z', mergeBase, '--', ...batch])
    for (const file of [...parsePathList(touched), ...parsePathList(inBase)]) known.add(file)
  }
  return files.filter((file) => !known.has(file))
}

export async function prepareSquashCandidate(
  worktreePath: string,
  baseBranch: string,
  ticketTitle: string,
  ticketId: string,
  extraFilesToStage: string[] = [],
): Promise<SquashResult> {
  let preSquashHead: string | undefined
  let resetForSquash = false
  let recordRef: string | undefined
  const runGit = (args: string[]) => runSquashGit(worktreePath, args)

  try {
    await recoverInterruptedRewrite(worktreePath)
    const baseBranchRef = resolveBaseBranchRef(worktreePath, baseBranch)
    preSquashHead = await runGit(['rev-parse', 'HEAD'])
    const mergeBase = await runGit(['merge-base', 'HEAD', baseBranchRef])
    const commitCount = Number(await runGit(['rev-list', '--count', `${mergeBase}..HEAD`]))
    const committedCandidateFiles = uniqueCandidatePaths(worktreePath, parsePathList(await runGit([
      'diff',
      '--name-only',
      '-z',
      '--no-renames',
      `${mergeBase}..${preSquashHead}`,
      '--',
      ...REPO_SCOPE_PATHSPECS,
    ])))
    const explicitFiles = uniqueCandidatePaths(worktreePath, extraFilesToStage)
    const candidateFiles = excludePendingOpencodeConfig(worktreePath, uniqueCandidatePaths(worktreePath, [
      ...committedCandidateFiles,
      ...explicitFiles,
    ]))

    if (candidateFiles.length === 0) {
      ensureNoTrackedWorktreeChanges(worktreePath, 'no-change integration')
      return {
        success: true,
        noChanges: true,
        message: 'No candidate changes were available to squash',
        mergeBase,
        preSquashHead,
        commitCount,
      }
    }

    // An explicit path that never existed must fail. One the ticket itself
    // removed again has nothing left to stage; asked before the reset, while
    // the index still knows about files that were only ever staged.
    const committed = new Set(committedCandidateFiles)
    const explicitOnly = candidateFiles.filter((file) => !committed.has(file))
    const present = new Set(filterStageableFiles(worktreePath, explicitOnly))
    const absent = explicitOnly.filter((file) => !present.has(file))
    const unknown = await filterUnknownFiles(worktreePath, absent, mergeBase)
    if (unknown.length > 0) throw new Error(`Selected files do not exist: ${unknown.join(', ')}`)

    if (preSquashHead !== mergeBase) {
      const ref = preRewriteRef('squash', mergeBase)
      await runGit(['update-ref', ref, preSquashHead])
      recordRef = ref
    }
    // Set first: a reset that was stopped halfway has to be undone too.
    resetForSquash = true
    await runGit(['reset', '--mixed', mergeBase])
    // Start from what the ticket committed: `git add` alone cannot bring back an
    // executable bit (core.fileMode=false) or a case-only rename (core.ignoreCase=true).
    for (const batch of batchPaths(candidateFiles.filter((file) => committed.has(file)))) {
      await runGit(['reset', '-q', preSquashHead, '--', ...batch.map(literalPathspec)])
    }

    // Candidate paths are explicit, validated delivery decisions. `-f`
    // lets an explicitly declared permanent artifact override a repository
    // ignore rule without sweeping any other ignored/local files.
    await stageFiles(worktreePath, candidateFiles, ['-v', '-f', '-A'])

    const stagedChanges = parsePathList(await runGit(['diff', '--cached', '--name-only', '-z', '--', ...REPO_SCOPE_PATHSPECS]))
    if (stagedChanges.length === 0) {
      await runGit(['reset', '--mixed', preSquashHead])
      resetForSquash = false
      ensureNoTrackedWorktreeChanges(worktreePath, 'no-change integration')
      return {
        success: true,
        noChanges: true,
        message: 'No candidate changes were available to squash',
        mergeBase,
        preSquashHead,
        commitCount,
      }
    }

    await runGit([
      '-c',
      'user.name=LoopTroop',
      '-c',
      'user.email=looptroop@local',
      'commit',
      ...(shouldBypassGitHooks(readWorktreeGitHookPolicy(worktreePath)) ? ['--no-verify'] : []),
      '-m',
      `${ticketId}: ${ticketTitle}`,
    ])
    const commitHash = await runGit(['rev-parse', 'HEAD'])
    resetForSquash = false
    return {
      success: true,
      message: `Prepared candidate commit ${commitHash} from ${commitCount} commit(s) on ${ticketId}`,
      commitHash,
      mergeBase,
      preSquashHead,
      commitCount,
    }
  } catch (error) {
    if (resetForSquash && preSquashHead) {
      try {
        await runGit(['reset', '--mixed', preSquashHead])
        resetForSquash = false
      } catch {
        // Preserve the original error; caller-level recovery records the failure context.
      }
    }
    return {
      success: false,
      message: getErrorMessage(error),
    }
  } finally {
    if (recordRef && !resetForSquash) await forgetPreRewriteHead(worktreePath, recordRef)
  }
}

export async function rewriteCandidateCommitWithFiles(
  worktreePath: string,
  mergeBase: string,
  candidateCommitSha: string,
  ticketTitle: string,
  ticketId: string,
  includedFiles: string[],
): Promise<SquashResult> {
  let preRewriteHead: string | undefined
  let resetForRewrite = false
  let recordRef: string | undefined
  const runGit = (args: string[]) => runSquashGit(worktreePath, args)

  try {
    await recoverInterruptedRewrite(worktreePath)
    preRewriteHead = await runGit(['rev-parse', 'HEAD'])
    const candidateFiles = excludePendingOpencodeConfig(worktreePath, uniqueCandidatePaths(worktreePath, includedFiles))

    if (candidateFiles.length === 0) {
      return {
        success: false,
        message: 'Candidate file audit did not leave any files to include',
        mergeBase,
        preSquashHead: preRewriteHead,
      }
    }

    const statuses = new Map(parseNameStatus(await runGit([
      'diff',
      '--name-status',
      '--no-renames',
      '-z',
      `${mergeBase}..${candidateCommitSha}`,
      '--',
      ...REPO_SCOPE_PATHSPECS,
    ])).map((entry) => [entry.path, entry.status]))
    const includedChangedFiles = candidateFiles.filter((file) => statuses.has(file))

    if (includedChangedFiles.length === 0) {
      return {
        success: false,
        message: 'Candidate file audit did not include any changed files',
        mergeBase,
        preSquashHead: preRewriteHead,
      }
    }

    const deletedFiles = includedChangedFiles.filter((file) => statuses.get(file) === 'D')
    const presentFiles = includedChangedFiles.filter((file) => statuses.get(file) !== 'D')

    // The rewrite starts by discarding everything back to the merge base, so
    // tracked uncommitted work is about to be destroyed. Failing first sends
    // the caller down its git-recovery receipt path, which records what was in
    // the way.
    //
    // Tracked changes only: `reset --hard` does not remove untracked files, and
    // the earlier phases deliberately leave untracked local-only output on
    // disk. Refusing on that would block delivery over files this step cannot
    // harm.
    ensureNoTrackedWorktreeChanges(worktreePath, 'the candidate rewrite')
    // The exception, and the reason the relaxation above is not the whole
    // check: where the merge base tracks a path, the reset writes its content
    // over whatever untracked file is sitting there.
    ensureNoUntrackedPathsClobberedBy(worktreePath, mergeBase, 'the candidate rewrite')
    // The reset is only half of what this writes: the checkouts below restore
    // every file the candidate *adds*, and `git checkout <sha> -- <path>`
    // replaces an untracked file just as silently. Asked here, before the reset
    // moves HEAD, because "does HEAD track this?" is what separates a file the
    // rewrite is meant to write from local-only output standing in its way.
    ensureNoUntrackedPathsOverwrittenBy(worktreePath, presentFiles, 'the candidate rewrite')

    if (preRewriteHead !== mergeBase) {
      const ref = preRewriteRef('filter', mergeBase)
      await runGit(['update-ref', ref, preRewriteHead])
      recordRef = ref
    }
    // Set first: a reset that was stopped halfway has to be undone too.
    resetForRewrite = true
    await runGit(['reset', '--hard', mergeBase])

    // Deletions first: a deleted file may stand where a directory has to go, or the reverse.
    for (let index = 0; index < deletedFiles.length; index += GIT_ADD_BATCH_SIZE) {
      const batch = deletedFiles.slice(index, index + GIT_ADD_BATCH_SIZE)
      await runGit(['rm', '-f', '--ignore-unmatch', '--', ...batch.map(literalPathspec)])
    }
    for (let index = 0; index < presentFiles.length; index += GIT_ADD_BATCH_SIZE) {
      const batch = presentFiles.slice(index, index + GIT_ADD_BATCH_SIZE)
      await runGit(['checkout', candidateCommitSha, '--', ...batch.map(literalPathspec)])
    }

    const stagedChanges = parsePathList(await runGit(['diff', '--cached', '--name-only', '-z', '--', ...REPO_SCOPE_PATHSPECS]))
    if (stagedChanges.length === 0) {
      await runGit(['reset', '--hard', preRewriteHead])
      resetForRewrite = false
      return {
        success: false,
        message: 'No candidate changes were available after file audit filtering',
        mergeBase,
        preSquashHead: preRewriteHead,
      }
    }

    await runGit([
      '-c',
      'user.name=LoopTroop',
      '-c',
      'user.email=looptroop@local',
      'commit',
      ...(shouldBypassGitHooks(readWorktreeGitHookPolicy(worktreePath)) ? ['--no-verify'] : []),
      '-m',
      `${ticketId}: ${ticketTitle}`,
    ])
    const commitHash = await runGit(['rev-parse', 'HEAD'])
    resetForRewrite = false
    return {
      success: true,
      message: `Prepared filtered candidate commit ${commitHash} from ${candidateCommitSha}`,
      commitHash,
      mergeBase,
      preSquashHead: preRewriteHead,
      commitCount: 1,
    }
  } catch (error) {
    if (resetForRewrite && preRewriteHead) {
      try {
        await runGit(['reset', '--hard', preRewriteHead])
        resetForRewrite = false
      } catch {
        // Preserve the original error; caller-level recovery records the failure context.
      }
    }
    return {
      success: false,
      message: getErrorMessage(error),
      mergeBase,
      preSquashHead: preRewriteHead,
    }
  } finally {
    if (recordRef && !resetForRewrite) await forgetPreRewriteHead(worktreePath, recordRef)
  }
}
