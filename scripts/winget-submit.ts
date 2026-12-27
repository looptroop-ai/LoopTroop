#!/usr/bin/env node
/**
 * Submits this version's WinGet manifests as a pull request into
 * `microsoft/winget-pkgs`.
 *
 *   node scripts/winget-submit.ts --version X.Y.Z --url https://…/looptroop-X.Y.Z-win-x64.zip --sha256 …
 *
 * Unlike Homebrew, Scoop and Chocolatey, this is not a write we control. It is
 * a pull request into a repository Microsoft owns, reviewed by people on their
 * schedule — so this reports a submission and never waits for an outcome, the
 * same bargain the Chocolatey job makes with moderation.
 *
 * ## Retry-safe by construction
 *
 * A re-run of a release must not open a second pull request for the same
 * version — and must be able to *correct* the one that is open, which is a
 * different thing. So this finds the open pull request for this version,
 * re-renders the manifests, and pushes them to the same branch when they differ,
 * leaving it alone when they do not. Walking away on sight of an open pull
 * request, which is what this did first, made every correction to a submitted
 * manifest unreachable: the `Architecture: neutral` error was found while
 * #417030 was open and there was no way to deliver the fix.
 *
 * The branch name is derived from the version, so a re-push updates that branch
 * rather than accumulating new ones.
 *
 * ## Why `git` and the API rather than wingetcreate
 *
 * `wingetcreate` builds manifests by inspecting an installer and interviewing
 * the user. Ours are rendered from the release manifest by the same code that
 * renders the other three descriptors, and that property — one place decides
 * what a version's bytes are — is worth more than the convenience. So this
 * pushes files we already have and opens the pull request itself.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  renderWingetManifests,
  WINGET_FORK,
  WINGET_IDENTIFIER,
  WINGET_UPSTREAM,
  windowsBinaryZipName,
  wingetManifestDir,
  wingetSubmissionBranch,
} from './package-manifests.ts'
import { checkDescriptorUrl } from './channel-state.ts'
import { resolveTrustedTool } from './trusted-tool.ts'
import { ArgumentError, parseArgs, requireNoPositional } from './cli-args.ts'

// From the module that renders the manifests, so the repository this submits
// to, the fork it pushes through and the branch it uses are stated once. The
// published smoke reads the same branch name to ask upstream what became of a
// submission, and a rename here alone would leave it asking about nothing.
const UPSTREAM = WINGET_UPSTREAM
const FORK = WINGET_FORK

function fail(message: string, ...detail: string[]): never {
  process.stderr.write(`::error::${message}\n`)
  for (const line of detail) process.stderr.write(`  ${line}\n`)
  process.exit(1)
}

function log(message: string): void {
  process.stdout.write(`${message}\n`)
}

const USAGE = 'Usage: node scripts/winget-submit.ts --version X.Y.Z --url <url> --sha256 <hex>'

// The same shared parser the other release scripts use. This one opens a pull
// request against a repository we do not own, so a malformed invocation is not
// something to absorb quietly.
const args = (() => {
  try {
    const parsed = parseArgs(process.argv.slice(2), {
      version: 'value',
      url: 'value',
      sha256: 'value',
    })
    requireNoPositional(parsed)
    return parsed
  } catch (error) {
    if (!(error instanceof ArgumentError)) throw error
    fail(error.message, USAGE)
  }
})()

function flag(name: string): string {
  const value = args.value(name)
  if (value === null) fail(`--${name} is required.`, USAGE)
  return value
}

// `??` passes an empty string through, and an empty token makes `redact` split
// every diagnostic into single characters — so a set-but-empty secret would
// corrupt the message reporting it. Checked for emptiness, not just presence.
const suppliedToken = process.env.WINGET_TOKEN?.trim()
if (!suppliedToken) fail('WINGET_TOKEN is not set.')
const token = suppliedToken
const gitCredential = Buffer.from(`x-access-token:${token}`).toString('base64')
// Append like the daemon's Git helper: caller-supplied transport settings survive.
const inheritedConfigCount = Number(process.env.GIT_CONFIG_COUNT ?? '0')
if (!Number.isSafeInteger(inheritedConfigCount) || inheritedConfigCount < 0) fail('GIT_CONFIG_COUNT must be a non-negative integer.')
const gitAuth = {
  GIT_CONFIG_COUNT: String(inheritedConfigCount + 1),
  [`GIT_CONFIG_KEY_${inheritedConfigCount}`]: `http.https://github.com/${FORK}.git.extraHeader`,
  [`GIT_CONFIG_VALUE_${inheritedConfigCount}`]: `AUTHORIZATION: basic ${gitCredential}`,
}

/** Anything that would print the token, with the token taken out. */
function redact(text: string): string {
  return text.split(token).join('[redacted]').split(gitCredential).join('[redacted]')
}

/**
 * `gh` and `git`, resolved once each from a directory the runner owns.
 *
 * Each child gets only the credential it needs through its environment. Resolved
 * on first use and remembered, since `run` is called for both tools many times.
 */
const resolvedTools = new Map<string, string>()
function resolveTool(command: string): string {
  const cached = resolvedTools.get(command)
  if (cached !== undefined) return cached
  const resolved = resolveTrustedTool(command)
  if ('refusal' in resolved) fail(`Cannot run ${command} safely.`, resolved.refusal)
  resolvedTools.set(command, resolved.path)
  return resolved.path
}

/**
 * `GH_TOKEN` is set from `WINGET_TOKEN` for `gh`, because `gh` reads that name
 * and this job deliberately does not have the workflow's own token: the pull
 * request is opened against a repository we do not own, by a credential that
 * exists for exactly that purpose. Git gets only its per-invocation extraHeader;
 * ambient GitHub CLI tokens and the source publish token are removed from its
 * copied environment.
 */
function run(command: string, args: string[], options: { cwd?: string, allowFailure?: boolean, quiet: true, hint?: (detail: string) => string }): string | null
function run(command: string, args: string[], options?: { cwd?: string, allowFailure?: boolean, hint?: (detail: string) => string }): string
function run(command: string, args: string[], options: { cwd?: string, allowFailure?: boolean, quiet?: true, hint?: (detail: string) => string } = {}): string | null {
  try {
    const env = { ...process.env }
    delete env.GH_TOKEN
    delete env.GITHUB_TOKEN
    delete env.WINGET_TOKEN
    if (command === 'gh') env.GH_TOKEN = token
    if (command === 'git') Object.assign(env, gitAuth)
    return execFileSync(resolveTool(command), args, {
      cwd: options.cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    })
  } catch (error) {
    // `quiet` distinguishes "this failed" from "this produced nothing", which
    // matters for a probe whose whole answer is the exit code.
    if (options.quiet === true) return null
    if (options.allowFailure === true) return ''
    const detail = error instanceof Error && 'stderr' in error ? String((error as { stderr?: unknown }).stderr ?? '') : ''
    // `hint` turns a diagnostic somebody has to interpret into one that says
    // what to do. The push is the one that needs it: its refusal names a
    // workflow file and a missing scope, and neither points at the fix.
    // Git diagnostics may include the encoded authorization header.
    fail(`${command} ${redact(args.join(' '))} failed.`, redact(detail), options.hint?.(detail) ?? '')
  }
}

const version = flag('version')
// Checked before it is used, rather than where it is rendered. This value
// reaches `mkdirSync` and a branch name several steps before
// `renderWingetManifests` inspects it, and a path is the wrong place to find
// out that an argument was not a version.
if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc\.[1-9]\d*)?$/.test(version)) {
  fail(`--version must be a release version, got "${version}".`, USAGE)
}
/** `manifests/l/LoopTroopAI/LoopTroop` — the package, without the version. */
const identifierDir = wingetManifestDir(version).replace(/\/[^/]+$/, '')
const url = flag('url')
const sha256 = flag('sha256')

// Same guard as `channel-push.ts`, with WinGet's own asset: its portable
// installer takes the standalone Windows zip, not the bundle the other
// channels install. A hand-run with placeholder values published a 404 to the
// Scoop bucket on 2026-09-14, and nothing about that was specific to Scoop —
// here it would reach a manifest submitted to Microsoft.
const badUrl = checkDescriptorUrl(url, version, windowsBinaryZipName(version.replace(/^v/, '')))
if (badUrl !== null) fail(`Refusing to submit ${version} to WinGet.`, badUrl, 'Nothing was changed.')

const branch = wingetSubmissionBranch(version)
const work = mkdtempSync(join(tmpdir(), 'looptroop-winget-submit-'))
/** Set once there is nothing further to do, so the `finally` still runs. */
let done = false

try {
  // Already open? A release re-run must reconcile rather than duplicate — and
  // reconcile means *bring it up to date*, not walk away. Exiting here on sight
  // of an open pull request was wrong: it made every correction to a submitted
  // manifest unreachable. The `Architecture: neutral` mistake was found while
  // #417030 was open, and there was no way to push the fix to it.
  //
  // The probe must not fail open. With `allowFailure` it returned an empty
  // string for an auth failure, a rate limit or a network error, which parsed
  // as an empty list and read as "no pull request is open" — after which this
  // pushes a branch and opens a *second* pull request in a repository we do not
  // own, against a queue somebody else has to clean up. `quiet` separates "this
  // failed" from "this found nothing", which is the whole answer here.
  const listed = run('gh', [
    'pr', 'list', '--repo', UPSTREAM, '--state', 'open',
    '--head', `${FORK.split('/')[0]}:${branch}`, '--json', 'number,url',
  ], { quiet: true })
  if (listed === null) {
    fail(
      `Could not ask ${UPSTREAM} whether a pull request for ${version} is already open.`,
      'Submitting without that answer risks opening a second one. Nothing was pushed.',
    )
  }

  let existing: { number: number, url: string }[]
  try {
    existing = JSON.parse(listed.trim() || '[]') as { number: number, url: string }[]
  } catch {
    fail(`gh listed open pull requests as something that is not JSON: ${listed.trim().slice(0, 200)}`)
  }

  const open = existing[0] ?? null
  if (open !== null) log(`A pull request for ${version} is already open: ${open.url}`)

  // The fork's default branch has to carry what upstream carries before a
  // branch built on `upstream/master` can be pushed to it.
  //
  // GitHub refuses a push that *introduces* a workflow file when the credential
  // has no `workflow` scope, and every file upstream has added since the fork
  // was last synced counts as introduced. Five weeks after this fork was
  // created, upstream added `.github/workflows/domain-validation-assist.lock.yml`,
  // and an otherwise correct submission was rejected:
  //
  //   ! [remote rejected] looptroop-<version> -> looptroop-<version> (refusing
  //     to allow a Personal Access Token to create or update workflow
  //     `.github/workflows/domain-validation-assist.lock.yml` without
  //     `workflow` scope)
  //
  // Nothing about the submission was wrong; the fork was just 18,821 commits
  // behind. Syncing first means those files already exist in the fork and the
  // push introduces nothing but the manifests. It happens server-side, so it
  // costs one request rather than a second clone of a repository this size.
  //
  // `--force` because this fork exists only to carry submissions: its `master`
  // has no work of its own to protect, and a sync refuses a non-fast-forward
  // without it. `--source` states the parent rather than letting the API infer
  // it.
  //
  // Not fatal, and deliberately so. An up-to-date fork exits 0, so a failure
  // here is a real one — but it stops the release only if upstream has added a
  // workflow file since, and the push a moment later gives that answer
  // definitively. Failing early would turn a sync outage into a failed release
  // that would otherwise have succeeded.
  //
  // It is also not a cure on its own: `gh repo sync` merges upstream through
  // the API, and the CLI maps that API's refusal onto the same missing scope
  // (`Upstream commits contain workflow changes, which require the `workflow`
  // scope`). A credential that cannot push workflow files cannot merge them
  // either, which is why the push failure below names the scope as the fix.
  // What this credential can do, before two minutes are spent cloning.
  //
  // A classic token states its scopes in a response header, and `workflow` is
  // the one this job cannot do without for long: GitHub refuses both a push
  // and an API merge that introduces a workflow file without it, and upstream
  // adds workflow files. A fine-grained token sends no such header — there the
  // equivalent is the repository permission "Workflows: Read and write" — so
  // an absent header is not an answer and is left alone.
  //
  // A warning rather than a failure. The scope is only *needed* when upstream
  // has added a workflow file since the fork was last synced, and failing a
  // release that would have published fine is the worse error. The push says
  // the same thing fatally on the day it matters; this says it early, on every
  // release, so nobody discovers it then.
  const identity = run('gh', ['api', '-i', '/user'], { quiet: true })
  const scopes = /^x-oauth-scopes:(.*)$/im.exec(identity ?? '')?.[1]
  if (scopes !== undefined && !scopes.split(',').map((scope) => scope.trim()).includes('workflow')) {
    process.stdout.write('::warning::WINGET_TOKEN has no `workflow` scope, so it cannot carry an upstream workflow change into the fork.\n')
    log(`  Its scopes are: ${scopes.trim() || '(none)'}. Add \`workflow\` before upstream adds a workflow file.`)
  }

  log(`Syncing ${FORK} with ${UPSTREAM}...`)
  if (run('gh', ['repo', 'sync', FORK, '--source', UPSTREAM, '--branch', 'master', '--force'], { quiet: true }) === null) {
    process.stdout.write(`::warning::Could not sync ${FORK} with ${UPSTREAM}.\n`)
    log('  Continuing: the push needs the sync only when upstream has added workflow files since.')
  }

  // A shallow, blobless, sparse clone of the fork's default branch. The
  // repository is enormous — hundreds of thousands of files for a directory of
  // three small ones, and a full checkout spent minutes writing and then
  // deleting them.
  log(`Cloning ${FORK} (shallow, sparse)...`)
  const repo = join(work, 'winget-pkgs')
  run('git', ['clone', '--depth', '1', '--filter=blob:none', '--no-checkout', `https://github.com/${FORK}.git`, repo])
  run('git', ['sparse-checkout', 'set', identifierDir], { cwd: repo })

  // Reset onto upstream so the fork being stale cannot carry unrelated changes
  // into the pull request.
  run('git', ['remote', 'add', 'upstream', `https://github.com/${UPSTREAM}.git`], { cwd: repo })
  run('git', ['fetch', '--depth', '1', '--filter=blob:none', 'upstream', 'master'], { cwd: repo })
  run('git', ['checkout', '-B', branch, 'upstream/master'], { cwd: repo })

  const directory = join(repo, wingetManifestDir(version))
  mkdirSync(directory, { recursive: true })
  for (const [name, contents] of Object.entries(renderWingetManifests({ version, url, sha256 }))) {
    writeFileSync(join(directory, name), contents)
  }
  log(`Wrote ${wingetManifestDir(version)}`)

  /**
   * `New package:` for the first submission of an identifier, `New version:`
   * afterwards.
   *
   * The convention is upstream's, and their own labeller applies `New-Package`
   * regardless of what we call it — which is how the mismatch showed up on
   * #417030, titled `New version:` for a package that did not exist yet.
   * Decided by asking whether the manifest directory exists on `upstream/master`
   * rather than by remembering, so this is right on the first release and every
   * one after it.
   */
  const alreadyPublished = run('git', ['cat-file', '-e', `upstream/master:${identifierDir}`], {
    cwd: repo,
    quiet: true,
  }) !== null
  const title = `${alreadyPublished ? 'New version' : 'New package'}: ${WINGET_IDENTIFIER} version ${version}`

  run('git', ['config', 'user.name', 'looptroop-ai'], { cwd: repo })
  run('git', ['config', 'user.email', 'noreply@looptroop.ovh'], { cwd: repo })
  run('git', ['add', wingetManifestDir(version)], { cwd: repo })

  // Against the branch the open pull request is *actually* built on, not against
  // `upstream/master` — this working tree was just reset onto master, where these
  // files do not exist yet, so a staged diff there always reports a change and
  // would never detect a no-op.
  // Fetched into a remote-tracking ref by an explicit refspec, not by name.
  // `--depth 1` clones single-branch, so `remote.origin.fetch` covers only
  // `master` and a plain `git fetch origin <branch>` writes `FETCH_HEAD` and
  // nothing else. Everything downstream then breaks quietly: `git diff
  // origin/<branch>` cannot resolve the ref, so the no-op check always reports
  // a change, and `--force-with-lease` has no lease to compare — git rejects
  // the push as `stale info`. Which means the one path this reconcile exists
  // for, correcting a submission that is already open, could not push at all.
  const tracking = `+refs/heads/${branch}:refs/remotes/origin/${branch}`
  const tracked = open !== null
    && run('git', ['fetch', '--depth', '1', 'origin', tracking], { cwd: repo, quiet: true }) !== null
  if (tracked) {
    const unchanged = run('git', [
      'diff', '--quiet', `origin/${branch}`, '--', wingetManifestDir(version),
    ], { cwd: repo, quiet: true }) !== null

    if (unchanged) {
      log('The open pull request already carries exactly these manifests. Nothing to do.')
      // Let `finally` remove the temporary clone on the no-op path too.
      done = true
    }
    if (!done) log('The manifests have changed; updating the pull request.')
  }

  // Already merged, with these exact bytes. Nothing is open, so the reconcile
  // path above never ran, and everything below would fail on a re-run: `git
  // commit` with nothing staged exits non-zero, and if the bytes did differ,
  // `gh pr create` would find no commits between the branches. This script is
  // documented as re-runnable, and a version whose pull request has merged is
  // the state a re-run is most likely to find.
  if (!done && open === null && alreadyPublished) {
    const published = run('git', [
      'diff', '--quiet', '--cached', 'upstream/master', '--', wingetManifestDir(version),
    ], { cwd: repo, quiet: true }) !== null

    if (published) {
      log(`${WINGET_IDENTIFIER} ${version} is already on upstream/master with these manifests. Nothing to do.`)
      done = true
    }
  }

  if (!done) {
    run('git', ['commit', '-m', title], { cwd: repo })
    // The lease names the value this run actually saw, rather than leaving git
    // to infer one. Its bare form asks the remote-tracking ref what to expect
    // and refuses the push as `stale info` when it cannot — which it cannot
    // here, because a branch checked out with `-B` from `upstream/master` has
    // no upstream configuration for git to follow back to `origin/<branch>`.
    // Reproduced against a real shallow clone: the bare form is rejected even
    // with the tracking ref fetched and its reflog in place, and the explicit
    // form pushes. Nothing is leased for a branch that does not exist upstream
    // yet, which is every first submission.
    const expected = tracked ? run('git', ['rev-parse', `origin/${branch}`], { cwd: repo }).trim() : ''
    run('git', [
      'push', expected === '' ? '--force-with-lease' : `--force-with-lease=${branch}:${expected}`, 'origin', branch,
    ], {
      cwd: repo,
      // The one refusal whose message names a file rather than a cause. It
      // means the branch carries a workflow file the fork does not have, which
      // is a stale fork, a failed sync, or a credential without the scope.
      hint: (detail) => (/without .?workflows?.? scope/i.test(detail)
        ? `This branch introduces a workflow file ${FORK} does not have. Sync the fork `
          + `(gh repo sync ${FORK} --source ${UPSTREAM} --branch master --force), and give `
          + 'WINGET_TOKEN the `workflow` scope. A credential without it can neither push nor merge one.'
        : ''),
    })
  }

  // An open pull request is updated by the push above; all that is left is to
  // make its title right, since a first submission that was opened as
  // `New version:` needs correcting in place.
  if (!done && open !== null) {
    run('gh', ['pr', 'edit', String(open.number), '--repo', UPSTREAM, '--title', title], { allowFailure: true })
    log(`\nUpdated ${open.url}`)
    log('Acceptance is a review queue, not a result. Nothing waits on it.')
    done = true
  }

  const pr = done ? null : run('gh', [
    'pr', 'create',
    '--repo', UPSTREAM,
    '--head', `${FORK.split('/')[0]}:${branch}`,
    '--base', 'master',
    '--title', title,
    '--body', [
      `Adds ${WINGET_IDENTIFIER} ${version}.`,
      '',
      'Manifests are generated from the release manifest by the same code that',
      'renders this project\'s Homebrew, Scoop and Chocolatey descriptors, so the',
      'installer URL and checksum come from one source of truth.',
      '',
      'The installer is a portable executable in a zip; it carries its own Node',
      'runtime, so Git and GitHub CLI are declared as dependencies.',
    ].join('\n'),
  ], { cwd: repo })?.trim()

  if (pr !== null) {
    log(`\nSubmitted: ${pr}`)
    log('Acceptance is a review queue, not a result. Nothing waits on it.')
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
