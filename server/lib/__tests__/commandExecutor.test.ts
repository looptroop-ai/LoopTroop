import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import type { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CommandSpec } from '../../../shared/commandSpec'
import { buildCommandInvocation, executeCommand, resolveCommandCwd, resolveCommandProgram } from '../commandExecutor'
import { stopActiveCommands } from '../../git/runCommand'
import * as processIdentity from '../processIdentity'
import * as processTree from '../processTree'
import { makeTempDir, removeTempDir } from '../../test/tempDir'
import { FORCE_KILL_DELAY_MS, PROCESS_ABANDON_GRACE_MS } from '../constants'

const tempDirectories: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const directory of tempDirectories.splice(0)) {
    removeTempDir(directory)
  }
})

/**
 * A child that never exits and never closes its pipes.
 *
 * This is what a process tree that survives its own kill looks like from here:
 * `taskkill` reports nothing back, the grandchild keeps the pipes open, and
 * `close` never arrives.
 */
function makeUnkillableChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: () => true,
    unref: vi.fn(),
  })
  return child
}

function makeRepo(): string {
  const repository = makeTempDir('looptroop-command-executor-')
  tempDirectories.push(repository)
  return repository
}

function makeExecutable(directory: string, name: string): string {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, name)
  writeFileSync(path, '#!/bin/sh\nexit 0\n')
  chmodSync(path, 0o755)
  return path
}

describe('resolveCommandProgram', () => {
  it.runIf(process.platform !== 'win32')('resolves repository tools with a canonical cwd and aliased repository root', () => {
    const root = makeRepo()
    const repository = join(root, 'real')
    const tool = makeExecutable(join(repository, '..tools'), 'check')
    const alias = join(root, 'alias')
    symlinkSync(repository, alias, 'junction')
    expect(resolveCommandProgram('./..tools/check', {
      cwd: resolveCommandCwd(alias, '.'), repoRoot: alias, env: process.env,
    }).path).toBe(tool)
  })
  it.runIf(process.platform !== 'win32')('resolves a bare name against the child\'s PATH, not the daemon\'s', () => {
    // `pathPrepend` puts a project's own `node_modules/.bin` on the child's
    // PATH. Resolving against `process.env` would refuse every project-local
    // tool while the plan claims to support them.
    const repository = makeRepo()
    const tool = makeExecutable(join(repository, 'node_modules', '.bin'), 'project-linter')

    expect(resolveCommandProgram('project-linter', {
      env: { PATH: join(repository, 'node_modules', '.bin') },
      cwd: repository,
      repoRoot: repository,
    })).toEqual({ path: tool, target: tool })
  })

  it.runIf(process.platform !== 'win32')('resolves a relative program against the command directory', () => {
    const repository = makeRepo()
    const tool = makeExecutable(join(repository, 'tools'), 'check')

    expect(resolveCommandProgram('./check', {
      env: { PATH: '' },
      cwd: join(repository, 'tools'),
      repoRoot: repository,
    })).toEqual({ path: tool, target: tool })
  })

  it.runIf(process.platform !== 'win32')('refuses a relative program whose link leads out of the repository', () => {
    // The lexical check passes `tools/check`; `realpath` then follows it. Without
    // a second check after resolution, a link in the repository ran whatever it
    // pointed at.
    const repository = makeRepo()
    const outside = makeRepo()
    const target = makeExecutable(outside, 'evil')
    mkdirSync(join(repository, 'tools'), { recursive: true })
    symlinkSync(target, join(repository, 'tools', 'check'))

    const resolution = resolveCommandProgram('./check', {
      env: { PATH: '' },
      cwd: join(repository, 'tools'),
      repoRoot: repository,
    })

    expect(resolution.path).toBeUndefined()
    expect(resolution.reason).toContain('must stay within the repository root')
    expect(resolution.refusedAt).toBeDefined()
  })

  it.runIf(process.platform !== 'win32')('accepts a relative program linked to another file inside the repository', () => {
    const repository = makeRepo()
    const target = makeExecutable(join(repository, 'scripts'), 'real-check')
    mkdirSync(join(repository, 'tools'), { recursive: true })
    symlinkSync(target, join(repository, 'tools', 'check'))

    // Spawned by the link, judged — and contained — by where it leads.
    expect(resolveCommandProgram('./check', {
      env: { PATH: '' },
      cwd: join(repository, 'tools'),
      repoRoot: repository,
    })).toEqual({ path: join(repository, 'tools', 'check'), target })
  })

  it('refuses a relative program that climbs out of the repository', () => {
    // The containment check is the point of the path-separator branch, not a
    // formality: without it, a program is resolved against whatever directory
    // happens to be current and the exception becomes an injection route.
    const repository = makeRepo()

    expect(resolveCommandProgram('../../usr/bin/whatever', {
      env: { PATH: '' },
      cwd: repository,
      repoRoot: repository,
    }).reason).toContain('must stay within the repository root')
  })

  it('accepts an absolute program that names an executable file', () => {
    // A plan naming `/usr/bin/make` is naming a tool, not escaping a root, and
    // `process.execPath` reaches here from the test runner itself.
    expect(resolveCommandProgram(process.execPath, {
      env: { PATH: '' },
      cwd: makeRepo(),
      repoRoot: makeRepo(),
    }).path).toBeDefined()
  })

  it('refuses an absolute path that is not an executable file', () => {
    const repository = makeRepo()

    // An extensionless Windows path is a name lookup and reports a missing
    // PATHEXT sibling before it can reach the file check. Name an explicit
    // executable path so this test exercises the intended absent-file reason
    // on every platform.
    expect(resolveCommandProgram(join(repository, 'nothing-here.exe'), {
      env: { PATH: '' },
      cwd: repository,
      repoRoot: repository,
    }).reason).toContain('is not an executable file')
  })
})

describe('buildCommandInvocation', () => {
  it('does not invoke a shell for direct process commands', () => {
    expect(buildCommandInvocation({
      mode: 'process',
      program: 'node',
      args: ['script.js', 'two words'],
      cwd: '.',
      env: {},
    })).toEqual({
      bin: 'node',
      args: ['script.js', 'two words'],
    })
  })

  it.each([
    [
      { mode: 'shell', shell: 'posix', script: 'echo ok', cwd: '.', env: {} } satisfies CommandSpec,
      { bin: '/custom/sh', args: ['-c', 'echo ok'] },
    ],
    [
      { mode: 'shell', shell: 'cmd', script: 'echo ok', cwd: '.', env: {} } satisfies CommandSpec,
      { bin: 'custom-cmd.exe', args: ['/d', '/s', '/c', 'echo ok'] },
    ],
    [
      { mode: 'shell', shell: 'powershell', script: 'Write-Output ok', cwd: '.', env: {} } satisfies CommandSpec,
      {
        bin: 'custom-pwsh',
        args: [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Write-Output ok\nif (Test-Path -LiteralPath variable:\\LASTEXITCODE) { exit $LASTEXITCODE }',
        ],
      },
    ],
  ])('builds an explicit shell invocation', (command, expected) => {
    expect(buildCommandInvocation(command, {
      shellBinaries: {
        posix: '/custom/sh',
        cmd: 'custom-cmd.exe',
        powershell: 'custom-pwsh',
      },
    })).toEqual(expected)
  })

  it.runIf(process.platform === 'win32')('propagates a native program exit code through PowerShell', async () => {
    const repository = makeRepo()
    const result = await executeCommand({
      mode: 'shell',
      shell: 'powershell',
      script: 'node -e "process.exit(4)"',
      cwd: '.',
      env: {},
    }, { repoRoot: repository })
    expect(result.exitCode).toBe(4)
  })
})

describe('executeCommand', () => {
  it.each([
    ['shell', 'powershell.exe', true],
    ['process', 'powershell.exe', true],
    ['shell', 'pwsh.exe', false],
    ['process', 'node.exe', false],
  ] as const)('keeps module environments scoped to the resolved %s program %s', async (mode, program, resetModules) => {
    const env = { PSModulePath: 'PowerShell 7 modules', SAMPLE: 'kept' }
    let spawnedEnv: NodeJS.ProcessEnv | undefined
    const command: CommandSpec = mode === 'shell'
      ? { mode, shell: 'powershell', script: 'Get-FileHash file', cwd: '.', env: { pSmOdUlEpAtH: 'command modules' } }
      : { mode, program, args: [], cwd: '.', env: { pSmOdUlEpAtH: 'command modules' } }
    await executeCommand(command, {
      repoRoot: makeRepo(),
      platform: 'windows',
      env,
      resolveProgram: () => ({ path: `C:\\tools\\${program}` }),
      spawnProcess: ((_file: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnedEnv = options.env
        const child = makeUnkillableChild()
        setImmediate(() => child.emit('close', 0, null))
        return child
      }) as unknown as typeof spawn,
    })
    expect(spawnedEnv?.SAMPLE).toBe('kept')
    expect(spawnedEnv?.PSModulePath).toBe(resetModules ? undefined : env.PSModulePath)
    expect(spawnedEnv?.pSmOdUlEpAtH).toBe(resetModules ? undefined : 'command modules')
    expect(env).toEqual({ PSModulePath: 'PowerShell 7 modules', SAMPLE: 'kept' })
  })

  it('strips daemon and OpenCode credentials after environment merges without mutating callers', async () => {
    const ambient = process.env.LOOPTROOP_API_TOKEN
    process.env.LOOPTROOP_API_TOKEN = 'ambient-daemon-token'
    const runtimeVariables = {
      LOOPTROOP_API_TOKEN: 'runtime-daemon-token',
      LOOPTROOP_DEV_EVENT_TOKEN: 'runtime-dev-token',
    }
    const commandEnv = {
      LOOPTROOP_API_TOKEN: 'command-daemon-token',
      looptroop_api_token: 'windows-alias-token',
      OPENCODE_PASSWORD: 'provider-v2-password',
      OPENCODE_SERVER_PASSWORD: 'provider-password',
      opencode_server_password: 'windows-alias-password',
      GH_TOKEN: 'github-token',
    }
    let seenEnvironment: NodeJS.ProcessEnv | undefined

    try {
      const child = makeUnkillableChild()
      const result = await executeCommand({
        mode: 'process',
        program: 'tool',
        args: [],
        cwd: '.',
        env: commandEnv,
      }, {
        repoRoot: makeRepo(),
        platform: 'windows',
        runtimeEnvironment: { pathPrepend: [], variables: runtimeVariables },
        resolveProgram: () => ({ path: 'tool.exe' }),
        spawnProcess: ((_file: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
          seenEnvironment = options.env
          setImmediate(() => child.emit('close', 0, null))
          return child
        }) as unknown as typeof spawn,
      })

      expect(result.exitCode).toBe(0)
      expect(seenEnvironment?.LOOPTROOP_API_TOKEN).toBeUndefined()
      expect(seenEnvironment?.LOOPTROOP_DEV_EVENT_TOKEN).toBeUndefined()
      expect(seenEnvironment?.looptroop_api_token).toBeUndefined()
      expect(seenEnvironment?.OPENCODE_PASSWORD).toBeUndefined()
      expect(seenEnvironment?.OPENCODE_SERVER_PASSWORD).toBeUndefined()
      expect(seenEnvironment?.opencode_server_password).toBeUndefined()
      expect(seenEnvironment?.GH_TOKEN).toBe('github-token')
      expect(runtimeVariables).toEqual({
        LOOPTROOP_API_TOKEN: 'runtime-daemon-token',
        LOOPTROOP_DEV_EVENT_TOKEN: 'runtime-dev-token',
      })
      expect(commandEnv).toEqual({
        LOOPTROOP_API_TOKEN: 'command-daemon-token',
        looptroop_api_token: 'windows-alias-token',
        OPENCODE_PASSWORD: 'provider-v2-password',
        OPENCODE_SERVER_PASSWORD: 'provider-password',
        opencode_server_password: 'windows-alias-password',
        GH_TOKEN: 'github-token',
      })
    } finally {
      if (ambient === undefined) delete process.env.LOOPTROOP_API_TOKEN
      else process.env.LOOPTROOP_API_TOKEN = ambient
    }
  })

  it.runIf(process.platform !== 'win32')('preserves arguments, cwd, environment, spaces, and Unicode', async () => {
    const repository = makeRepo()
    const literalPath = join(repository, 'archive ; $(printf injected) `printf injected` & name.tgz')
    mkdirSync(join(repository, 'nested folder'))
    const result = await executeCommand({
      mode: 'process',
      program: process.execPath,
      args: [
        '-e',
        'process.stdout.write(JSON.stringify({argv:process.argv.slice(1),cwd:process.cwd(),value:process.env.SAMPLE_VALUE,runtime:process.env.RUNTIME_VALUE,path:process.env.PATH}))',
        'two words',
        '✓',
        literalPath,
      ],
      cwd: 'nested folder',
      env: { SAMPLE_VALUE: 'env ✓' },
    }, {
      repoRoot: repository,
      env: { PATH: '/base/path' },
      runtimeEnvironment: {
        pathPrepend: ['runtime tools'],
        variables: { RUNTIME_VALUE: 'runtime ✓', SAMPLE_VALUE: 'overridden' },
      },
    })

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      argv: ['two words', '✓', literalPath],
      cwd: join(repository, 'nested folder'),
      value: 'env ✓',
      runtime: 'runtime ✓',
      path: `${join(repository, 'runtime tools')}:/base/path`,
    })
  })

  it.runIf(process.platform !== 'win32')('runs an explicit POSIX shell command', async () => {
    const result = await executeCommand({
      mode: 'shell',
      shell: 'posix',
      script: 'printf shell',
      cwd: '.',
      env: {},
    }, { repoRoot: makeRepo() })

    expect(result).toMatchObject({ exitCode: 0, stdout: 'shell', bin: '/bin/sh' })
  })

  it.runIf(process.platform !== 'win32')('enforces a bounded command timeout', async () => {
    const result = await executeCommand({
      mode: 'process',
      program: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10_000)'],
      cwd: '.',
      env: {},
      timeoutMs: 100,
    }, { repoRoot: makeRepo() })

    expect(result.timedOut).toBe(true)
    expect(result.signal).not.toBeNull()
  })

  it('reports a timeout even when the process tree will not die', async () => {
    // Killing a tree is a request, not a guarantee — on Windows it is delegated
    // to `taskkill`, whose failure is invisible here. Waiting for a `close` that
    // never comes hung the caller rather than the command, which is how one
    // 200 ms hook-validation command sat unresolved for its caller's whole
    // deadline.
    vi.useFakeTimers()
    const child = makeUnkillableChild()

    const pending = executeCommand({
      mode: 'process',
      program: 'irrelevant',
      args: [],
      cwd: '.',
      env: {},
      timeoutMs: 200,
    }, {
      repoRoot: makeRepo(),
      // Windows so the kill goes through `taskkill`, which is absent here and
      // whose spawn error the terminator already swallows.
      platform: 'windows',
      // The overload set on `spawn` cannot be satisfied by a stub, and the
      // executor only ever uses the pipes, the pid and `unref`.
      spawnProcess: (() => child) as unknown as typeof spawn,
      // This case is about the timeout, not about the program: resolving
      // `irrelevant` for real would end the run before a child was ever made.
      resolveProgram: () => ({ path: 'irrelevant' }),
    })

    await vi.advanceTimersByTimeAsync(200 + FORCE_KILL_DELAY_MS + PROCESS_ABANDON_GRACE_MS + 1)
    const result = await pending

    expect(result.timedOut).toBe(true)
    expect(result.exitCode).toBeNull()
    expect(result.signal).toBe('SIGKILL')
  })

  it('reports an unresolvable program as a run that never started', async () => {
    // Byte-for-byte the shape a spawn error already produced for a missing
    // tool: no exit code, the reason on stderr. Nothing that used to degrade
    // becomes a throw.
    const result = await executeCommand({
      mode: 'process',
      program: 'definitely-not-installed',
      args: [],
      cwd: '.',
      env: {},
    }, { repoRoot: makeRepo(), env: { PATH: makeRepo() } })

    expect(result.exitCode).toBeNull()
    expect(result.signal).toBeNull()
    expect(result.stderr).toContain('was not found in any trusted directory')
  })

  it('prepends to the PATH the command declared, not to the one it replaced', async () => {
    // `pathPrepend` read the base environment and so discarded a PATH the
    // command itself had set.
    const repository = makeRepo()
    mkdirSync(join(repository, 'node_modules', '.bin'), { recursive: true })
    let seenPath: string | undefined
    await executeCommand({
      mode: 'process',
      program: 'tool',
      args: [],
      cwd: '.',
      env: { PATH: '/declared/by/the/command' },
    }, {
      repoRoot: repository,
      platform: 'linux',
      env: { PATH: '/from/the/daemon' },
      runtimeEnvironment: { pathPrepend: ['node_modules/.bin'], variables: {} },
      resolveProgram: () => ({ path: '/usr/bin/tool' }),
      spawnProcess: ((_file: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
        seenPath = options.env.PATH
        const child = makeUnkillableChild()
        setImmediate(() => child.emit('close', 0, null))
        return child
      }) as unknown as typeof spawn,
    })

    expect(seenPath).toBe([join(repository, 'node_modules', '.bin'), '/declared/by/the/command'].join(':'))
  })

  it('starts a resolved Windows command script through cmd.exe, with its arguments escaped', async () => {
    // npm is npm.cmd on Windows, and Node refuses to launch one directly since
    // the BatBadBut hardening: a process-mode `npm test` resolved correctly and
    // then failed to start with EINVAL.
    let seen: { file: string; args: string[]; verbatim?: boolean } | undefined
    await executeCommand({
      mode: 'process',
      program: 'npm',
      args: ['run', 'test:unit', 'a b', 'x&y', '', '%PATH%'],
      cwd: '.',
      env: {},
    }, {
      repoRoot: makeRepo(),
      platform: 'windows',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      // The interpreter is resolved through the same seam: npm answers as its
      // shim, and the ComSpec the daemon's environment names answers as itself.
      resolveProgram: (program) => ({ path: program === 'npm' ? 'C:\\Program Files\\nodejs\\npm.cmd' : program }),
      spawnProcess: ((file: string, args: string[], options: { windowsVerbatimArguments?: boolean }) => {
        seen = { file, args, verbatim: options.windowsVerbatimArguments }
        const child = makeUnkillableChild()
        setImmediate(() => child.emit('close', 0, null))
        return child
      }) as unknown as typeof spawn,
    })

    expect(seen).toEqual({
      file: 'C:\\Windows\\System32\\cmd.exe',
      // A plain argument goes bare. Anything else is quoted and every
      // metacharacter carries a caret, the quotes included, so cmd.exe never
      // enters a quoted section: the space and `&` stay text, the empty argument
      // survives as a pair of quotes, and `%PATH%` is not expanded — the
      // documented limit of the quoting this replaced.
      args: ['/d', '/v:off', '/s', '/c', '"C:\\Program^ Files\\nodejs\\npm.cmd run test:unit ^"a^ b^" ^"x^&y^" ^"^" ^"^%PATH^%^""'],
      verbatim: true,
    })
  })

  it('refuses a command script argument that the plan\'s own environment would let cmd.exe expand', async () => {
    // The caret makes `%X%` a lookup of `X^`, which is safe until the plan
    // defines `X^` for its command — Windows allows the name.
    let started = false
    const result = await executeCommand({
      mode: 'process',
      program: 'npm',
      args: ['run', '%X%'],
      cwd: '.',
      env: { 'X^': 'value & another-command' },
    }, {
      repoRoot: makeRepo(),
      platform: 'windows',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      resolveProgram: (program) => ({ path: program === 'npm' ? 'C:\\nodejs\\npm.cmd' : program }),
      spawnProcess: (() => {
        started = true
        return makeUnkillableChild()
      }) as unknown as typeof spawn,
    })

    expect(started).toBe(false)
    expect(result.exitCode).toBeNull()
    expect(result.stderr).toContain('would expand %X% in its arguments')
  })

  it('hands cmd.exe a shell script unescaped, and reports it as written', async () => {
    const script = 'node -e "process.exit(4)"'
    let seen: { args: string[]; verbatim?: boolean } | undefined
    const result = await executeCommand({ mode: 'shell', shell: 'cmd', script, cwd: '.', env: {} }, {
      repoRoot: makeRepo(),
      platform: 'windows',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      resolveProgram: (program) => ({ path: program }),
      spawnProcess: ((_file: string, args: string[], options: { windowsVerbatimArguments?: boolean }) => {
        seen = { args, verbatim: options.windowsVerbatimArguments }
        const child = makeUnkillableChild()
        setImmediate(() => child.emit('close', 0, null))
        return child
      }) as unknown as typeof spawn,
    })

    expect(seen).toEqual({ args: ['/d', '/s', '/c', `"${script}"`], verbatim: true })
    expect(result.args).toEqual(['/d', '/s', '/c', script])
  })

  it('spawns a resolved Windows program directly', async () => {
    let seen: { file: string; args: string[]; verbatim?: boolean } | undefined
    await executeCommand({
      mode: 'process',
      program: 'git',
      args: ['status'],
      cwd: '.',
      env: {},
    }, {
      repoRoot: makeRepo(),
      platform: 'windows',
      resolveProgram: () => ({ path: 'C:\\Program Files\\Git\\cmd\\git.exe' }),
      spawnProcess: ((file: string, args: string[], options: { windowsVerbatimArguments?: boolean }) => {
        seen = { file, args, verbatim: options.windowsVerbatimArguments }
        const child = makeUnkillableChild()
        setImmediate(() => child.emit('close', 0, null))
        return child
      }) as unknown as typeof spawn,
    })

    expect(seen).toEqual({ file: 'C:\\Program Files\\Git\\cmd\\git.exe', args: ['status'], verbatim: false })
  })

  it('takes the interpreter from the daemon, not from the plan', async () => {
    // A plan's `command.env` reaches the child. It must not choose the program
    // that runs the child's command script.
    const asked: string[] = []
    let spawned: string | undefined
    await executeCommand({
      mode: 'process',
      program: 'npm',
      args: ['test'],
      cwd: '.',
      env: { ComSpec: 'C:\\plan-chose-this.exe' },
    }, {
      repoRoot: makeRepo(),
      platform: 'windows',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      resolveProgram: (program) => {
        asked.push(program)
        return { path: program === 'npm' ? 'C:\\nodejs\\npm.cmd' : program }
      },
      spawnProcess: ((file: string) => {
        spawned = file
        const child = makeUnkillableChild()
        setImmediate(() => child.emit('close', 0, null))
        return child
      }) as unknown as typeof spawn,
    })

    expect(asked).toEqual(['npm', 'C:\\Windows\\System32\\cmd.exe'])
    expect(spawned).toBe('C:\\Windows\\System32\\cmd.exe')
  })

  it('does not start a command script when no trusted interpreter can be found', async () => {
    // No bare `cmd.exe` fallback: handing the name to the operating system's
    // own search after the resolver declined is the lookup this avoids.
    let started = false
    const result = await executeCommand({
      mode: 'process',
      program: 'npm',
      args: ['test'],
      cwd: '.',
      env: {},
    }, {
      repoRoot: makeRepo(),
      platform: 'windows',
      env: {},
      resolveProgram: (program) => (program === 'npm'
        ? { path: 'C:\\nodejs\\npm.cmd' }
        : { reason: 'cmd.exe was not found in any trusted directory on PATH.' }),
      spawnProcess: (() => {
        started = true
        return makeUnkillableChild()
      }) as unknown as typeof spawn,
    })

    expect(started).toBe(false)
    expect(result.exitCode).toBeNull()
    expect(result.stderr).toContain('needs cmd.exe to run')
  })

  it.runIf(process.platform !== 'win32')('does not let a plan vouch for a directory through its own environment', () => {
    // `command.env` is the child's. LOOPTROOP_TRUSTED_EXECUTABLE_DIRS set there
    // is not the operator speaking.
    const repository = makeRepo()
    const shared = makeRepo()
    const tool = makeExecutable(shared, 'plan-tool')
    const asRoot = process.getuid?.() === 0
    if (asRoot) {
      chownSync(shared, 4242, 4242)
      chownSync(tool, 4242, 4242)
    }
    const execPath = process.execPath
    const spy = asRoot ? null : vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1)
    if (!asRoot) process.execPath = '/nonexistent/looptroop-test/node'
    try {
      const resolution = resolveCommandProgram('plan-tool', {
        env: { PATH: shared, LOOPTROOP_TRUSTED_EXECUTABLE_DIRS: shared },
        policyEnv: { PATH: '' },
        cwd: repository,
        repoRoot: repository,
      })
      expect(resolution.path).toBeUndefined()
      expect(resolution.refusedAt).toBeDefined()
      // Nor when the caller names no policy environment: that means this
      // process's, not the child's.
      expect(resolveCommandProgram('plan-tool', {
        env: { PATH: shared, LOOPTROOP_TRUSTED_EXECUTABLE_DIRS: shared },
        cwd: repository,
        repoRoot: repository,
      }).refusedAt).toBeDefined()
    } finally {
      spy?.mockRestore()
      process.execPath = execPath
      if (asRoot) {
        chownSync(tool, 0, 0)
        chownSync(shared, 0, 0)
      }
    }
  })

  it.runIf(process.platform !== 'win32')('refuses a working directory that is a link out of the repository', () => {
    // Lexically inside is not inside: the kernel follows the link, and the
    // command would run, read and write outside while every check saw a path
    // in the repository.
    const repository = makeRepo()
    const outside = makeRepo()
    symlinkSync(outside, join(repository, 'vendor'))

    expect(() => resolveCommandCwd(repository, 'vendor')).toThrow(/must stay within the repository root/)
    // A directory not created yet under that link leads out just the same.
    expect(() => resolveCommandCwd(repository, 'vendor/not-yet')).toThrow(/must stay within the repository root/)
  })

  it.runIf(process.platform !== 'win32')('accepts a working directory linked to somewhere else inside the repository', () => {
    const repository = makeRepo()
    mkdirSync(join(repository, 'packages', 'real'), { recursive: true })
    symlinkSync(join(repository, 'packages', 'real'), join(repository, 'app'))

    expect(resolveCommandCwd(repository, 'app')).toBe(join(repository, 'packages', 'real'))
    expect(resolveCommandCwd(repository, 'app/not-yet')).toBe(join(repository, 'packages', 'real', 'not-yet'))
  })

  it.runIf(process.platform !== 'win32')('refuses a pathPrepend entry that is a link out of the repository', async () => {
    // The same helper checks `pathPrepend`, which would otherwise put a
    // directory outside the repository at the front of the child's PATH.
    const repository = makeRepo()
    symlinkSync(makeRepo(), join(repository, 'bin'))

    await expect(executeCommand({ mode: 'process', program: 'tool', args: [], cwd: '.', env: {} }, {
      repoRoot: repository,
      runtimeEnvironment: { pathPrepend: ['bin'], variables: {} },
      resolveProgram: () => ({ path: '/usr/bin/tool' }),
      spawnProcess: (() => makeUnkillableChild()) as unknown as typeof spawn,
    })).rejects.toThrow(/must stay within the repository root/)
  })

  it('rejects traversal before starting a process', async () => {
    const repository = makeRepo()
    expect(() => resolveCommandCwd(repository, '../outside')).toThrow(/repository root/)
  })

  it('kills the whole command tree when aborted, without a timeout of its own', async () => {
    const repository = makeRepo()
    const pidFile = join(repository, 'grandchild.pid')
    const controller = new AbortController()
    const pending = executeCommand({
      mode: 'process',
      program: process.execPath,
      args: ['-e', `
        const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
        require('node:fs').writeFileSync(process.argv[1], String(child.pid))
        setInterval(() => {}, 1000)
      `, pidFile],
      cwd: '.',
      env: {},
    }, { repoRoot: repository, signal: controller.signal })
    await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8')).toMatch(/^\d+$/), 10_000)

    controller.abort()
    const result = await pending
    expect(result.timedOut).toBe(false)
    expect(result.exitCode).not.toBe(0)
    const grandchild = Number(readFileSync(pidFile, 'utf8'))
    await vi.waitFor(() => expect(() => process.kill(grandchild, 0)).toThrow(), 10_000)
  }, 30_000)

  it.each([
    ['this platform', undefined],
    // Its process groups cannot be captured; the signals themselves work the same on any POSIX host.
    ...(process.platform === 'win32' ? [] : [['macOS', 'macos'] as const]),
  ] as const)('leaves nothing of a running command behind the shutdown drain on %s', async (_name, platform) => {
    const repository = makeRepo()
    const pidFile = join(repository, 'grandchild.pid')
    // The grandchild holds no pipe and ignores SIGTERM where that exists, so the
    // command itself ends well before its tree is gone.
    const pending = executeCommand({
      mode: 'process',
      program: process.execPath,
      args: ['-e', `
        require('node:child_process').spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)', process.argv[1]], { stdio: 'ignore' })
        setInterval(() => {}, 1000)
      `, pidFile],
      cwd: '.',
      env: {},
    }, { repoRoot: repository, signal: new AbortController().signal, ...(platform ? { platform } : {}) })
    await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8')).toMatch(/^\d+$/), 10_000)
    const grandchild = Number(readFileSync(pidFile, 'utf8'))
    // Long enough for the executor's periodic scan to have seen the grandchild.
    await new Promise((resolve) => setTimeout(resolve, 1_200))

    try {
      await stopActiveCommands()
      if (process.platform !== 'win32') await vi.waitFor(() => expect(() => process.kill(grandchild, 0)).toThrow())
      expect((await pending).exitCode).not.toBe(0)
    } finally {
      try { process.kill(grandchild, 'SIGKILL') } catch { /* already gone */ }
    }
  }, 30_000)

  it.skipIf(process.platform !== 'linux')('does not wait for members of a stopped command that are dead but not reaped', async () => {
    // As in a container whose PID 1 does not reap: the parent of the short `sleep`
    // leaves the group and never collects it.
    const repository = makeRepo()
    const pidFile = join(repository, 'parent.pid')
    const pending = executeCommand({
      mode: 'shell',
      shell: 'posix',
      script: `(sleep 0.2 >/dev/null 2>&1 & exec setsid sleep 60 </dev/null >/dev/null 2>&1) & echo $! > '${pidFile}'; exec sleep 60`,
      cwd: '.',
      env: {},
    }, { repoRoot: repository, signal: new AbortController().signal })
    await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8')).toMatch(/^\d+\n$/), 10_000)
    const parent = Number(readFileSync(pidFile, 'utf8'))
    try {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const startedAt = Date.now()
      await stopActiveCommands()
      expect(Date.now() - startedAt).toBeLessThan(3_000)
      expect((await pending).signal).toBe('SIGTERM')
    } finally {
      try { process.kill(parent, 'SIGKILL') } catch { /* already gone */ }
    }
  }, 30_000)

  it('does not start a command whose signal has already aborted', async () => {
    const spawnProcess = vi.fn()
    await expect(executeCommand({ mode: 'process', program: 'tool', args: [], cwd: '.', env: {} }, {
      repoRoot: makeRepo(),
      resolveProgram: () => ({ path: 'tool' }),
      spawnProcess: spawnProcess as unknown as typeof spawn,
      signal: AbortSignal.abort(),
    })).rejects.toThrow()
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('settles an aborted command whose tree survives, and drops its abort listener', async () => {
    const escalate = vi.spyOn(processTree, 'terminateProcessTreeWithEscalation').mockImplementation(() => undefined)
    try {
      vi.useFakeTimers()
      const controller = new AbortController()
      const removeListener = vi.spyOn(controller.signal, 'removeEventListener')
      const pending = executeCommand({ mode: 'process', program: 'tool', args: [], cwd: '.', env: {}, timeoutMs: 1_000 }, {
        repoRoot: makeRepo(),
        platform: 'linux',
        resolveProgram: () => ({ path: 'tool' }),
        spawnProcess: (() => makeUnkillableChild()) as unknown as typeof spawn,
        readProcessStartToken: () => null,
        signal: controller.signal,
      })
      controller.abort()
      // The command's own deadline passes in between and must not start a second kill.
      await vi.advanceTimersByTimeAsync(FORCE_KILL_DELAY_MS + PROCESS_ABANDON_GRACE_MS)
      expect(await pending).toMatchObject({ exitCode: null, timedOut: false })
      expect(escalate).toHaveBeenCalledTimes(1)
      expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
    } finally {
      escalate.mockRestore()
    }
  })

  it('passes a missing spawn token through as a non-destructive timeout', async () => {
    const readToken = vi.spyOn(processIdentity, 'readProcessStartToken').mockReturnValue(null)
    const escalate = vi.spyOn(processTree, 'terminateProcessTreeWithEscalation').mockImplementation(() => undefined)
    try {
      vi.useFakeTimers()
      const child = makeUnkillableChild()
      const pending = executeCommand({
        mode: 'process',
        program: 'irrelevant',
        args: [],
        cwd: '.',
        env: {},
        timeoutMs: 25,
      }, {
        repoRoot: makeRepo(),
        platform: 'linux',
        resolveProgram: () => ({ path: 'irrelevant' }),
        spawnProcess: (() => child) as unknown as typeof spawn,
        readProcessStartToken: () => null,
      })

      await vi.advanceTimersByTimeAsync(25)
      expect(readToken).not.toHaveBeenCalled()
      expect(escalate).toHaveBeenCalledWith(child, 'linux', null)

      child.emit('close', null, 'SIGTERM')
      expect((await pending).timedOut).toBe(true)
    } finally {
      readToken.mockRestore()
      escalate.mockRestore()
    }
  })

  it('keeps the spawn token when the pid is recycled before timeout', async () => {
    let token: string | null = 'spawn-generation'
    const readToken = vi.spyOn(processIdentity, 'readProcessStartToken').mockImplementation(() => token)
    const captureGroup = vi.spyOn(processTree, 'captureProcessGroup')
    const escalate = vi.spyOn(processTree, 'terminateProcessTreeWithEscalation').mockImplementation(() => undefined)
    try {
      vi.useFakeTimers()
      const child = makeUnkillableChild()
      const pending = executeCommand({
        mode: 'process',
        program: 'irrelevant',
        args: [],
        cwd: '.',
        env: {},
        timeoutMs: 25,
      }, {
        repoRoot: makeRepo(),
        platform: 'linux',
        resolveProgram: () => ({ path: 'irrelevant' }),
        spawnProcess: (() => child) as unknown as typeof spawn,
        readProcessStartToken: () => token,
      })
      expect(captureGroup).not.toHaveBeenCalled()

      // This is the replacement visible to the escalation's later identity
      // check; the executor must still hand it the token captured at spawn.
      token = 'replacement-generation'
      await vi.advanceTimersByTimeAsync(25)
      expect(escalate).toHaveBeenCalledWith(child, 'linux', 'spawn-generation')

      child.emit('close', null, 'SIGTERM')
      expect((await pending).timedOut).toBe(true)
    } finally {
      readToken.mockRestore()
      captureGroup.mockRestore()
      escalate.mockRestore()
    }
  })
})
