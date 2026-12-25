import { beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnFromSyncResult } from '../../test/childProcess'

const spawnSyncMock = vi.fn()
// Async commands run through `spawn`; both stubs answer from one description.
const spawnMock = vi.fn((...args: unknown[]) => spawnFromSyncResult(
  spawnSyncMock(...args) as ReturnType<typeof import('node:child_process').spawnSync>,
))

// The runner resolves `git`, `gh` and `ssh` to a real file before spawning
// them. These cases describe what a command *returns*, so they stub the
// resolution to the name itself: otherwise every argv assertion would carry
// whichever directory this machine keeps its tools in, and a runner without
// `gh` installed would never reach the stub at all.
vi.mock('../../lib/executablePath', () => ({
  resolveTrustedProgram: (program: string) => ({ path: program }),
}))

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return {
    ...actual,
    spawnSync: spawnSyncMock,
    spawn: spawnMock,
  }
})

function makeSpawnResult(overrides: {
  status?: number
  stdout?: string
  stderr?: string
  error?: Error
} = {}): ReturnType<typeof import('node:child_process').spawnSync> {
  return {
    status: overrides.status ?? 0,
    stdout: overrides.stdout ?? '',
    stderr: overrides.stderr ?? '',
    error: overrides.error,
    pid: 123,
    output: [null, overrides.stdout ?? '', overrides.stderr ?? ''],
    signal: null,
  } as ReturnType<typeof import('node:child_process').spawnSync>
}

describe('server/git/push', () => {
  beforeEach(() => {
    vi.resetModules()
    spawnSyncMock.mockReset()
    spawnMock.mockClear()
  })

  it('pushes branch refs without forcing progress output', async () => {
    spawnSyncMock.mockReturnValue(makeSpawnResult())

    const { pushBranchRef } = await import('../push')
    const result = await pushBranchRef({
      projectPath: '/repo',
      destinationBranch: 'TEST-1',
      sourceRef: 'HEAD',
      maxRetries: 1,
    })

    expect(result).toEqual({ pushed: true })
    // The push runs asynchronously now, so the options carry cwd and env only;
    // `encoding` belonged to the synchronous call this replaced.
    expect(spawnSyncMock).toHaveBeenCalledWith('git', [
      'push',
      'origin',
      'HEAD:refs/heads/TEST-1',
    ], expect.objectContaining({ env: expect.any(Object), cwd: '/repo' }))
    expect(spawnSyncMock.mock.calls[0]?.[1]).not.toContain('--progress')
  })

  it.each(['-bad', 'bad name', 'bad..name', 'bad//name', 'bad/.name', 'bad/name.', 'bad.lock', 'bad.LOCK/child', '@', `bad\0name`])('rejects an unsafe destination branch %j before spawning git', async (destinationBranch) => {
    const { pushBranchRef } = await import('../push')
    const result = await pushBranchRef({ projectPath: '/repo', destinationBranch, maxRetries: 1 })

    expect(result.pushed).toBe(false)
    expect(result.error).toContain('Destination branch is not a safe Git ref')
    expect(spawnSyncMock).not.toHaveBeenCalled()
  })

  it('rejects an unsafe source ref before it can become a push option', async () => {
    const { pushBranchRef } = await import('../push')
    const result = await pushBranchRef({ projectPath: '/repo', destinationBranch: 'TEST-1', sourceRef: '--receive-pack=evil', maxRetries: 1 })

    expect(result.pushed).toBe(false)
    expect(result.error).toContain('Source ref is not a safe Git ref')
    expect(spawnSyncMock).not.toHaveBeenCalled()
  })

  // gh reads GH_TOKEN from the environment; git does not. On a machine whose
  // only credential is that variable — a container, typically — every gh call
  // works and the push that follows asks for a password it cannot request.
  describe('credentials for the push itself', () => {
    const tokenVars = ['GH_TOKEN', 'GITHUB_TOKEN'] as const

    function withEnv(overrides: Record<string, string | undefined>, run: () => Promise<void>) {
      const saved = new Map<string, string | undefined>()
      for (const [key, value] of Object.entries(overrides)) {
        saved.set(key, process.env[key])
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      return run().finally(() => {
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      })
    }

    function pushEnv(): Record<string, string | undefined> {
      const call = spawnSyncMock.mock.calls.find((c) => c[0] === 'git')
      return (call?.[2] as { env: Record<string, string | undefined> }).env
    }

    async function push() {
      const { pushBranchRef } = await import('../push')
      await pushBranchRef({ projectPath: '/repo', destinationBranch: 'TEST-1', sourceRef: 'HEAD', maxRetries: 1 })
    }

    for (const variable of tokenVars) {
      it(`points git at gh's credential helper when ${variable} is the only credential`, async () => {
        spawnSyncMock.mockReturnValue(makeSpawnResult())
        await withEnv(
          { GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GIT_CONFIG_COUNT: undefined, [variable]: 'token' },
          async () => {
            await push()
            const env = pushEnv()
            expect(env.GIT_CONFIG_COUNT).toBe('1')
            expect(env.GIT_CONFIG_KEY_0).toBe('credential.https://github.com.helper')
            expect(env.GIT_CONFIG_VALUE_0).toBe('!gh auth git-credential')
          },
        )
      })
    }

    it('probes gh without a synchronous child, which would block the event loop', async () => {
      spawnSyncMock.mockReturnValue(makeSpawnResult())
      await withEnv({ GH_TOKEN: 'token', GITHUB_TOKEN: undefined, GIT_CONFIG_COUNT: undefined }, async () => {
        await push()
        expect(spawnMock).toHaveBeenCalledWith('gh', ['--version'], expect.any(Object))
      })
    })

    it('adds no helper when there is no token to lend', async () => {
      spawnSyncMock.mockReturnValue(makeSpawnResult())
      await withEnv({ GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GIT_CONFIG_COUNT: undefined }, async () => {
        await push()
        expect(pushEnv().GIT_CONFIG_COUNT).toBeUndefined()
      })
    })

    it('adds no helper when gh is not installed, rather than one that cannot run', async () => {
      spawnSyncMock.mockImplementation((bin: string) =>
        bin === 'gh' ? makeSpawnResult({ error: new Error('spawn gh ENOENT') }) : makeSpawnResult(),
      )
      await withEnv({ GH_TOKEN: 'token', GITHUB_TOKEN: undefined, GIT_CONFIG_COUNT: undefined }, async () => {
        await push()
        expect(pushEnv().GIT_CONFIG_COUNT).toBeUndefined()
      })
    })

    it('appends to git config the environment already carries instead of replacing it', async () => {
      spawnSyncMock.mockReturnValue(makeSpawnResult())
      await withEnv(
        {
          GH_TOKEN: 'token',
          GITHUB_TOKEN: undefined,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'user.name',
          GIT_CONFIG_VALUE_0: 'Someone',
        },
        async () => {
          await push()
          const env = pushEnv()
          expect(env.GIT_CONFIG_COUNT).toBe('2')
          expect(env.GIT_CONFIG_KEY_0).toBe('user.name')
          expect(env.GIT_CONFIG_KEY_1).toBe('credential.https://github.com.helper')
        },
      )
    })

    it('keeps prompting off, so a missing credential fails instead of hanging', async () => {
      spawnSyncMock.mockReturnValue(makeSpawnResult())
      await withEnv({ GH_TOKEN: 'token', GITHUB_TOKEN: undefined, GIT_CONFIG_COUNT: undefined }, async () => {
        await push()
        expect(pushEnv().GIT_TERMINAL_PROMPT).toBe('0')
      })
    })

    it('leaves caller Git config entries untouched when GIT_CONFIG_COUNT is invalid', async () => {
      spawnSyncMock.mockReturnValue(makeSpawnResult())
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await withEnv({
          GH_TOKEN: 'token',
          GITHUB_TOKEN: undefined,
          GIT_CONFIG_COUNT: 'not-a-count',
          GIT_CONFIG_KEY_0: 'user.name',
          GIT_CONFIG_VALUE_0: 'Someone',
        }, async () => {
          await push()
          const env = pushEnv()
          expect(env.GIT_CONFIG_COUNT).toBe('not-a-count')
          expect(env.GIT_CONFIG_KEY_0).toBe('user.name')
          expect(env.GIT_CONFIG_VALUE_0).toBe('Someone')
        })
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('GIT_CONFIG_COUNT must be a non-negative integer'))
      } finally {
        warning.mockRestore()
      }
    })

    it('skips helper injection before the config count increment can overflow', async () => {
      spawnSyncMock.mockReturnValue(makeSpawnResult())
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await withEnv({
          GH_TOKEN: 'token',
          GITHUB_TOKEN: undefined,
          GIT_CONFIG_COUNT: String(Number.MAX_SAFE_INTEGER),
          GIT_CONFIG_KEY_0: 'user.name',
          GIT_CONFIG_VALUE_0: 'Someone',
        }, async () => {
          await push()
          const env = pushEnv()
          expect(env.GIT_CONFIG_COUNT).toBe(String(Number.MAX_SAFE_INTEGER))
          expect(env.GIT_CONFIG_KEY_0).toBe('user.name')
          expect(env.GIT_CONFIG_VALUE_0).toBe('Someone')
        })
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('GIT_CONFIG_COUNT is too large'))
      } finally {
        warning.mockRestore()
      }
    })
  })

  /**
   * The retry count as a count. Every existing case here passes
   * `maxRetries: 1`, so the default was named but never exercised: reverting it
   * to any other number left the suite green.
   */
  describe('the default retry count', () => {
    // Read from the module rather than repeated as a literal: a test asserting
    // three attempts against its own three would go on passing after the
    // constant changed. It is imported inside the test because the mock above
    // has to be in place before `runCommand` pulls in `node:child_process`.
    async function loadPush() {
      const module = await import('../push')
      return { pushBranchRef: module.pushBranchRef, maxRetries: module.GIT_PUSH_MAX_RETRIES }
    }

    function gitPushCalls() {
      return spawnSyncMock.mock.calls.filter(call => call[0] === 'git' && (call[1] as string[]).includes('push'))
    }

    it('retries a failing push up to the shared attempt count', async () => {
      spawnSyncMock.mockReturnValue(makeSpawnResult({ status: 1, stderr: 'remote hung up' }))
      const { pushBranchRef, maxRetries } = await loadPush()

      const result = await pushBranchRef({ projectPath: '/repo', destinationBranch: 'TEST-1', sourceRef: 'HEAD' })

      expect(maxRetries).toBeGreaterThan(1)
      expect(gitPushCalls()).toHaveLength(maxRetries)
      expect(result.pushed).toBe(false)
      expect(result.error).toContain(`after ${maxRetries} attempts`)
    })

    it('stops at the attempt that succeeds', async () => {
      const { pushBranchRef, maxRetries } = await loadPush()
      let attempt = 0
      spawnSyncMock.mockImplementation((bin: string, args: string[]) => {
        if (bin !== 'git' || !args.includes('push')) return makeSpawnResult()
        attempt += 1
        return attempt < maxRetries ? makeSpawnResult({ status: 1, stderr: 'remote hung up' }) : makeSpawnResult()
      })

      const result = await pushBranchRef({ projectPath: '/repo', destinationBranch: 'TEST-1', sourceRef: 'HEAD' })

      expect(result).toEqual({ pushed: true })
      expect(gitPushCalls()).toHaveLength(maxRetries)
    })
  })
})
