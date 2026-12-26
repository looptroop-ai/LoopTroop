import { execFile, type ExecFileException } from 'node:child_process'
import { planProgramLaunch, resolveTrustedProgram, TRUSTED_EXECUTABLE_DIRS_ENV } from '../lib/executablePath'
import { existsSync, accessSync, constants } from 'node:fs'
import { dirname } from 'node:path'
import { resolveAppConfigDir } from '../lib/appConfigDir'
import { resolveSettings, getSettingsPath } from '../lib/appSettings'
import { resolveInstallInfo } from '../lib/installChannel'
import { summarizeUpdateStatus, type UpdateStatus } from '../lib/updateCheck'
import { getLatestToolVersions } from '../lib/toolVersions'
import { isDevStackRunning } from '../lib/devStack'
import { findFreePort, probePort } from '../lib/portProbe'
import { daemonOrigin, getDaemonStatePath, readDaemonStartFailure, readDaemonState, type DaemonState } from '../lib/daemonPaths'
import {
  isSupportedOpenCodeVersion,
  MINIMUM_OPENCODE_VERSION,
  OpenCodeConnectionError,
  probeOpenCodeConnection,
  type OpenCodeFailureKind,
} from '../opencode/connection'
import type { SchemaCompatibility } from '../db/schemaVersion'
import { bindsDaemonAddress, serveAddress } from '../opencode/supervisor'
import { getBackendHost } from '@shared/appConfig'
import { describeMoveReason, probeRecordedDaemon, type DaemonProbe } from './commands'
import { getErrorMessage } from '@shared/typeGuards'
import { formatNodeVersion, parseNodeVersion, satisfiesNodeFloor } from '@shared/nodeFloor'
import { NODE_FLOOR } from '../lib/nodeFloor'
import { NON_INTERACTIVE_GIT_ENV } from '../git/runCommand'
import { createChildEnvironment } from '../lib/childEnvironment'

type Status = 'ok' | 'warn' | 'fail'

/**
 * The version facts behind a schema check, for `--json` consumers.
 *
 * `detail` is prose aimed at a person and its wording is not a contract. A
 * script deciding whether to upgrade, or naming the file to move aside, gets
 * the numbers here instead of parsing a sentence.
 */
interface SchemaFacts {
  databasePath: string
  found: number
  expected: number
  /** Which database: `app database` or `project database`. */
  databaseLabel: string
  /** What to delete to start fresh, when the database is older than this build. */
  resetInstructions?: string
}

/**
 * The install facts behind the install check, for `--json` consumers.
 *
 * Same reasoning as `SchemaFacts`, learned the same way: the packaging smokes
 * used to read the channel and the upgrade command by parsing `detail`, so
 * rewording that sentence broke eight of them at once. A script asking "which
 * channel is this, and what upgrades it" reads these fields; `detail` is free to
 * be whatever reads best to a person.
 */
interface InstallFacts {
  channel: string
  upgradeCommand: string
  upgradeFirst?: string
  postUpgradeCommand?: string
  upgradeNote?: string
}

interface Check {
  /**
   * The stable identifier, and what `--json` reports.
   *
   * Scripts key on this — the repository's own install smoke asserts on
   * `install`, and users' scripts do the same — so it is an interface, not a
   * caption. Rename it and every consumer breaks silently. Use `label` to change
   * what a person reads.
   */
  name: string
  /** What the human-readable report prints instead of `name`, when they differ. */
  label?: string
  status: Status
  detail: string
  /**
   * Something is not installed at all, as opposed to installed and unhappy.
   *
   * Purely a display distinction: absent things print `✗` and degraded ones `!`,
   * because "gh is missing" and "gh is not signed in" are different problems and
   * a single `!` for both makes the list harder to scan. It does **not** change
   * `status`, so which checks fail — and therefore doctor's exit code, which
   * scripts gate on — is exactly what it was.
   */
  missing?: boolean
  /**
   * An extra line printed under the detail, whatever the status.
   *
   * `remedy` appears only when something is wrong, which is right for a fix but
   * wrong for a fact that is useful precisely when everything is fine — the
   * upgrade command being the case in point.
   */
  note?: string
  /** Shown only when the check is not ok. */
  remedy?: string
  /** Present on the schema checks only. */
  schema?: SchemaFacts
  /** Present on the install check only. */
  install?: InstallFacts
  /** Present on the Node check for machine-readable embedded-runtime probes. */
  node?: { version: string }
}

const REQUIRED_NODE_LABEL = formatNodeVersion(NODE_FLOOR)

/**
 * Bold, but only on a terminal.
 *
 * `doctor` output is piped into files and issues at least as often as it is read
 * live, and escape codes in a pasted log are worse than no emphasis.
 */
function bold(text: string): string {
  return process.stdout.isTTY === true ? `[1m${text}[22m` : text
}

/**
 * "1.2.3 (latest 1.2.4)" — always both, with the current version emphasised when
 * it is behind.
 *
 * Shown even when the two match, because "you are on the newest" is the answer
 * to the question being asked, and a line that omits it leaves the reader unsure
 * whether the check ran at all. The emphasis, not the presence of the number,
 * is what marks the ones worth acting on.
 */
function withLatest(current: string, latest: string | null): string {
  if (latest === null || latest === '') return `${current} (latest unknown)`
  const behind = current.replace(/^v/, '') !== latest.replace(/^v/, '')
  return `${behind ? bold(current) : current} (latest ${latest})`
}

/** Pulls `1.2.3` out of `git version 2.47.3` or `gh version 2.97.0 (2026-07-31)`. */
function versionIn(text: string): string | null {
  return /(\d+\.\d+\.\d+)/.exec(text)?.[1] ?? null
}

/** Enough for a local binary to print its version and exit. */
const PROBE_TIMEOUT_MS = 5_000
/** Longer, for the one probe that reaches the network before it answers. */
const NETWORK_PROBE_TIMEOUT_MS = 10_000

function installHint(tool: string): string {
  switch (process.platform) {
    case 'darwin': return `brew install ${tool}`
    case 'win32': return `winget install ${tool}`
    default: return `Use your package manager, e.g. apt install ${tool}`
  }
}

/**
 * The `detail` and `remedy` for a tool doctor could not run.
 *
 * A refusal keeps `missing: true` — it degrades as a missing tool does, and
 * `missing` is a key other programs read — but says what actually happened.
 * Reporting a tool that is installed as "not found on PATH", with an install
 * hint, sent people to reinstall something they had.
 */
function unavailable(probe: ProbeResult, detail: string, remedy: string): { detail: string; remedy: string } {
  if (probe.kind === 'unavailable') {
    if (probe.refusal !== undefined) return {
      detail: probe.refusal,
      remedy: `Set ${TRUSTED_EXECUTABLE_DIRS_ENV} to that directory if the tool is meant to be there, or install it somewhere owned by you or by root.`,
    }
    if (probe.failure !== undefined) return {
      detail: `${probe.path}: ${probe.failure}`,
      remedy: `Repair this OpenCode installation, or set ${TRUSTED_EXECUTABLE_DIRS_ENV} to the directory containing a working installation.`,
    }
  }
  return { detail, remedy }
}

/** What running one of doctor's probe commands established. */
export type ProbeResult =
  | { kind: 'ok'; output: string; path?: string }
  | { kind: 'timed-out' }
  /**
   * No executable was found, or it exited non-zero — or found and refused, in which
   * case `refusal` says why. A refused tool degrades exactly as a missing one
   * does, but the advice differs: "install it" is wrong for a tool that is
   * installed, somewhere this machine will not run it from. OpenCode also
   * keeps its selected path and launch failure for diagnosing broken shims.
   */
  | { kind: 'unavailable'; refusal?: string; path?: string; failure?: string }

/**
 * Runs one of doctor's probe commands under a deadline.
 *
 * Every one of them normally answers instantly, and the deadline is what keeps
 * `doctor` from becoming the thing that hangs. `gh auth status` is the sharp
 * case: it reaches github.com to validate the token, so a black-holed proxy
 * turns the command someone runs to diagnose a hang into a second hang.
 *
 * Asynchronous so the probes overlap, and so none of them blocks the event loop
 * while a version lookup or the OpenCode probe is waiting on its own deadline.
 *
 * The name is resolved to a file before anything is spawned, so a probe reports
 * on the tool this machine trusts rather than on whatever `PATH` offered first.
 * The resolver applies `PATHEXT`, which is what half of these tools need:
 * `CreateProcess` appends only `.exe` and never reads it, so a bare `npm` —
 * which ships as `npm.cmd` — is invisible to a direct spawn. That is why doctor
 * called npm missing on a machine where npm works, and it would have said the
 * same about an npm-installed OpenCode.
 *
 * A resolved `.cmd` or `.bat` still needs cmd.exe, because Node has refused to
 * launch one directly since the BatBadBut hardening (18.20.2/20.12.2/21+) and
 * throws `EINVAL`. Only the shim goes that way, through the shared launcher: a
 * resolved cmd.exe, and the shim's path and arguments escaped for it.
 */
export async function runProbe(command: string, args: string[], timeoutMs: number): Promise<ProbeResult> {
  // Resolved first, so the file that answers is one this machine trusts rather
  // than whatever `PATH` offers. Failing to resolve is reported as unavailable,
  // which is what `doctor` already says about a tool that is not installed —
  // with the reason now naming the directory instead of a syscall.
  const resolution = resolveTrustedProgram(command)
  if (resolution.path === undefined) {
    return resolution.refusedAt === undefined ? { kind: 'unavailable' } : { kind: 'unavailable', refusal: resolution.reason }
  }
  // The shell used to be here to resolve a *name* — `npm` to `npm.cmd` — which
  // the resolver now does itself through PATHEXT. What is left is that a shim
  // needs cmd.exe, and the launcher supplies a resolved one: no `shell: true`,
  // so no DEP0190 warning above the report and no cmd.exe looked up by name.
  // This stays outside the shared git runner on purpose: it probes any binary
  // by name, and on Windows it needs cmd.exe to start `npm.cmd`, which the git
  // runner deliberately does not do. It carries its own timeout; what it was
  // missing is the non-interactive environment, so a `git`/`gh` probe cannot
  // stop on a credential prompt.
  const env = createChildEnvironment({ ...process.env, ...NON_INTERACTIVE_GIT_ENV })
  const launch = planProgramLaunch(resolution.path, args, { env })
  if (launch.reason !== undefined) return { kind: 'unavailable', refusal: launch.reason }
  const opencode = command === 'opencode'
  const started = Date.now()
  const result = await new Promise<{ error: ExecFileException | null; stdout: string; stderr: string }>((done) => {
    try {
      const child = execFile(launch.file, launch.args, {
        encoding: 'utf8',
        timeout: timeoutMs,
        // Escalates rather than asking twice: a probe that outran its budget has
        // nothing left to negotiate, and `doctor` must not hang on one.
        killSignal: 'SIGKILL',
        env,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      }, (error, stdout, stderr) => done({ error, stdout, stderr }))
      child.stdin?.end()
    } catch (error) {
      // Some spawn failures throw instead of reaching the callback.
      done({ error: error as ExecFileException, stdout: '', stderr: '' })
    }
  })
  if (result.error === null) return {
    kind: 'ok', output: result.stdout, ...(opencode ? { path: resolution.path } : {}),
  }
  // A command that was found and then hung is a different problem from one that
  // is not installed, and the install hint would be wrong advice.
  //
  // Missing can also arrive through cmd.exe, by a different route: cmd.exe
  // starts perfectly well and exits 9009 with "is not recognized" — a non-zero
  // exit rather than `ENOENT`.
  //
  // The deadline is recognised by how long this took, not only by `killed`,
  // because through cmd.exe that flag is not certain: the deadline kills
  // cmd.exe, and what surfaces can be an ordinary non-zero exit from the wrapper.
  // Relying on the flag alone reported every hung probe on Windows as a missing
  // one — telling someone to install a tool they already have, which is the
  // exact confusion this branch exists to prevent.
  const elapsed = Date.now() - started
  if (result.error.killed === true || elapsed >= timeoutMs) {
    return { kind: 'timed-out' }
  }
  if (!opencode) return { kind: 'unavailable' }
  const stderr = result.stderr.trim().split(/\r?\n/, 1)[0]?.trim()
  // A string code is a spawn failure; an exit status is a number.
  const failure = typeof result.error.code === 'string'
    ? `could not be started: ${getErrorMessage(result.error)}`
    : result.error.signal
      ? `was terminated by ${result.error.signal}`
      : `exited with code ${result.error.code ?? 'unknown'}${stderr ? `: ${stderr}` : ''}`
  return { kind: 'unavailable', path: resolution.path, failure }
}

/** The line to show for a probe that never came back, and what to do about it. */
function timedOutCheck(name: string, command: string, timeoutMs: number): Omit<Check, 'status'> {
  return {
    name,
    detail: `\`${command}\` did not answer within ${timeoutMs / 1000}s`,
    remedy: `Run \`${command}\` yourself to see what it is waiting for.`,
  }
}

/**
 * The floor is the one `engines.node` declares, compared to the patch level.
 * This used to accept anything from 24.15 while the launcher refused to start
 * below 24.18, so a machine in between passed `doctor` and then could not run
 * LoopTroop at all.
 */
function checkNode(latest: string | null = null): Check {
  const supported = satisfiesNodeFloor(parseNodeVersion(process.versions.node), NODE_FLOOR)
  const node = { version: process.versions.node }

  return supported
    ? { name: 'node', status: 'ok', detail: withLatest(`v${process.versions.node}`, latest), node }
    : {
        name: 'node',
        status: 'fail',
        detail: withLatest(`v${process.versions.node}`, latest),
        remedy: `LoopTroop needs Node ${REQUIRED_NODE_LABEL} or newer. ${nodeInstallHint()}`,
        node,
      }
}

/**
 * How to get Node, on the machine this is running on.
 *
 * It used to name nvm unconditionally, which is not how anybody installs Node
 * on Windows. The winget id and the nvm major follow the floor rather than a
 * literal, so a release cannot end up recommending a version it has stopped
 * accepting. Homebrew is the exception: `brew install node@24` is keg-only, so
 * it installs Node and deliberately leaves it off PATH — LoopTroop's own tap
 * wraps it for exactly that reason — and the unversioned formula, which is
 * linked, is always at or above a floor that names a released major.
 */
function nodeInstallHint(): string {
  if (process.platform === 'darwin') return 'Install it with Homebrew: brew install node'
  if (process.platform === 'win32') return 'Install it with winget: winget install OpenJS.NodeJS.LTS'
  return `Install it with your distribution's package manager, or nvm: nvm install ${NODE_FLOOR.major}`
}

/**
 * npm, which the npm-channel upgrade command is run with — by the reader, not
 * by LoopTroop, which only ever prints it. An unreachable npm is worth seeing
 * before that command fails rather than after.
 *
 * No version floor. Nothing declares one: LoopTroop ships no install scripts,
 * so the npm that came with the reader's Node is the npm it needs.
 */
async function checkNpm(latest: string | null = null): Promise<Check> {
  const probe = await runProbe('npm', ['--version'], PROBE_TIMEOUT_MS)
  if (probe.kind === 'timed-out') {
    return { status: 'warn', ...timedOutCheck('npm', 'npm --version', PROBE_TIMEOUT_MS) }
  }
  if (probe.kind !== 'ok') {
    return {
      name: 'npm',
      status: 'warn',
      missing: true,
      ...unavailable(probe, 'not found on PATH', 'npm ships with Node. A Node installed without it cannot run the npm upgrade path.'),
    }
  }

  const current = probe.output.trim().split('\n')[0] ?? 'present'
  return { name: 'npm', status: 'ok', detail: withLatest(current, latest) }
}

async function checkBinary(
  name: string,
  args: string[],
  latest: string | null = null,
  /**
   * For a tool LoopTroop can start without, what it is still needed for. Said
   * beside a missing one: doctor marks every missing tool `✗`, and an optional
   * one read as a blocker right above the verdict.
   */
  optional?: string,
): Promise<Check> {
  const required = optional === undefined
  const optionalNote = required ? {} : { note: optional }
  const probe = await runProbe(name, args, PROBE_TIMEOUT_MS)
  if (probe.kind === 'ok') {
    const line = probe.output.trim().split('\n')[0] ?? 'present'
    // The tools print a sentence, not a version. Compare the number inside it
    // and show that, so `git version 2.47.3` reads as `2.47.3 (latest 2.55.0)`.
    const found = versionIn(line)
    return { name, status: 'ok', detail: found === null ? line : withLatest(found, latest) }
  }

  if (probe.kind === 'timed-out') {
    // Installed, and stuck. Whether that is fatal is the same question as for a
    // missing one: git is not optional, gh is.
    return { status: required ? 'fail' : 'warn', ...timedOutCheck(name, `${name} ${args.join(' ')}`, PROBE_TIMEOUT_MS), ...optionalNote }
  }

  return {
    name,
    status: required ? 'fail' : 'warn',
    missing: true,
    ...unavailable(probe, 'not found on PATH', installHint(name)),
    ...optionalNote,
  }
}

async function checkGitHubAuth(): Promise<Check> {
  // The one probe that goes to the network: `gh auth status` validates the
  // token against github.com rather than reading it locally.
  const probe = await runProbe('gh', ['auth', 'status'], NETWORK_PROBE_TIMEOUT_MS)
  if (probe.kind === 'ok') return { name: 'gh auth', status: 'ok', detail: 'authenticated' }

  if (probe.kind === 'timed-out') {
    return { status: 'warn', ...timedOutCheck('gh auth', 'gh auth status', NETWORK_PROBE_TIMEOUT_MS) }
  }

  return {
    name: 'gh auth',
    status: 'warn',
    // A refused `gh` is not a logged-out one: `gh auth login` cannot help a tool
    // this machine will not run, and saying so was the confusion `unavailable`
    // exists to remove for every other probe.
    ...unavailable(probe, 'not authenticated', 'Run `gh auth login`. A ticket needs it before coding starts.'),
  }
}

function checkConfigDir(): Check {
  const configDir = resolveAppConfigDir()
  if (!existsSync(configDir)) {
    // Created on first start, so its absence is not itself a problem.
    return { name: 'config dir', status: 'ok', detail: `${configDir} (not created yet)` }
  }

  try {
    accessSync(configDir, constants.R_OK | constants.W_OK)
    return { name: 'config dir', status: 'ok', detail: configDir }
  } catch {
    return {
      name: 'config dir',
      status: 'fail',
      detail: `${configDir} is not writable`,
      remedy: 'Fix the directory permissions, or set LOOPTROOP_CONFIG_DIR to a writable path.',
    }
  }
}

/** For a machine with no `opencode` LoopTroop can launch. */
const OPENCODE_INSTALL_REMEDY = 'Install OpenCode 2 with `npm install -g @opencode/cli` (more options: https://opencode.ai/docs), '
  + 'or set LOOPTROOP_OPENCODE_BASE_URL to an OpenCode server that is already running and OPENCODE_PASSWORD to its password.'

/** For an installed `opencode` older than the oldest release LoopTroop runs. */
function openCodeUpgradeRemedy(version: string): string {
  const needs = `LoopTroop needs OpenCode ${MINIMUM_OPENCODE_VERSION} or newer.`
  return /^v?1\./.test(version)
    ? `${needs} Run \`opencode upgrade --major\`, or uninstall OpenCode 1 and run \`npm install -g @opencode/cli\`.`
    : `${needs} Older releases allow remote code execution (GHSA-6rrh-crf8-pfvx); run \`opencode upgrade\`.`
}

/** What asking the OpenCode server for its config established. */
export type OpenCodeReachability =
  | { kind: 'ok'; version?: string; url?: string }
  | { kind: 'unreachable'; error?: string; url?: string }
  | { kind: 'responded'; status: number; url?: string }
  | {
    kind: 'failed'
    failureKind: OpenCodeFailureKind | 'model_discovery'
    error: string
    status?: number
  }

/**
 * Whether this machine can run a coding operation, from the three facts that
 * decide it: is a server answering, is a daemon already relying on one, and
 * could a start launch one.
 *
 * Every one of these used to be a warning, so `doctor` exited 0 — and printed
 * "This machine can run LoopTroop" — on a machine where `looptroop start` is
 * refused outright for want of the binary, and on one where the daemon is up
 * and its OpenCode has been dead for an hour. Both are the exact question the
 * command was run to answer.
 *
 * Unreachable on its own is still a warning, and deliberately so: on a machine
 * where nothing has been started yet there is no server, and the next start
 * launches one. Reporting that as broken would fail every fresh install.
 */
export function judgeOpenCode(
  reachable: OpenCodeReachability,
  context: {
    baseUrl: string
    daemon: DaemonState | null
    cliAvailable: boolean
    cliRemedy?: string
    /** The address is LoopTroop's default, which a start moves off when it is held. */
    movable?: boolean
    /** Where a start would move to now; null when no port is free, absent when not asked. */
    nextFreePort?: number | null
  },
): Check {
  const { baseUrl } = context
  if (reachable.kind === 'ok') {
    const version = reachable.version ? ` (OpenCode ${reachable.version})` : ''
    const moved = context.daemon?.opencode?.movedFrom
    return {
      name: 'opencode',
      status: 'ok',
      detail: `reachable at ${reachable.url ?? baseUrl}${version}${moved ? `. ${describeMoveReason(moved)}` : ''}`,
    }
  }

  const held = judgeHeldDefaultAddress(reachable, context)
  if (held !== null) return held

  if (reachable.kind === 'failed') {
    const details = reachable.error
    const remedy = reachable.failureKind === 'authentication'
      ? 'Set OPENCODE_PASSWORD to that server\'s password.'
        + (context.movable === true ? '' : ' Or remove LOOPTROOP_OPENCODE_BASE_URL (or opencodeBaseUrl in config.json) so LoopTroop starts its own OpenCode.')
      : reachable.failureKind === 'unsupported_protocol'
        ? `Point LOOPTROOP_OPENCODE_BASE_URL at an OpenCode ${MINIMUM_OPENCODE_VERSION} or newer server.`
        : reachable.failureKind === 'model_discovery'
          ? 'Check the OpenCode provider and model configuration.'
          : `Check that the OpenCode server at ${context.daemon?.opencode?.baseUrl ?? baseUrl} is ready and reachable.`
    return {
      name: 'opencode',
      status: 'fail',
      detail: `${reachable.failureKind}: ${details}`,
      remedy,
    }
  }

  const target = reachable.kind === 'responded' || reachable.kind === 'unreachable'
    ? reachable.url ?? baseUrl
    : baseUrl
  const detail = reachable.kind === 'responded'
    ? `responded ${reachable.status} at ${target}`
    : `${reachable.error ? `${reachable.error}; ` : ''}not reachable at ${target}`

  // A daemon that has an OpenCode record is one that needs a server; that it is
  // not answering means every operation LoopTroop exists to perform fails right
  // now. A daemon in mock mode records nothing, and is not evidence either way.
  const daemonOpenCode = context.daemon?.opencode
  if (daemonOpenCode) {
    const gaveUp = daemonOpenCode.status === 'degraded' ? daemonOpenCode.detail : undefined
    return {
      name: 'opencode',
      status: 'fail',
      detail: gaveUp ? `${detail}; LoopTroop gave up on it: ${gaveUp}` : `${detail}, while LoopTroop is running`,
      remedy: 'Run `looptroop restart` after checking the OpenCode server logs.',
    }
  }

  // Before the launch question: a start waits for a server that is still
  // booting and adopts it, with or without a CLI of its own.
  if (reachable.kind === 'responded') {
    return {
      name: 'opencode',
      status: 'warn',
      detail: `${detail}; the address is occupied by a server that is still responding`,
      remedy: "Check that server's readiness before starting LoopTroop.",
    }
  }

  if (!context.cliAvailable) {
    return {
      name: 'opencode',
      status: 'fail',
      // Nothing is running and nothing could be started, so the next start
      // fails.
      detail: `${detail}, and LoopTroop cannot start \`opencode\``,
      remedy: context.cliRemedy ?? OPENCODE_INSTALL_REMEDY,
    }
  }

  return {
    name: 'opencode',
    status: 'warn',
    detail: `${detail}; \`looptroop start\` will launch one`,
    remedy: 'No action needed: LoopTroop starts OpenCode itself.',
  }
}

/**
 * Whether a start would leave the server at the default address alone and move
 * its own OpenCode to the next free port: the one condition under which doctor
 * asks where that port is, and the one under which it reports the move.
 */
function heldByUnusableServer(
  reachable: OpenCodeReachability,
  context: { daemon: DaemonState | null; movable?: boolean },
): reachable is Extract<OpenCodeReachability, { kind: 'failed' }> {
  return reachable.kind === 'failed' && context.movable === true && context.daemon === null
    && (reachable.failureKind === 'authentication' || reachable.failureKind === 'unsupported_protocol')
}

/**
 * Before a start, a default address held by a server LoopTroop cannot use, or
 * null when that is not the case. Not a failure: the start leaves that server
 * alone and takes the next free port, as it does for its own web port. Unless
 * no OpenCode could be launched, or no port is free.
 */
function judgeHeldDefaultAddress(
  reachable: OpenCodeReachability,
  context: { baseUrl: string; daemon: DaemonState | null; cliAvailable: boolean; cliRemedy?: string; movable?: boolean; nextFreePort?: number | null },
): Check | null {
  if (!heldByUnusableServer(reachable, context)) return null

  const held = `${context.baseUrl} is used by another server that LoopTroop cannot use: ${reachable.error}`
  if (!context.cliAvailable) {
    return {
      name: 'opencode',
      status: 'fail',
      detail: `${held} LoopTroop cannot start its own OpenCode either.`,
      remedy: context.cliRemedy ?? OPENCODE_INSTALL_REMEDY,
    }
  }
  if (context.nextFreePort === null) {
    return {
      name: 'opencode',
      status: 'fail',
      detail: `${held} No free port after it was found for LoopTroop's own OpenCode.`,
      remedy: 'Stop that server, or set LOOPTROOP_OPENCODE_BASE_URL to a free address.',
    }
  }
  const where = context.nextFreePort === undefined ? 'the next free port' : `the next free port (now ${context.nextFreePort})`
  return {
    name: 'opencode',
    status: 'warn',
    detail: `${held} \`looptroop start\` will start its own OpenCode on ${where}.`,
    remedy: 'No action needed: LoopTroop leaves that server alone.',
  }
}

/**
 * Why the next start would refuse before it ever looks at OpenCode's address,
 * as an `opencode` check, or null. Asked before the mode, because `start`
 * reconciles its previous record before it reads the mode.
 */
async function leftoverOpenCodeCheck(probe: DaemonProbe): Promise<Check | null> {
  // Alive but not answering is not "stopped": nothing it owns is orphaned, and
  // `start` refuses to run beside it. The daemon check says what to do.
  if (probe.kind === 'not-answering' || probe.kind === 'unverifiable') {
    return {
      name: 'opencode',
      status: 'warn',
      detail: `not checked: pid ${probe.state.pid}, recorded as LoopTroop, is running but not answering`,
      remedy: 'See the daemon check.',
    }
  }
  if (probe.kind === 'running') return null

  // A start that found the leftover replaces the daemon record with this one.
  const failure = readDaemonStartFailure()
  if (failure?.reason === 'startup-cleanup-incomplete') {
    return {
      name: 'opencode',
      status: 'warn',
      detail: `not checked: a previous start still owns OpenCode at ${failure.openCode.baseUrl} (pid ${failure.openCode.pid})`,
      remedy: 'Run `looptroop stop` to retry the owned cleanup before starting again.',
    }
  }

  // The daemon is gone. Every record `start` refuses to replace is a failure
  // here, or doctor reports a machine that can run LoopTroop while every start
  // is refused — and those refusals send people to doctor.
  const recorded = readDaemonState()
  if (recorded?.shutdownPending === true) {
    const opencode = recorded.opencode?.owned === true && recorded.opencode.pid !== undefined
      ? ` (its OpenCode server was pid ${recorded.opencode.pid})`
      : ''
    return {
      name: 'opencode',
      status: 'fail',
      detail: `not checked: LoopTroop (pid ${recorded.pid}) exited before it finished shutting down, `
        + 'and `looptroop start` will not run until that shutdown is finished',
      // `stop` cannot finish it: only the daemon can, and it is gone.
      remedy: `Check that nothing it started is still running${opencode}, then delete ${getDaemonStatePath()}.`,
    }
  }
  if (recorded?.opencode?.owned === true && recorded.opencode.pid === undefined) {
    return {
      name: 'opencode',
      status: 'fail',
      detail: `the record of the last LoopTroop names an OpenCode server it started at ${recorded.opencode.baseUrl} `
        + 'but not its pid, and `looptroop start` will not replace that record',
      remedy: `If an OpenCode server is still running at ${recorded.opencode.baseUrl}, end it. `
        + 'Then run `looptroop stop` to clear the record.',
    }
  }

  // A killed daemon runs no cleanup, so the OpenCode it started can outlive it
  // with a password only it knew; a probe of the address would call that "a
  // server LoopTroop cannot use" and promise a move. Imported here so a plain
  // doctor run does not load clean's git and storage modules.
  const { judgeOrphanedOpenCode } = await import('./cleanCommand')
  const orphan = judgeOrphanedOpenCode(recorded)
  if (orphan.kind === 'stoppable') {
    return {
      name: 'opencode',
      status: 'fail',
      detail: `the OpenCode that a LoopTroop which did not shut down started (pid ${orphan.pid}) is still running, `
        + 'and `looptroop start` will not run alongside it',
      remedy: 'Run `looptroop stop` to end it.',
    }
  }
  // A dead leader whose group still has members blocks a start too, and
  // nothing proves that group id still names what LoopTroop started.
  if (orphan.kind === 'kept' && orphan.identity === 'group') {
    return {
      name: 'opencode',
      status: 'fail',
      detail: `the OpenCode that a LoopTroop which did not shut down started (pid ${orphan.pid}) has exited, but `
        + 'processes in its process group are still running, and `looptroop start` will not replace that record',
      remedy: `End them (\`pgrep -g ${orphan.pid}\` lists them), then run \`looptroop stop\` to clear the record. `
        + `If they are not LoopTroop's, delete ${getDaemonStatePath()}.`,
    }
  }
  // A pid that now belongs to another process is debris `start` moves past;
  // one it cannot identify blocks it.
  if (orphan.kind === 'kept' && orphan.identity === 'unknown') {
    return {
      name: 'opencode',
      status: 'fail',
      detail: `an OpenCode recorded as LoopTroop's own (pid ${orphan.pid}) is still running but cannot be identified `
        + `(${orphan.reason}), and \`looptroop start\` will not replace that record`,
      remedy: `If pid ${orphan.pid} is that OpenCode, end it, then run \`looptroop stop\` to clear the record. `
        + `If it is something else, delete ${getDaemonStatePath()}.`,
    }
  }
  return null
}

async function checkOpenCode(probe: DaemonProbe, cli: Check): Promise<Check> {
  const leftover = await leftoverOpenCodeCheck(probe)
  if (leftover !== null) return leftover

  const settings = resolveSettings()
  if (settings.opencodeMode === 'mock') {
    return { name: 'opencode', status: 'ok', detail: 'mock mode' }
  }

  const daemon = probe.kind === 'running' ? probe.state : null
  const cliAvailable = isOpenCodeCliLaunchable(cli)
  const cliRemedy = cli.remedy
  const movable = settings.sources.opencodeBaseUrl === 'default'
  const { bindHost, port } = serveAddress(settings.opencodeBaseUrl)

  // Asked before the address is probed, as a start asks it: the daemon binds
  // its own address after OpenCode is up, so nothing at it can be used.
  if (daemon === null && bindsDaemonAddress(settings.opencodeBaseUrl, getBackendHost(), settings.port)) {
    return await judgeDaemonAddress(settings.opencodeBaseUrl, { bindHost, port }, { movable, cliAvailable, cliRemedy, daemonPort: settings.port })
  }

  const reachable = daemon
    ? await probeDaemonOpenCode(daemon)
    : await probeOpenCodeConfig(settings.opencodeBaseUrl)

  // Where a start would move to, asked the way the start asks: past the
  // daemon's own port, which it binds only after OpenCode is up. Not asked
  // when no OpenCode could be launched there anyway.
  const nextFreePort = cliAvailable && heldByUnusableServer(reachable, { daemon, movable })
    ? await findFreePort(bindHost, Number(port) + 1, [settings.port])
    : undefined
  return judgeOpenCode(reachable, {
    baseUrl: settings.opencodeBaseUrl,
    daemon,
    cliAvailable,
    cliRemedy,
    movable,
    ...(nextFreePort === undefined ? {} : { nextFreePort }),
  })
}

/**
 * OpenCode's address is the one LoopTroop's own server binds once OpenCode is
 * up. A start moves a default address to the next free port before probing it,
 * and fails on one the user set, so doctor says the same.
 */
async function judgeDaemonAddress(
  baseUrl: string,
  address: { bindHost: string; port: string },
  context: { movable: boolean; cliAvailable: boolean; cliRemedy?: string; daemonPort: number },
): Promise<Check> {
  const clash = `${baseUrl} uses port ${address.port}, which LoopTroop's own server is set to use`
  if (!context.movable) {
    return {
      name: 'opencode',
      status: 'fail',
      detail: `${clash}, so \`looptroop start\` will fail`,
      remedy: 'Choose another port with --port (or port in config.json), or change LOOPTROOP_OPENCODE_BASE_URL '
        + '(or opencodeBaseUrl in config.json).',
    }
  }
  if (!context.cliAvailable) {
    return {
      name: 'opencode',
      status: 'fail',
      detail: `${clash}, and LoopTroop cannot start \`opencode\` on another port`,
      remedy: context.cliRemedy ?? OPENCODE_INSTALL_REMEDY,
    }
  }
  const free = await findFreePort(address.bindHost, Number(address.port) + 1, [context.daemonPort])
  return free === null
    ? {
        name: 'opencode',
        status: 'fail',
        detail: `${clash}, and no free port after it was found for LoopTroop's own OpenCode`,
        remedy: 'Choose another port with --port (or port in config.json).',
      }
    : {
        name: 'opencode',
        status: 'warn',
        detail: `${clash}; \`looptroop start\` will start its own OpenCode on the next free port (now ${free})`,
        remedy: 'No action needed: LoopTroop moves its OpenCode off that port.',
      }
}

/**
 * The same probe a start makes, with the same per-request deadline, so a
 * server that start would accept is never one doctor fails.
 */
async function probeOpenCodeConfig(baseUrl: string): Promise<OpenCodeReachability> {
  try {
    const connection = await probeOpenCodeConnection(baseUrl)
    return { kind: 'ok', version: connection.version }
  } catch (error) {
    if (error instanceof OpenCodeConnectionError) {
      if (error.failureKind === 'network' && error.status === undefined) {
        // Only a refused connection proves nothing listens there, which is what
        // lets a start launch its own: the supervisor fails the start on a
        // port that accepts the connection and never answers.
        return error.canStartManagedServer
          ? { kind: 'unreachable', error: error.message }
          : { kind: 'failed', failureKind: 'network', error: error.message }
      }
      // A server answering 5xx is still booting, and a start waits for it.
      if (error.failureKind === 'network' && error.status !== undefined) {
        return { kind: 'responded', status: error.status, url: baseUrl }
      }
      return {
        kind: 'failed',
        failureKind: error.failureKind,
        error: error.message,
        ...(error.status === undefined ? {} : { status: error.status }),
      }
    }
    return { kind: 'unreachable', error: getErrorMessage(error) }
  }
}

async function probeDaemonOpenCode(daemon: DaemonState): Promise<OpenCodeReachability> {
  const url = `${daemonOrigin(daemon.host, daemon.port)}/api/health/opencode`
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      headers: { Authorization: `Bearer ${daemon.apiToken}` },
      signal: AbortSignal.timeout(2_000),
    })
    if (!response.ok) return { kind: 'responded', status: response.status, url }
    const value: unknown = await response.json()
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { kind: 'responded', status: response.status, url }
    }
    const health = value as Record<string, unknown>
    const failureKind = health.failureKind
    if (
      failureKind === 'authentication'
      || failureKind === 'unsupported_protocol'
      || failureKind === 'network'
      || failureKind === 'model_discovery'
    ) {
      return {
        kind: 'failed',
        failureKind,
        error: typeof health.error === 'string' ? health.error : 'OpenCode health check failed.',
      }
    }
    if (health.status === 'ok') {
      return {
        kind: 'ok',
        ...(typeof health.version === 'string' ? { version: health.version } : {}),
        ...(daemon.opencode?.baseUrl ? { url: daemon.opencode.baseUrl } : {}),
      }
    }
    return {
      kind: 'failed',
      failureKind: 'network',
      error: typeof health.error === 'string' ? health.error : 'OpenCode is unavailable.',
    }
  } catch (error) {
    return { kind: 'unreachable', error: getErrorMessage(error), url }
  }
}

/**
 * Whether `looptroop start` could launch OpenCode.
 *
 * Not the same as "ok". The version probe reports `warn` both when the binary
 * is absent and when it timed out, and treating the timeout as unavailable made
 * doctor report that `opencode` cannot be started — about a CLI that is
 * installed and merely slow to answer. Only a binary that is absent, refused,
 * known to fail, or too old (`fail`) makes launching impossible.
 */
export function isOpenCodeCliLaunchable(check: Check): boolean {
  return check.missing !== true && check.status !== 'fail'
}

type OpenCodeCliProbe =
  | { kind: 'mock' }
  | { kind: 'ok'; version: string; path?: string }
  | { kind: 'timed-out' }
  | { kind: 'unavailable'; probe: Extract<ProbeResult, { kind: 'unavailable' }> }

/**
 * The version of the OpenCode binary this machine would launch. A server that
 * was already up may predate an upgrade of the CLI on PATH, so the two can
 * differ.
 */
async function probeOpenCodeCliVersion(): Promise<OpenCodeCliProbe> {
  if (resolveSettings().opencodeMode === 'mock') {
    return { kind: 'mock' }
  }

  const probe = await runProbe('opencode', ['--version'], PROBE_TIMEOUT_MS)
  if (probe.kind === 'ok') {
    const line = probe.output.trim().split('\n')[0] || 'present'
    const found = versionIn(line) ?? line
    return { kind: 'ok', version: found, path: probe.path }
  }

  if (probe.kind === 'timed-out') {
    return { kind: 'timed-out' }
  }

  return { kind: 'unavailable', probe }
}

function checkOpenCodeVersion(probe: OpenCodeCliProbe, latest: string | null = null): Check {
  if (probe.kind === 'mock') return { name: 'opencode cli', status: 'ok', detail: 'not needed in mock mode' }
  if (probe.kind === 'ok') {
    const supported = isSupportedOpenCodeVersion(probe.version)
    return {
      name: 'opencode cli', status: supported ? 'ok' : 'fail', detail: withLatest(probe.version, latest),
      ...(supported ? {} : { remedy: openCodeUpgradeRemedy(probe.version) }),
      ...(probe.path === undefined ? {} : { note: `Resolved executable: ${probe.path}` }),
    }
  }
  if (probe.kind === 'timed-out') {
    return { status: 'warn', ...timedOutCheck('opencode cli', 'opencode --version', PROBE_TIMEOUT_MS) }
  }

  return {
    name: 'opencode cli',
    status: 'warn',
    missing: true,
    // A server that is already running can still serve LoopTroop, so a missing
    // binary is only a problem for starting one. Whether that is survivable is
    // decided by `judgeOpenCode`, which can see both facts at once.
    ...unavailable(probe.probe, 'not found in an OpenCode installation directory or on PATH', OPENCODE_INSTALL_REMEDY),
  }
}

/**
 * The port the next `looptroop start` would ask for. Occupied by our own daemon
 * is the expected case and not a fault; occupied by anything else is only fatal
 * when the port was named explicitly, which is exactly when the runtime refuses
 * to relocate.
 */
async function checkPort(daemon: DaemonProbe): Promise<Check> {
  const settings = resolveSettings()
  const port = settings.port

  // A daemon that is alive but not answering still holds its port; calling
  // that "another process" told people to stop their own LoopTroop by hand.
  // The daemon check says what to do about it.
  const recorded = daemon.kind === 'running' || daemon.kind === 'not-answering' || daemon.kind === 'unverifiable'
    ? daemon.state
    : null
  if (recorded?.port === port) {
    return {
      name: 'port',
      status: 'ok',
      detail: daemon.kind === 'unverifiable'
        ? `${port} in use by pid ${recorded.pid}, recorded as this LoopTroop`
        : `${port} in use by this LoopTroop (pid ${recorded.pid})`,
    }
  }

  const probe = await probePort(port)
  switch (probe.kind) {
    case 'free':
      return { name: 'port', status: 'ok', detail: `${port} is free` }
    case 'in-use':
      return settings.portIsExplicit
        ? {
            name: 'port',
            status: 'fail',
            detail: `${port} is in use by another process`,
            remedy: 'Stop whatever holds it, or choose another port with --port.',
          }
        : {
            name: 'port',
            status: 'warn',
            detail: `${port} is in use by another process`,
            remedy: 'No action needed: LoopTroop will pick a free port instead.',
          }
    default:
      return {
        name: 'port',
        status: 'warn',
        detail: `${port} could not be checked: ${probe.message}`,
        remedy: 'Check the local firewall or privilege rules for this port.',
      }
  }
}

/**
 * Whether the Vite dev server is up, which is how a checkout serves the
 * interface without ever registering a daemon.
 *
 * Probed by binding rather than by reading a process list: the port is the thing
 * that actually matters, and it is the same test the port check already trusts.
 */
async function checkDaemon(probe: DaemonProbe): Promise<Check> {
  if (probe.kind === 'running') {
    const daemon = probe.state
    return {
      name: 'daemon',
      status: 'ok',
      detail: `running on ${daemonOrigin(daemon.host, daemon.port)} (pid ${daemon.pid})`,
    }
  }

  // "Not running" was the old answer here, which sent people to `start`, and
  // `start` refuses to run beside it — so this is a failure, not a warning.
  if (probe.kind === 'not-answering') {
    return {
      name: 'daemon',
      status: 'fail',
      detail: `pid ${probe.state.pid} is still running but not answering`,
      remedy: 'Run `looptroop stop`, then start LoopTroop again.',
    }
  }
  // `stop` will not signal a pid it cannot identify, so sending people there
  // sent them round in a circle.
  if (probe.kind === 'unverifiable') {
    return {
      name: 'daemon',
      status: 'fail',
      detail: `pid ${probe.state.pid} is still running but not answering, and ${probe.reason}`,
      remedy: `If pid ${probe.state.pid} is LoopTroop, end it, then run \`looptroop stop\`. `
        + `If it is something else, delete ${getDaemonStatePath()}.`,
    }
  }

  // "Not running" while the interface is plainly open in a browser is the most
  // confusing thing doctor can say, and it happens to everyone working from a
  // checkout: `npm run dev` serves the interface from Vite and never registers a
  // daemon, so there is genuinely no daemon to report. Say which of the two this
  // is rather than leaving the reader to doubt the tool.
  if (await isDevStackRunning()) {
    return {
      name: 'daemon',
      status: 'ok',
      detail: 'not running: a development server is serving the interface instead',
      note: 'This reports the installed daemon. `npm run dev` serves the interface itself and registers no daemon.',
    }
  }

  return { name: 'daemon', status: 'ok', detail: 'not running' }
}

type DatabaseInspection =
  | { kind: 'missing' }
  | { kind: 'unreadable'; message: string }
  | { kind: 'classified'; compatibility: SchemaCompatibility }

/**
 * Classifies a database without opening it for writing.
 *
 * `doctor` is the command someone runs when they suspect their data is already
 * in trouble, so it must never be the thing that stamps a version or runs boot
 * DDL. Read-only is the whole point of not reusing the startup path here.
 */
async function inspectDatabase(
  databasePath: string,
  expected: number,
): Promise<DatabaseInspection> {
  if (!existsSync(databasePath)) return { kind: 'missing' }

  const [{ Database }, schema] = await Promise.all([
    import('../db/sqliteShim'),
    import('../db/schemaVersion'),
  ])

  let store: InstanceType<typeof Database> | null = null
  try {
    store = new Database(databasePath, { readonly: true })
    return {
      kind: 'classified',
      compatibility: schema.classifySchemaVersion(
        schema.inspectSchemaVersion(store),
        expected,
      ),
    }
  } catch (error) {
    return { kind: 'unreadable', message: getErrorMessage(error) }
  } finally {
    try {
      store?.close()
    } catch {
      // Nothing useful to do if the handle is already gone.
    }
  }
}

/**
 * Reports an unopenable database here rather than leaving it to surface as a
 * failed start, so the found and expected versions are visible before anything
 * tries to mutate the file.
 */
async function checkSchema(): Promise<Check> {
  const [{ APP_DB_PATH }, schema] = await Promise.all([
    import('../db/index'),
    import('../db/schemaVersion'),
  ])
  const inspection = await inspectDatabase(APP_DB_PATH, schema.APP_SCHEMA_VERSION)

  if (inspection.kind === 'missing') {
    return { name: 'schema', status: 'ok', detail: 'no database yet' }
  }

  if (inspection.kind === 'unreadable') {
    return {
      name: 'schema',
      status: 'fail',
      detail: `cannot read ${APP_DB_PATH}: ${inspection.message}`,
      remedy: 'Check the file permissions, or delete the database to start clean.',
    }
  }

  const { compatibility } = inspection
  const found = 'found' in compatibility
    ? compatibility.found
    : compatibility.kind === 'current'
      ? schema.APP_SCHEMA_VERSION
      : schema.UNVERSIONED_SCHEMA_VERSION
  const facts: SchemaFacts = {
    databasePath: APP_DB_PATH,
    found,
    expected: schema.APP_SCHEMA_VERSION,
    databaseLabel: schema.APP_DATABASE_LABEL,
    ...(compatibility.kind === 'older' ? { resetInstructions: schema.appDatabaseResetInstructions(APP_DB_PATH) } : {}),
  }

  switch (compatibility.kind) {
    case 'newer':
      return {
        name: 'schema',
        status: 'fail',
        detail: `database is version ${compatibility.found}, this build supports ${schema.APP_SCHEMA_VERSION}`,
        remedy: `Upgrade LoopTroop, or point LOOPTROOP_CONFIG_DIR elsewhere. Database: ${APP_DB_PATH}`,
        schema: facts,
      }
    case 'older':
      return {
        name: 'schema',
        status: 'fail',
        detail: compatibility.found === schema.UNVERSIONED_SCHEMA_VERSION
          ? `database was written by an older LoopTroop and carries no version; this build uses ${schema.APP_SCHEMA_VERSION}`
          : `database is version ${compatibility.found}, written by an older LoopTroop; this build uses ${schema.APP_SCHEMA_VERSION}`,
        remedy: schema.appDatabaseResetInstructions(APP_DB_PATH),
        schema: facts,
      }
    case 'fresh':
      return {
        name: 'schema',
        status: 'ok',
        detail: 'no database yet',
        schema: facts,
      }
    default:
      // "version 1" alone reads as a version of LoopTroop. Name what it counts,
      // and where, so the number means something to whoever is reading it.
      return {
        name: 'schema',
        status: 'ok',
        detail: `database schema v${schema.APP_SCHEMA_VERSION}, matching this LoopTroop`,
        note: facts.databasePath,
        schema: facts,
      }
  }
}

/**
 * Reports a start the schema guard refused, which nothing else here can see.
 *
 * The daemon that hit it is gone, and the database it named need not be the app
 * database checked above: a project database is only opened when that project
 * is used, so `doctor` would otherwise pass while every start keeps failing.
 *
 * The record is re-checked rather than trusted. Someone who upgraded LoopTroop
 * or moved the file aside has already fixed it, and a refusal from last week
 * reported as a live failure would send them hunting for a problem that is no
 * longer there.
 */
async function checkLastStart(): Promise<Check> {
  const failure = readDaemonStartFailure()
  if (!failure) {
    // Reworded from "no refused start recorded", which read as an empty value
    // rather than as good news. This check only ever reports a *refusal*, so
    // when there is none the useful thing to say is that nothing went wrong.
    // Named for what it reports. This check only ever surfaces a start that was
    // *refused* — there is no record of successful starts to report a time from
    // — and calling it "last start" invited the reasonable reading that it would
    // show when LoopTroop last started, which it cannot.
    return { name: 'last start', label: 'start failures', status: 'ok', detail: 'none recorded' }
  }

  if (failure.reason === 'startup-cleanup-incomplete') {
    return {
      name: 'last start',
      label: 'start cleanup',
      status: 'fail',
      detail: `refused at ${failure.at}: OpenCode at ${failure.openCode.baseUrl} (pid ${failure.openCode.pid}) was not proven stopped`,
      remedy: 'Run `looptroop stop` to retry the owned cleanup before starting again.',
    }
  }

  // Whether it is still refused is this build's question, not the recording
  // build's: after an upgrade to the version that wrote the file it opens fine.
  const schema = await import('../db/schemaVersion')
  const { databaseLabel, databasePath } = failure.schema
  const expectedNow = databaseLabel === schema.APP_DATABASE_LABEL
    ? schema.APP_SCHEMA_VERSION
    : databaseLabel === schema.PROJECT_DATABASE_LABEL
      ? schema.PROJECT_SCHEMA_VERSION
      : failure.schema.expected
  // What to delete for this kind of database. A project database goes with its
  // whole .looptroop folder, never as a single file.
  const resetInstructions = databaseLabel === schema.APP_DATABASE_LABEL
    ? schema.appDatabaseResetInstructions(databasePath)
    : databaseLabel === schema.PROJECT_DATABASE_LABEL
      ? schema.projectDatabaseResetInstructions(dirname(dirname(databasePath)))
      : failure.schema.resetInstructions || `Delete ${databasePath} to start fresh.`
  const inspection = await inspectDatabase(databasePath, expectedNow)
  // The file as this build sees it now; the recorded event stays in `detail`.
  const facts: SchemaFacts = {
    databasePath,
    found: inspection.kind === 'classified' && 'found' in inspection.compatibility
      ? inspection.compatibility.found
      : failure.schema.found,
    expected: expectedNow,
    databaseLabel,
    ...(inspection.kind === 'classified' && inspection.compatibility.kind === 'older' ? { resetInstructions } : {}),
  }
  if (inspection.kind === 'unreadable') {
    return {
      name: 'last start',
      status: 'fail',
      detail: `refused at ${failure.at}; ${databasePath} cannot be read now: ${inspection.message}`,
      remedy: `Check the file permissions. ${resetInstructions}`,
      schema: facts,
    }
  }
  const stillRefused = inspection.kind === 'classified'
    && (inspection.compatibility.kind === 'newer' || inspection.compatibility.kind === 'older')

  if (!stillRefused) {
    return {
      name: 'last start',
      status: 'ok',
      detail: inspection.kind === 'missing'
        ? `refused at ${failure.at}; ${databasePath} is gone, so the next start will proceed`
        : `refused at ${failure.at}; this LoopTroop can open the ${databaseLabel} now`,
      schema: facts,
    }
  }

  return {
    name: 'last start',
    status: 'fail',
    detail: `refused at ${failure.at}: the ${databaseLabel} reports version ${facts.found}, this LoopTroop supports ${expectedNow}`,
    remedy: inspection.compatibility.kind === 'newer'
      ? `Upgrade LoopTroop to the version that wrote ${databasePath}.`
      : resetInstructions,
    schema: facts,
  }
}

function checkInstallChannel(): Check {
  const info = resolveInstallInfo()
  const steps = [info.upgradeFirst, info.upgradeCommand, info.postUpgradeCommand]
    .filter((command): command is string => command !== undefined)
    .join(', then ')
  return info.channel === 'unknown'
    ? {
        name: 'install',
        status: 'warn',
        detail: 'could not determine how LoopTroop was installed',
        // A wrong upgrade command is worse than none, so this stays a warning.
        remedy: `${info.upgradeCommand}. To settle it, set "install": { "channel": "npm" } in ${getSettingsPath()}.`,
      }
    : {
        name: 'install',
        label: 'install method',
        status: 'ok',
        detail: info.channel,
        install: {
          channel: info.channel,
          upgradeCommand: info.upgradeCommand,
          ...(info.upgradeFirst === undefined ? {} : { upgradeFirst: info.upgradeFirst }),
          ...(info.postUpgradeCommand === undefined ? {} : { postUpgradeCommand: info.postUpgradeCommand }),
          ...(info.upgradeNote === undefined ? {} : { upgradeNote: info.upgradeNote }),
        },
        // On its own line rather than parenthesised after the channel: this is
        // the command a person came to `doctor` to copy, and burying it inside
        // a sentence next to the channel name made it hard to find and easy to
        // mistype. `note` prints under the detail even when the check is fine.
        note: `upgrade: ${steps}${info.upgradeNote ? `; ${info.upgradeNote}` : ''}`,
      }
}

/**
 * Re-checks the ignore choice made at attach time, since a repository's
 * .gitignore can be rewritten by anyone long after the project was added.
 */
async function checkProjectIgnores(): Promise<Check> {
  const { APP_DB_PATH } = await import('../db/index')
  if (!existsSync(APP_DB_PATH)) {
    return { name: 'project ignores', label: 'git ignores', status: 'ok', detail: 'no projects attached yet' }
  }

  const [{ db }, { attachedProjects }, { areLoopTroopPathsIgnored }] = await Promise.all([
    import('../db/index'),
    import('../db/schema'),
    import('../git/repository'),
  ])

  let rows: { folderPath: string }[]
  try {
    rows = db.select().from(attachedProjects).all()
  } catch {
    // The schema check above already reports an unreadable database.
    return { name: 'project ignores', label: 'git ignores', status: 'ok', detail: 'skipped, database unreadable' }
  }

  if (rows.length === 0) {
    return { name: 'project ignores', label: 'git ignores', status: 'ok', detail: 'no projects attached yet' }
  }

  const unignored = rows
    .filter((row) => existsSync(row.folderPath) && !areLoopTroopPathsIgnored(row.folderPath))
    .map((row) => row.folderPath)

  return unignored.length === 0
    ? {
        name: 'project ignores',
        label: 'git ignores',
        status: 'ok',
        // Says what is being ignored and why anyone should care. LoopTroop puts
        // its worktrees and per-ticket state inside each attached repository, so
        // a repo that does not ignore those paths will offer them up as changes
        // to commit.
        detail: `LoopTroop's worktrees and state are git-ignored in ${rows.length} project(s)`,
      }
    : {
        name: 'project ignores',
        label: 'git ignores',
        status: 'warn',
        detail: `not ignored in: ${unignored.join(', ')}`,
        remedy: 'Re-attach the project and pick an ignore option, or add /.looptroop/ and /.ticket/ yourself.',
      }
}

export async function runChecks(): Promise<Check[]> {
  // Read once and shared: the port check needs to know whether the process
  // holding the port is our own daemon, and probing twice would be two more
  // HTTP requests for an answer that cannot have changed in between.
  const daemonProbe = await probeRecordedDaemon()
  const opencodeProbe = await probeOpenCodeCliVersion()
  // This cached network read never rejects or blocks longer than one timeout.
  const resolved = await getLatestToolVersions()
  // Run before the server check, which needs its verdict: an unreachable
  // OpenCode is survivable only when there is a binary left to start one.
  const opencodeCli = checkOpenCodeVersion(opencodeProbe, resolved.opencode)

  // Independent, and each mostly waits on a child or a socket. The checks below
  // stay out of this: they do synchronous work that would eat into the OpenCode
  // probe's deadline, and the port checks could collide with its free-port search.
  const [npm, git, gh, ghAuth, opencode] = await Promise.all([
    checkNpm(resolved.npm),
    checkBinary('git', ['--version'], resolved.git),
    checkBinary('gh', ['--version'], resolved.gh, 'Optional to start LoopTroop, but a ticket needs it before coding starts.'),
    checkGitHubAuth(),
    checkOpenCode(daemonProbe, opencodeCli),
  ])

  // An old CLI blocks only a machine that has to launch it. A supported server
  // someone else runs is already usable, so the CLI is then only a warning.
  const ownsServer = daemonProbe.kind === 'running' && daemonProbe.state.opencode?.owned === true
  const cliUnused = opencodeCli.status === 'fail' && opencode.status === 'ok' && !ownsServer

  return [
    checkNode(resolved.node),
    npm,
    git,
    gh,
    ghAuth,
    checkConfigDir(),
    checkInstallChannel(),
    await checkSchema(),
    await checkLastStart(),
    await checkProjectIgnores(),
    cliUnused ? { ...opencodeCli, status: 'warn' as const } : opencodeCli,
    opencode,
    await checkPort(daemonProbe),
    await checkDaemon(daemonProbe),
  ]
}

function versionCheck(update: UpdateStatus): Check {
  // Formatted like every other version on the report, so the whole list reads
  // one way: both numbers always, the current one emphasised only when behind.
  const detail = withLatest(update.currentVersion, update.latestVersion)
  if (!update.updateAvailable) return { name: 'version', label: 'looptroop', status: 'ok', detail }

  const commands = [update.upgradeFirst, update.upgradeCommand, update.postUpgradeCommand]
    .filter((command): command is string => command !== undefined)
    .map((command) => `\`${command}\``)
    .join(', then ')
  return {
    name: 'version',
    label: 'looptroop',
    // `warn`, so it prints `!` — a newer release is worth noticing and is not a
    // failure. Nothing on this machine is broken by being one version behind.
    status: 'warn',
    detail,
    remedy: `${commands}.${update.upgradeNote ? ` ${update.upgradeNote}` : ''}`,
  }
}

/**
 * `update` may be a promise so the caller can start the release lookup before
 * the local checks run and let the two overlap. Awaiting a plain value is
 * harmless, so direct callers can still pass a resolved status.
 */
export async function doctorCommand(
  json: boolean,
  update?: UpdateStatus | null | Promise<UpdateStatus | null>,
): Promise<number> {
  const checks = await runChecks()
  const resolved = (await update) ?? undefined
  const displayedChecks = resolved === undefined ? checks : [versionCheck(resolved), ...checks]
  const failures = checks.filter((check) => check.status === 'fail')
  const failed = failures.length > 0

  if (json) {
    // Only JSON on stdout, so the output can be piped into a parser.
    process.stdout.write(`${JSON.stringify({
      ok: !failed,
      ...(resolved === undefined ? {} : { update: summarizeUpdateStatus(resolved) }),
      checks: displayedChecks,
    }, null, 2)}\n`)
    return failed ? 1 : 0
  }

  const symbol: Record<Status, string> = { ok: '✓', warn: '!', fail: '✗' }
  for (const check of displayedChecks) {
    // Absent beats degraded: a missing tool reads as `✗` whatever its severity,
    // so "not installed" and "installed but unhappy" are told apart at a glance.
    const mark = check.missing === true ? '✗' : symbol[check.status]
    process.stdout.write(`${mark} ${(check.label ?? check.name).padEnd(15)} ${check.detail}\n`)
    if (check.note) {
      process.stdout.write(`  ↳ ${check.note}\n`)
    }
    if (check.status !== 'ok' && check.remedy) {
      process.stdout.write(`  ↳ ${check.remedy}\n`)
    }
  }

  // Named, because a missing optional tool is marked `✗` too, and "the
  // failures above" read as every `✗` on the screen.
  process.stdout.write(failed
    ? `\nLoopTroop cannot run until ${failures.length === 1 ? 'this is' : 'these are'} fixed: `
      + `${failures.map((check) => check.label ?? check.name).join(', ')}.\n`
    : '\nThis machine can run LoopTroop.\n')

  return failed ? 1 : 0
}
