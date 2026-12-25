import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { CommandSpec, RuntimeEnvironment } from '../../shared/commandSpec'
import type { CommandShellKind, HostPlatform } from '../../shared/hostContext'
import { createBoundedOutputCollector } from './commandOutput'
import { planProgramLaunch, programChildEnvironment, resolveTrustedExecutable, resolveTrustedProgram, type TrustedExecutableResolution } from './executablePath'
import { FORCE_KILL_DELAY_MS, PROCESS_ABANDON_GRACE_MS } from './constants'
import { captureProcessGroup, refreshProcessGroup, terminateProcessTreeWithEscalation, type ProcessGroupSnapshot } from './processTree'
import { groupHasOnlyZombies, readProcessStartToken } from './processIdentity'
import { escapesRoot, resolveContainedPath } from './containedPath'
import { createChildEnvironment } from './childEnvironment'
import { throwIfAborted } from '../council/types'
import { registerActiveCommandStop } from '../git/runCommand'

// Guarded with Test-Path so an unset $LASTEXITCODE cannot turn a clean cmdlet
// run into a strict-mode failure. Matches the launcher script in
// phases/executionSetup/runtimeLauncher.ts.
const POWERSHELL_EXIT_CODE_SUFFIX =
  '\nif (Test-Path -LiteralPath variable:\\LASTEXITCODE) { exit $LASTEXITCODE }'

/**
 * ponytail: bounded refresh for a short-lived launcher race. It runs only while the
 * captured leader is still verified and stops when that child exits or the
 * five-second window closes; a descendant created between scans, after that
 * window, or after leader exit remains unproven. A platform job/container would
 * be needed for complete descendant ownership beyond this window.
 */
const PROCESS_GROUP_REFRESH_INTERVAL_MS = 1_000
/** Keep the short-lived-launcher scan bounded for long-running commands. */
const PROCESS_GROUP_REFRESH_WINDOW_MS = 3_000

export interface CommandInvocation {
  bin: string
  args: string[]
}

export interface CommandExecutionResult extends CommandInvocation {
  command: CommandSpec
  cwd: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
}

export interface CommandExecutorOptions {
  platform?: HostPlatform
  env?: NodeJS.ProcessEnv
  shellBinaries?: Partial<Record<CommandShellKind, string>>
  pathExists?: (path: string) => boolean
  spawnProcess?: typeof spawn
  /** Identity seam for tests with invented child pids. */
  readProcessStartToken?: (pid: number) => string | null
  /**
   * Injected by tests, which describe what a command *does* rather than which
   * tools the machine running the suite happens to have installed.
   */
  resolveProgram?: (program: string, context: ProgramResolutionContext) => TrustedExecutableResolution
  runtimeEnvironment?: RuntimeEnvironment
  /** Aborting kills the command's whole process tree; the result then resolves once it is gone. */
  signal?: AbortSignal
}

export function resolveCommandCwd(repoRoot: string, cwd: string): string {
  if (isAbsolute(cwd) || /^[a-zA-Z]:[\\/]/.test(cwd) || cwd.replace(/\\/g, '/').split('/').includes('..')) {
    throw new Error('Command working directory must stay within the repository root')
  }
  try {
    return resolveContainedPath(repoRoot, cwd, { allowMissingParents: true })
  } catch {
    throw new Error('Command working directory must stay within the repository root')
  }
}

function resolvePowerShell(
  pathExists: (path: string) => boolean,
  configured?: string,
): string {
  if (configured) return configured
  return pathExists('/usr/bin/pwsh') ? '/usr/bin/pwsh' : 'powershell.exe'
}

export function buildCommandInvocation(
  command: CommandSpec,
  options: CommandExecutorOptions = {},
): CommandInvocation {
  if (command.mode === 'process') {
    return { bin: command.program, args: command.args }
  }

  const pathExists = options.pathExists ?? existsSync
  if (command.shell === 'cmd') {
    return {
      bin: options.shellBinaries?.cmd ?? options.env?.ComSpec ?? process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', command.script],
    }
  }
  if (command.shell === 'powershell') {
    return {
      bin: resolvePowerShell(pathExists, options.shellBinaries?.powershell),
      // Windows PowerShell 5.1 reports its own status from -Command, not the
      // status of the last native program, so `node -e "process.exit(4)"`
      // arrives as 1. Re-exporting $LASTEXITCODE restores the real code. It is
      // $null when no native program ran, and `exit $null` is exit 0, so
      // pure-cmdlet scripts keep their previous behaviour.
      args: [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `${command.script}${POWERSHELL_EXIT_CODE_SUFFIX}`,
      ],
    }
  }
  return {
    bin: options.shellBinaries?.posix ?? (pathExists('/bin/sh') ? '/bin/sh' : 'sh'),
    args: ['-c', command.script],
  }
}

/** Whether a detached POSIX child, or anything it started in its group, still runs. */
function hasLiveGroup(pid: number | undefined, platform: HostPlatform): boolean {
  if (pid === undefined || platform === 'windows') return false
  try {
    process.kill(-pid, 0)
    return !groupHasOnlyZombies(pid)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export interface ProgramResolutionContext {
  /** The child's environment, PATH prepends included. */
  env: NodeJS.ProcessEnv
  /**
   * The daemon's own environment, where the trust policy is read: the override,
   * the Windows system root, `PATHEXT` and `ComSpec`. Never the child's — a
   * plan's `command.env` could otherwise set `LOOPTROOP_TRUSTED_EXECUTABLE_DIRS`
   * and vouch for any directory it liked. Defaults to `process.env`.
   */
  policyEnv?: NodeJS.ProcessEnv
  /** The command's working directory, already proven to be inside the repository. */
  cwd: string
  repoRoot: string
}

/**
 * Which file a command's program names.
 *
 * Three shapes, and the middle one is the reason this is not a single call:
 *
 * - **A bare name** (`npm`, `pre-commit`) is resolved through the trusted
 *   directory list against *the child's* environment, not the daemon's — the
 *   plan's `pathPrepend` puts a project's own `node_modules/.bin` on that PATH,
 *   and resolving against `process.env` would refuse every project-local tool
 *   while claiming to support them.
 * - **A relative path** (`./tools/check`, `tools\check.exe`) is resolved
 *   against the command's working directory and required to stay inside the
 *   repository. Letting it resolve against whatever the daemon's current
 *   directory happens to be is how the path-separator exception turns into a
 *   second injection route — the containment check is the point, not a
 *   formality.
 * - **An absolute path** is taken as an executable file, if it is one and it
 *   passes the ownership rule. No containment check: a plan naming
 *   `/usr/bin/make` is naming a tool, not escaping a root, and a
 *   repository-containment rule would refuse every one of them. This departs
 *   from the cleanup plan's text, which reads containment onto every
 *   path-shaped program.
 *
 * Where these programs come from, since it decides how much the rules above
 * are worth: an execution setup plan is **written by a model** and approved by
 * a person at a gate. It is not the project's own configuration. Refusing
 * absolute programs would still buy nothing, because the same approved plan can
 * say `mode: 'shell'` and run any script at all — and inside a shell script,
 * `sh` resolves the tools itself, against the child's PATH, with none of these
 * checks. The approval gate is the control for what a plan runs; this function
 * only stops PATH, the working directory, or a link from quietly choosing a
 * different file than the one the plan named.
 */
export function resolveCommandProgram(
  program: string,
  context: ProgramResolutionContext,
): TrustedExecutableResolution {
  const hasSeparator = /[\\/]/.test(program)
  const trust = { env: context.env, policyEnv: context.policyEnv }
  if (!hasSeparator) return resolveTrustedExecutable(program, trust)
  if (isAbsolute(program)) return resolveTrustedProgram(program, trust)

  let contained: string
  try {
    // Check the absolute candidate against both root spellings: cwd is already
    // canonical, while an attached repository may still be named by an alias.
    contained = resolve(context.cwd, program)
    resolveContainedPath(context.repoRoot, contained, { allowMissingParents: true })
  } catch {
    // Refused, not missing: a caller that falls back on "not found" must not
    // fall back onto a program that points out of the repository.
    return { reason: `Command program must stay within the repository root: ${program}`, refusedAt: program }
  }
  const resolution = resolveTrustedProgram(contained, trust)
  if (resolution.path === undefined) return resolution
  // Checked again *after* `realpath`, against the repository's own real path.
  // The lexical check above passes `tools/check`, and `resolveTrustedProgram`
  // then follows it — so a link at `tools/check` pointing at `/tmp/anything`
  // passed containment and ran outside the repository. The root is
  // canonicalised too, or a repository reached through a symlinked parent (the
  // macOS `/var` → `/private/var` case) would reject its own files.
  const root = realpathOrSelf(context.repoRoot)
  // `target`, not `path`: the resolver spawns the entry it found — a tool may
  // work out where it lives from how it was started — so `path` is the link and
  // only `target` says where it leads.
  const leadsTo = resolution.target ?? resolution.path
  if (relative(root, leadsTo) === '' || escapesRoot(root, leadsTo)) {
    return { reason: `Command program must stay within the repository root: ${program} leads to ${leadsTo}`, refusedAt: contained }
  }
  return resolution
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

/**
 * The command interpreter a Windows command script is run with.
 *
 * Resolved like any other program, and from the daemon's environment: `ComSpec`
 * names it when Windows set it, and is held to the same rules as a program a
 * plan names by path; otherwise `cmd.exe` is found through the system
 * directories. There is no bare-name fallback — handing `cmd.exe` to the
 * operating system's own search after the resolver declined is the one lookup
 * this module exists to avoid — and a plan's `command.env` cannot choose it.
 */
function commandInterpreter(
  resolveProgram: (program: string, context: ProgramResolutionContext) => TrustedExecutableResolution,
  context: ProgramResolutionContext,
): TrustedExecutableResolution {
  const policyEnv = context.policyEnv ?? process.env
  const named = policyEnv.ComSpec?.trim() || policyEnv.COMSPEC?.trim()
  return resolveProgram(named || 'cmd.exe', { ...context, env: policyEnv })
}

export async function executeCommand(
  command: CommandSpec,
  input: CommandExecutorOptions & { repoRoot: string },
): Promise<CommandExecutionResult> {
  throwIfAborted(input.signal)
  const startedAt = Date.now()
  const cwd = resolveCommandCwd(input.repoRoot, command.cwd)
  const invocation = buildCommandInvocation(command, input)
  const platform = input.platform ?? (
    process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'
  )
  const spawnProcess = input.spawnProcess ?? spawn
  const baseEnvironment = input.env ?? process.env
  const pathSeparator = platform === 'windows' ? ';' : ':'
  const pathPrepend = input.runtimeEnvironment?.pathPrepend.map((path) =>
    resolveCommandCwd(input.repoRoot, path),
  ) ?? []
  const environment = {
    ...baseEnvironment,
    ...input.runtimeEnvironment?.variables,
    ...command.env,
  }
  if (pathPrepend.length > 0) {
    // Prepended to the PATH the command will actually get, which is the merged
    // one: reading the base environment here discarded a `PATH` the command or
    // the runtime variables had set on purpose.
    environment.PATH = [
      ...pathPrepend,
      environment.PATH ?? environment.Path ?? '',
    ].filter(Boolean).join(pathSeparator)
  }
  const childEnvironment = createChildEnvironment(environment, platform === 'windows')

  // Resolved after the environment is built, so a project-local tool put on the
  // child's PATH by `pathPrepend` is found the way the child would find it.
  // A program that cannot be resolved ends as a run that could not start:
  // exit code null with the reason on stderr, which is byte-for-byte the shape
  // a spawn error already produced for a missing tool.
  const resolveProgram = input.resolveProgram ?? resolveCommandProgram
  // The daemon's environment, before the plan's variables are merged in: that
  // is where the trust policy is read.
  const context = { env: childEnvironment, policyEnv: baseEnvironment, cwd, repoRoot: input.repoRoot }
  const resolvedProgram = resolveProgram(invocation.bin, context)
  if (resolvedProgram.path === undefined) {
    return {
      command,
      cwd,
      ...invocation,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: resolvedProgram.reason,
      durationMs: Date.now() - startedAt,
      timedOut: false,
    }
  }

  // The resolver returns `npm.cmd` for `npm` on Windows, because that is what
  // `npm` is there, and Node refuses to launch a command script directly — a
  // process-mode `npm test` resolved correctly and then failed with EINVAL. The
  // shared launcher starts it through cmd.exe, found through the same seam as
  // the program, with every argument escaped for cmd.exe.
  const launchPlatform = platform === 'windows' ? 'win32' : platform === 'macos' ? 'darwin' : 'linux'
  const launch = planProgramLaunch(resolvedProgram.path, invocation.args, {
    platform: launchPlatform,
    // What cmd.exe will run with, the plan's variables included: they decide
    // what a `%…%` in an argument could expand to.
    env: childEnvironment,
    resolveInterpreter: () => commandInterpreter(resolveProgram, context),
  })
  if (launch.reason !== undefined) {
    return {
      command,
      cwd,
      ...invocation,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: launch.reason,
      durationMs: Date.now() - startedAt,
      timedOut: false,
    }
  }

  // Node escapes quotes as `\"`, which cmd.exe does not understand. `/s` makes
  // it strip exactly this outer pair and read the script as written.
  const isCmdScript = command.mode === 'shell' && command.shell === 'cmd' && !launch.windowsVerbatimArguments
  const spawnArgs = isCmdScript ? [...launch.args.slice(0, -1), `"${command.script}"`] : launch.args

  return await new Promise<CommandExecutionResult>((resolveExecution) => {
    const child = spawnProcess(launch.file, spawnArgs, {
      cwd,
      env: programChildEnvironment(launch.file, childEnvironment, launchPlatform),
      windowsVerbatimArguments: isCmdScript || launch.windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: platform !== 'windows',
    })
    // Capture identity at the spawn boundary only for commands that have a
    // timeout or a signal. Ordinary commands never enter the termination path,
    // so a synchronous platform lookup must not delay their first output or error.
    // The deadline and all handlers are installed before this bounded lookup;
    // if the leader exits before escalation, the captured group still proves
    // ownership of any surviving descendants.
    let childStartToken: string | null = null
    let capturedGroup: ProcessGroupSnapshot | null = null
    const stdoutCollector = createBoundedOutputCollector()
    const stderrCollector = createBoundedOutputCollector()
    let settled = false
    let timedOut = false
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    let abandonHandle: ReturnType<typeof setTimeout> | undefined
    let groupRefreshHandle: ReturnType<typeof setInterval> | undefined
    let groupRefreshStopHandle: ReturnType<typeof setTimeout> | undefined

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (abandonHandle) clearTimeout(abandonHandle)
      if (groupRefreshHandle) clearInterval(groupRefreshHandle)
      if (groupRefreshStopHandle) clearTimeout(groupRefreshStopHandle)
      input.signal?.removeEventListener('abort', stop)
      // After a stop, descendants can outlive the child until the escalation kills
      // them; the shutdown drain owns them until then.
      if (abandonHandle && hasLiveGroup(child.pid, platform)) {
        setTimeout(unregisterStop, FORCE_KILL_DELAY_MS + PROCESS_ABANDON_GRACE_MS).unref()
      } else {
        unregisterStop()
      }
      resolveExecution({
        command,
        cwd,
        ...invocation,
        exitCode,
        signal,
        stdout: stdoutCollector.end(),
        stderr: stderrCollector.end(),
        durationMs: Date.now() - startedAt,
        timedOut,
      })
    }

    child.stdout?.on('data', (chunk: Buffer | string) => stdoutCollector.append(chunk))
    child.stderr?.on('data', (chunk: Buffer | string) => stderrCollector.append(chunk))
    child.on('error', (error) => {
      // Through the collector so a spawn failure cannot push stderr past the cap.
      stderrCollector.appendText(error.message)
      finish(null, null)
    })
    child.on('close', finish)

    // Without a captured group (macOS), the escalation ends with the leader and a
    // descendant that ignores SIGTERM would survive. A group id cannot be reused while
    // the group has members, so watching it from the leader's exit on keeps it ours.
    const killLeftGroup = (forceAt: number) => {
      const watch = setInterval(() => {
        if (hasLiveGroup(child.pid, platform)) {
          if (Date.now() < forceAt) return
          try { process.kill(-child.pid!, 'SIGKILL') } catch { /* already gone */ }
        }
        clearInterval(watch)
      }, 50)
      watch.unref()
    }

    const stop = () => {
      if (settled || abandonHandle) return
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (platform !== 'windows' && capturedGroup === null && input.spawnProcess === undefined
        && child.exitCode === null && child.signalCode === null) {
        const forceAt = Date.now() + FORCE_KILL_DELAY_MS
        child.once('exit', () => killLeftGroup(forceAt))
      }
      // Killing the tree is a request, not a guarantee, so stopping has to
      // be able to end without one. `close` fires only once every pipe is
      // closed, and a grandchild that outlives `taskkill` keeps them open —
      // which is how a 200 ms command sat unresolved until the caller's own
      // deadline. Reported as what stopped it, with whatever output arrived.
      abandonHandle = setTimeout(() => {
        child.unref()
        finish(null, 'SIGKILL')
      }, FORCE_KILL_DELAY_MS + PROCESS_ABANDON_GRACE_MS)
      abandonHandle.unref?.()
      if (capturedGroup !== null) capturedGroup = refreshProcessGroup(capturedGroup)
      if (capturedGroup === null) {
        terminateProcessTreeWithEscalation(child, platform, childStartToken)
      } else {
        terminateProcessTreeWithEscalation(child, platform, childStartToken, capturedGroup)
      }
    }

    const unregisterStop = registerActiveCommandStop(async () => {
      stop()
      // A dead child with live descendants is only killed by the delayed
      // escalation, which this process must stay alive for.
      const deadline = Date.now() + FORCE_KILL_DELAY_MS + PROCESS_ABANDON_GRACE_MS
      while ((!settled || hasLiveGroup(child.pid, platform)) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      if (hasLiveGroup(child.pid, platform)) {
        throw new Error(`Processes started by command ${child.pid} are still running, so shutdown is incomplete.`)
      }
      unregisterStop()
    })

    if (command.timeoutMs || input.signal) {
      if (command.timeoutMs) {
        timeoutHandle = setTimeout(() => {
          timedOut = true
          stop()
        }, command.timeoutMs)
      }
      input.signal?.addEventListener('abort', stop, { once: true })

      if (child.pid !== undefined) {
        // An injected spawn seam carries invented pids in tests. Do not ask the
        // host identity helper about them; production uses the real child path.
        // PowerShell-backed identity is a synchronous, 20-second-bounded
        // operation on Windows. A live ChildProcess handle already proves the
        // direct target, and the Windows tree-kill path can walk that handle's
        // descendants, so defer the expensive identity probe rather than
        // blocking every timed command at spawn.
        childStartToken = input.readProcessStartToken
          ? input.readProcessStartToken(child.pid)
          : (input.spawnProcess === undefined && platform !== 'windows'
              ? readProcessStartToken(child.pid)
              : null)
        // An injected spawner or identity reader may describe an invented pid,
        // so only capture the real host process group on the default path.
        if (childStartToken !== null
          && input.spawnProcess === undefined
          && input.readProcessStartToken === undefined) {
          capturedGroup = captureProcessGroup(child.pid, platform, childStartToken)
          if (capturedGroup !== null) {
            groupRefreshHandle = setInterval(() => {
              if (capturedGroup !== null) capturedGroup = refreshProcessGroup(capturedGroup)
            }, PROCESS_GROUP_REFRESH_INTERVAL_MS)
            groupRefreshHandle.unref?.()
            groupRefreshStopHandle = setTimeout(() => {
              if (groupRefreshHandle) clearInterval(groupRefreshHandle)
            }, PROCESS_GROUP_REFRESH_WINDOW_MS)
            groupRefreshStopHandle.unref?.()
            child.once('exit', () => {
              if (groupRefreshHandle) clearInterval(groupRefreshHandle)
              if (groupRefreshStopHandle) clearTimeout(groupRefreshStopHandle)
            })
          }
        }
      }
    }
  })
}
