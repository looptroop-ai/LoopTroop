import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTempDir } from '../server/test/tempDir'
import { BootstrapNonceStore, createSessionCredentials } from '../server/middleware/sessionAuth'

/**
 * 2.1 contract: importing the runtime module and constructing a runtime must not
 * create files, timers, signal handlers, sockets, or child processes. A global
 * install runs `looptroop --version` through this module, so any import-time side
 * effect turns a metadata command into a server boot.
 */
describe('createRuntime side-effect freedom', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      removeTempDir(dir)
    }
  })

  function makeConfigDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'looptroop-runtime-'))
    tempDirs.push(dir)
    return dir
  }

  it('writes nothing to the config directory on import or construction', async () => {
    const configDir = makeConfigDir()
    const previous = process.env.LOOPTROOP_CONFIG_DIR
    process.env.LOOPTROOP_CONFIG_DIR = configDir

    try {
      const { createRuntime } = await import('../server/createRuntime')
      const runtime = createRuntime({ skipStartupSequence: true })

      expect(runtime.app).toBeDefined()
      expect(runtime.address).toBeNull()
      expect(existsSync(configDir)).toBe(true)
      expect(readdirSync(configDir)).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.LOOPTROOP_CONFIG_DIR
      else process.env.LOOPTROOP_CONFIG_DIR = previous
    }
  })

  it('installs no signal handlers', async () => {
    const before = {
      SIGTERM: process.listenerCount('SIGTERM'),
      SIGINT: process.listenerCount('SIGINT'),
    }

    const { createRuntime } = await import('../server/createRuntime')
    createRuntime({ skipStartupSequence: true })

    expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM)
    expect(process.listenerCount('SIGINT')).toBe(before.SIGINT)
  })

  it('starts no timer until start() runs', async () => {
    const { broadcaster } = await import('../server/sse/broadcaster')
    const { createRuntime } = await import('../server/createRuntime')

    createRuntime({ skipStartupSequence: true })

    // A live interval keeps its handle on the broadcaster; construction must not set one.
    expect(Reflect.get(broadcaster, 'cleanupInterval')).toBeNull()
  })

  it('starts merge polling only on start and awaits it during close', async () => {
    const configDir = makeConfigDir()
    const previous = process.env.LOOPTROOP_CONFIG_DIR
    process.env.LOOPTROOP_CONFIG_DIR = configDir
    const poller = await import('../server/workflow/mergePoller')
    const startup = await import('../server/startup')
    const boot = vi.spyOn(startup, 'startupSequence').mockResolvedValue(undefined)
    let releaseStop!: () => void
    const pendingStop = new Promise<void>((resolve) => { releaseStop = resolve })
    const stop = vi.fn(() => pendingStop)
    const start = vi.spyOn(poller, 'startMergePoller').mockReturnValue(stop)
    const { createRuntime } = await import('../server/createRuntime')
    const runtime = createRuntime({ port: 0, hostname: '127.0.0.1' })
    try {
      expect(start).not.toHaveBeenCalled()
      await runtime.start()
      expect(start).toHaveBeenCalledTimes(1)
      let closed = false
      const closing = runtime.close().then(() => { closed = true })
      await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
      expect(closed).toBe(false)
      releaseStop()
      await closing
      expect(closed).toBe(true)
    } finally {
      releaseStop()
      await runtime.close()
      start.mockRestore()
      boot.mockRestore()
      if (previous === undefined) delete process.env.LOOPTROOP_CONFIG_DIR
      else process.env.LOOPTROOP_CONFIG_DIR = previous
    }
  })

  // Windows may retain ownership when taskkill cannot prove the full child
  // tree stopped; the retryable incomplete-close contract is covered by the
  // supervisor tests instead of this POSIX resolution assertion.
  it.skipIf(process.platform === 'win32')('stops active async commands before close resolves', async () => {
    const { createRuntime } = await import('../server/createRuntime')
    const { runCommand } = await import('../server/git/runCommand')
    const runtime = createRuntime({ skipStartupSequence: true, port: 0, hostname: '127.0.0.1' })
    await runtime.start()
    const command = runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      timeoutMs: 10_000,
      log: false,
    })

    await runtime.close()
    const result = await command
    expect(result.ok).toBe(false)
    expect(result.timedOut).toBe(false)
  })

  it('closes a live SSE response before awaiting the HTTP server', async () => {
    const { createRuntime } = await import('../server/createRuntime')
    const { broadcaster } = await import('../server/sse/broadcaster')
    const { streamSSE } = await import('hono/streaming')
    const streamScope = broadcaster.createScope()
    const ticketId = `runtime-sse-${Date.now()}`
    const runtime = createRuntime({
      apiToken: 'runtime-test-token',
      skipStartupSequence: true,
      port: 0,
      hostname: '127.0.0.1',
      sseScope: streamScope,
    })
    let release!: () => void
    const streamClosed = new Promise<void>((resolve) => { release = resolve })

    runtime.app.get('/api/runtime-sse-test', (c) => streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: 'ready', data: 'ok' })
      const clientId = `${ticketId}-client`
      const registered = streamScope.addClient(ticketId, {
        id: clientId,
        send: (event, data, id) => { void stream.writeSSE({ event, data, id }) },
        close: () => {
          release()
          void stream.close().catch(() => undefined)
        },
      })
      if (!registered) {
        await stream.close()
        return
      }
      try {
        await streamClosed
      } finally {
        streamScope.removeClient(ticketId, clientId)
      }
    }))

    await runtime.start()
    const address = runtime.address
    expect(address).not.toBeNull()
    const response = await fetch(`http://${address!.hostname}:${address!.port}/api/runtime-sse-test`, {
      headers: { Authorization: 'Bearer runtime-test-token' },
    })
    const reader = response.body!.getReader()
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready')
      expect(streamScope.getClientCount(ticketId)).toBe(1)
      await expect(runtime.close()).resolves.toBeUndefined()
      expect(streamScope.getClientCount(ticketId)).toBe(0)
      expect((await reader.read()).done).toBe(true)
    } finally {
      release()
      await reader.cancel().catch(() => undefined)
      streamScope.closeAllClients()
      await runtime.close().catch(() => undefined)
    }
  })

  it('cuts a response that never finishes once the close grace period ends', async () => {
    const { createRuntime, SERVER_CLOSE_GRACE_MS } = await import('../server/createRuntime')
    const runtime = createRuntime({
      apiToken: 'runtime-test-token',
      skipStartupSequence: true,
      port: 0,
      hostname: '127.0.0.1',
    })
    // A body that never ends looks to `server.close()` exactly like a streamed
    // file whose client stopped reading it: the response is never finished.
    runtime.app.get('/api/runtime-stalled-test', (c) => c.body(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('first chunk')) },
    })))
    const { hostname, port } = await runtime.start()
    const response = await fetch(`http://${hostname}:${port}/api/runtime-stalled-test`, {
      headers: { Authorization: 'Bearer runtime-test-token' },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let closed = false
      const closing = runtime.close().then(() => { closed = true })
      await vi.advanceTimersByTimeAsync(SERVER_CLOSE_GRACE_MS - 1)
      expect(closed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await closing
      expect(runtime.address).toBeNull()
      await expect(response.arrayBuffer()).rejects.toThrow()
    } finally {
      vi.useRealTimers()
      await response.body?.cancel().catch(() => undefined)
      await runtime.close().catch(() => undefined)
    }
  })

  it('waits for a handler whose connection was cut before finishing the close', async () => {
    const { createRuntime, SERVER_CLOSE_GRACE_MS } = await import('../server/createRuntime')
    const runtime = createRuntime({
      apiToken: 'runtime-test-token',
      skipStartupSequence: true,
      port: 0,
      hostname: '127.0.0.1',
    })
    let arrived!: () => void
    const handlerArrived = new Promise<void>((resolve) => { arrived = resolve })
    let release!: () => void
    const handlerReleased = new Promise<void>((resolve) => { release = resolve })
    const order: string[] = []
    runtime.app.get('/api/runtime-slow-handler-test', async (c) => {
      arrived()
      await handlerReleased
      order.push('handler finished')
      return c.text('late')
    })
    const { hostname, port } = await runtime.start()
    const request = fetch(`http://${hostname}:${port}/api/runtime-slow-handler-test`, {
      headers: { Authorization: 'Bearer runtime-test-token' },
    }).catch((error: unknown) => error)
    await handlerArrived
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const closing = runtime.close().then(() => { order.push('close resolved') })
      await vi.advanceTimersByTimeAsync(SERVER_CLOSE_GRACE_MS)
      // The connection is cut at the grace period; the handler is still running.
      expect(await request).toBeInstanceOf(Error)
      expect(order).toEqual([])
      release()
      await closing
      expect(order).toEqual(['handler finished', 'close resolved'])
    } finally {
      vi.useRealTimers()
      release()
      await runtime.close().catch(() => undefined)
    }
  })

  it('does not wait for a handler that never finishes', async () => {
    const { createRuntime } = await import('../server/createRuntime')
    const runtime = createRuntime({ apiToken: 'runtime-test-token', skipStartupSequence: true, port: 0, hostname: '127.0.0.1' })
    let arrived!: () => void
    const handlerArrived = new Promise<void>((resolve) => { arrived = resolve })
    // A Manual QA submission waiting for the model behaves like this.
    runtime.app.get('/api/runtime-stuck-handler-test', () => {
      arrived()
      return new Promise<Response>(() => {})
    })
    const { hostname, port } = await runtime.start()
    const request = fetch(`http://${hostname}:${port}/api/runtime-stuck-handler-test`, {
      headers: { Authorization: 'Bearer runtime-test-token' },
    }).catch((error: unknown) => error)
    await handlerArrived
    const startedAt = Date.now()
    await runtime.close()
    expect(Date.now() - startedAt).toBeLessThan(4_500)
    expect(await request).toBeInstanceOf(Error)
  }, 10_000)

  it.skipIf(process.platform === 'win32')('stops a command the merge poller starts after its first one was killed', async () => {
    const configDir = makeConfigDir()
    const previous = process.env.LOOPTROOP_CONFIG_DIR
    process.env.LOOPTROOP_CONFIG_DIR = configDir
    const { runCommand } = await import('../server/git/runCommand')
    const sleep = () => runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { timeoutMs: 60_000, log: false })
    const boot = vi.spyOn(await import('../server/startup'), 'startupSequence').mockResolvedValue(undefined)
    const start = vi.spyOn(await import('../server/workflow/mergePoller'), 'startMergePoller').mockImplementation(() => {
      const running = sleep().then(sleep).then(() => undefined)
      return () => running
    })
    const { createRuntime } = await import('../server/createRuntime')
    const runtime = createRuntime({ port: 0, hostname: '127.0.0.1' })
    try {
      await runtime.start()
      const startedAt = Date.now()
      await runtime.close()
      expect(Date.now() - startedAt).toBeLessThan(5_000)
    } finally {
      await runtime.close()
      start.mockRestore()
      boot.mockRestore()
      if (previous === undefined) delete process.env.LOOPTROOP_CONFIG_DIR
      else process.env.LOOPTROOP_CONFIG_DIR = previous
    }
  }, 20_000)

  it.skipIf(process.platform === 'win32')('retries a failed close without reusing an already-closed server blocker', async () => {
    const configDir = makeConfigDir()
    const marker = join(configDir, 'descendant.pid')
    const { createRuntime } = await import('../server/createRuntime')
    const { runCommand } = await import('../server/git/runCommand')
    const runtime = createRuntime({ skipStartupSequence: true, port: 0, hostname: '127.0.0.1' })
    await runtime.start()

    const descendant = [
      'setTimeout(() => {}, 60000)',
    ].join(';')
    const leader = [
      "const { spawn } = require('node:child_process')",
      "const { writeFileSync } = require('node:fs')",
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' }); child.unref(); writeFileSync(${JSON.stringify(marker)}, String(child.pid))`,
    ].join(';')
    const command = await runCommand(process.execPath, ['-e', leader], { timeoutMs: 10_000, log: false })
    expect(command.ok).toBe(true)

    let descendantPid: number | undefined
    try {
      descendantPid = Number(readFileSync(marker, 'utf8'))
      await expect(runtime.close()).rejects.toThrow('shutdown is incomplete')
      // The listener was already closed by the first attempt. A retry must
      // reach the retained-child drain rather than reject on ERR_SERVER_NOT_RUNNING.
      await expect(runtime.close()).rejects.toThrow('shutdown is incomplete')

      try { process.kill(descendantPid, 'SIGKILL') } catch { /* it already exited */ }
      let closed = false
      for (let attempt = 0; attempt < 20 && !closed; attempt += 1) {
        try {
          await runtime.close()
          closed = true
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }
      expect(closed).toBe(true)
      expect(runtime.address).toBeNull()
    } finally {
      if (descendantPid !== undefined) {
        try { process.kill(descendantPid, 'SIGKILL') } catch { /* it already exited */ }
      }
      await runtime.close().catch(() => undefined)
    }
  })

  it('binds no socket until start() runs, then reports the real port', async () => {
    const configDir = makeConfigDir()
    const previous = process.env.LOOPTROOP_CONFIG_DIR
    process.env.LOOPTROOP_CONFIG_DIR = configDir
    const poller = await import('../server/workflow/mergePoller')
    const startPolling = vi.spyOn(poller, 'startMergePoller')

    try {
      const { createRuntime } = await import('../server/createRuntime')
      const runtime = createRuntime({ skipStartupSequence: true, port: 0, hostname: '127.0.0.1' })

      expect(runtime.address).toBeNull()

      const address = await runtime.start()
      try {
        expect(startPolling).not.toHaveBeenCalled()
        expect(address.port).toBeGreaterThan(0)
        expect(address.hostname).toBe('127.0.0.1')
        expect(runtime.address).toEqual(address)
      } finally {
        await runtime.close()
      }

      expect(runtime.address).toBeNull()
    } finally {
      startPolling.mockRestore()
      if (previous === undefined) delete process.env.LOOPTROOP_CONFIG_DIR
      else process.env.LOOPTROOP_CONFIG_DIR = previous
    }
  })
})

describe('createRuntime public origin', () => {
  const originalRemoteApi = process.env.LOOPTROOP_ALLOW_REMOTE_API
  const originalPublicOrigin = process.env.LOOPTROOP_PUBLIC_ORIGIN

  afterEach(() => {
    if (originalRemoteApi === undefined) delete process.env.LOOPTROOP_ALLOW_REMOTE_API
    else process.env.LOOPTROOP_ALLOW_REMOTE_API = originalRemoteApi
    if (originalPublicOrigin === undefined) delete process.env.LOOPTROOP_PUBLIC_ORIGIN
    else process.env.LOOPTROOP_PUBLIC_ORIGIN = originalPublicOrigin
  })

  it('rejects an embedded public origin before starting resources without remote mode', async () => {
    delete process.env.LOOPTROOP_ALLOW_REMOTE_API
    const { createRuntime } = await import('../server/createRuntime')
    const { resolveSettings } = await import('../server/lib/appSettings')
    for (const options of [
      { publicOrigin: 'https://public.example' },
      { settings: { ...resolveSettings({ env: {}, file: {} }), publicOrigin: 'https://public.example' } },
    ]) {
      const runtime = createRuntime({ skipStartupSequence: true, ...options })
      await expect(runtime.start()).rejects.toThrow('LOOPTROOP_ALLOW_REMOTE_API=1')
      expect(runtime.address).toBeNull()
      await runtime.close()
    }
  })

  async function exchange(runtimeOptions: { publicOrigin?: string | null }) {
    const { createRuntime } = await import('../server/createRuntime')
    const { resolveSettings } = await import('../server/lib/appSettings')
    const credentials = createSessionCredentials()
    const bootstrapNonces = new BootstrapNonceStore()
    const runtime = createRuntime({
      mode: 'production',
      skipStartupSequence: true,
      credentials,
      bootstrapNonces,
      settings: { ...resolveSettings({ env: {}, file: {} }), publicOrigin: 'https://settings.example' },
      ...runtimeOptions,
    })
    const response = await runtime.app.request('http://127.0.0.1:3000/api/auth/exchange', {
      method: 'POST',
      headers: {
        Host: 'public.example',
        Origin: 'https://settings.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nonce: bootstrapNonces.issue() }),
    })
    return response
  }

  it('forwards a pre-resolved settings public origin into the app', async () => {
    process.env.LOOPTROOP_ALLOW_REMOTE_API = '1'

    const response = await exchange({})

    expect(response.status).toBe(200)
    expect(response.headers.get('Set-Cookie')).toContain('Secure')
  })

  it('resolves the public origin before building an app without supplied settings', async () => {
    process.env.LOOPTROOP_ALLOW_REMOTE_API = '1'
    process.env.LOOPTROOP_PUBLIC_ORIGIN = 'https://settings.example'
    const { createRuntime } = await import('../server/createRuntime')
    const credentials = createSessionCredentials()
    const bootstrapNonces = new BootstrapNonceStore()
    const runtime = createRuntime({
      mode: 'production',
      skipStartupSequence: true,
      credentials,
      bootstrapNonces,
    })
    const response = await runtime.app.request('http://127.0.0.1:3000/api/auth/exchange', {
      method: 'POST',
      headers: {
        Host: 'public.example',
        Origin: 'https://settings.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nonce: bootstrapNonces.issue() }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('Set-Cookie')).toContain('Secure')
  })

  it('honors an explicit null public-origin override', async () => {
    process.env.LOOPTROOP_ALLOW_REMOTE_API = '1'

    const response = await exchange({ publicOrigin: null })

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: 'Forbidden: cross-origin requests are not accepted.' })
  })
})

/**
 * 2.5 contract: a port the user named must fail loudly when taken rather than
 * relocate somewhere they are not pointing at. Only the untouched default may
 * fall back to an OS-assigned port, so a first run never fails on a busy 3000.
 */
describe('createRuntime port allocation', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup()
  })

  async function occupyPort(): Promise<number> {
    const { createServer } = await import('node:net')
    const server = createServer()
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())))
    return (server.address() as { port: number }).port
  }

  it('stops the timers the startup sequence started when the bind fails', async () => {
    const taken = await occupyPort()
    const { createRuntime } = await import('../server/createRuntime')
    const { resolveSettings } = await import('../server/lib/appSettings')
    const { broadcaster } = await import('../server/sse/broadcaster')

    const runtime = createRuntime({
      skipStartupSequence: true,
      hostname: '127.0.0.1',
      settings: resolveSettings({ env: {}, file: { port: taken } }),
    })

    const stopAutoCleanup = vi.spyOn(broadcaster, 'stopAutoCleanup')
    try {
      await expect(runtime.start()).rejects.toThrow(`Port ${taken} is already in use`)
      // close() is the only teardown, and it is only reachable once a caller
      // holds a started runtime — so a failed bind used to leave the
      // broadcaster's cleanup timer and the WAL checkpoint running with nothing
      // able to stop them.
      expect(stopAutoCleanup).toHaveBeenCalled()
    } finally {
      stopAutoCleanup.mockRestore()
    }
  })

  it('stops them for a failure before the bind, too', async () => {
    const { createRuntime } = await import('../server/createRuntime')
    const { broadcaster } = await import('../server/sse/broadcaster')

    // A hostname the host policy refuses throws after the cleanup timer has
    // started and before `listen` is reached. Only the bind was guarded, so
    // this path left the timer running with nothing able to stop it.
    const runtime = createRuntime({ skipStartupSequence: true, hostname: '0.0.0.0' })

    const stopAutoCleanup = vi.spyOn(broadcaster, 'stopAutoCleanup')
    try {
      await expect(runtime.start()).rejects.toThrow('non-loopback host')
      expect(stopAutoCleanup).toHaveBeenCalled()
      expect((broadcaster as unknown as { cleanupInterval: unknown }).cleanupInterval).toBeNull()
    } finally {
      stopAutoCleanup.mockRestore()
      broadcaster.stopAutoCleanup()
    }
  })

  it('closes what a start still in flight is about to bind', async () => {
    const { createRuntime } = await import('../server/createRuntime')
    const runtime = createRuntime({ skipStartupSequence: true, port: 0, hostname: '127.0.0.1' })

    // Ctrl-C while the daemon is still starting, which takes seconds. `close()`
    // used to resolve against whatever existed at that instant, and `runStart()`
    // then bound a socket nothing could close afterwards.
    const started = runtime.start()
    await runtime.close()
    await started.catch(() => undefined)

    expect(runtime.address).toBeNull()
  })

  it('does not return an in-flight start that close is cancelling', async () => {
    const startup = await import('../server/startup')
    let releaseStartup!: () => void
    const startupGate = new Promise<void>((resolve) => { releaseStartup = resolve })
    const boot = vi.spyOn(startup, 'startupSequence').mockImplementation(async () => {
      if (boot.mock.calls.length === 1) await startupGate
    })
    const { createRuntime } = await import('../server/createRuntime')
    const runtime = createRuntime({ port: 0, hostname: '127.0.0.1' })

    try {
      const first = runtime.start()
      await vi.waitFor(() => expect(boot).toHaveBeenCalledTimes(1))
      const closing = runtime.close()
      const second = runtime.start()
      releaseStartup()

      const firstAddress = await first
      await closing
      const secondAddress = await second
      expect(runtime.address).toEqual(secondAddress)
      expect(secondAddress).toEqual(expect.objectContaining({ hostname: '127.0.0.1' }))
      expect(firstAddress).toEqual(expect.objectContaining({ hostname: '127.0.0.1' }))
    } finally {
      releaseStartup()
      await runtime.close()
      boot.mockRestore()
    }
  })

  it('halts ticket work on close, and does not wait for a phase that ignores it', async () => {
    const startup = await import('../server/startup')
    const boot = vi.spyOn(startup, 'startupSequence').mockResolvedValue(undefined)
    const { isRuntimeStopping, runningPhases } = await import('../server/workflow/phases/state')
    const { createRuntime } = await import('../server/createRuntime')
    const runtime = createRuntime({ port: 0, hostname: '127.0.0.1' })
    try {
      await runtime.start()
      runningPhases.add('1:STUCK-1:CODING')
      const closing = runtime.close()
      expect(isRuntimeStopping()).toBe(true)
      await closing

      await runtime.start()
      expect(isRuntimeStopping()).toBe(false)
      expect(runningPhases.size).toBe(0)
    } finally {
      await runtime.close()
      boot.mockRestore()
    }
  })

  it('can be started again after it has been closed', async () => {
    const { createRuntime } = await import('../server/createRuntime')
    const runtime = createRuntime({ skipStartupSequence: true, port: 0, hostname: '127.0.0.1' })

    await runtime.start()
    await runtime.close()
    expect(runtime.address).toBeNull()

    // The cached `closing` promise made the second close a resolved no-op, so
    // the second generation's socket and timers stayed behind.
    const second = await runtime.start()
    expect(second.port).toBeGreaterThan(0)
    await runtime.close()
    expect(runtime.address).toBeNull()
  })

  it('runs the startup sequence once for overlapping start() calls after a close', async () => {
    const { createRuntime } = await import('../server/createRuntime')
    const { broadcaster } = await import('../server/sse/broadcaster')
    const runtime = createRuntime({ skipStartupSequence: true, port: 0, hostname: '127.0.0.1' })

    await runtime.start()
    await runtime.close()

    // `closing` is settled, not null, so both callers pass the `starting`
    // fence, both await an already-resolved promise, and the second overwrites
    // the first's `starting` — two servers, one runtime.
    const startAutoCleanup = vi.spyOn(broadcaster, 'startAutoCleanup')
    try {
      const [first, second] = await Promise.all([runtime.start(), runtime.start()])
      expect(first).toEqual(second)
      expect(startAutoCleanup).toHaveBeenCalledTimes(1)
    } finally {
      startAutoCleanup.mockRestore()
      await runtime.close()
    }
  })

  it('runs the startup sequence once for overlapping start() calls', async () => {
    const { createRuntime } = await import('../server/createRuntime')
    const runtime = createRuntime({ skipStartupSequence: true, port: 0, hostname: '127.0.0.1' })
    cleanups.push(() => runtime.close())

    const [first, second] = await Promise.all([runtime.start(), runtime.start()])

    // Without a `starting` guard both calls saw a null address, both ran the
    // startup sequence, and each allocated its own timers.
    expect(first).toEqual(second)
  })

  it('rejects with the requested port and its origin when an explicit port is taken', async () => {
    const taken = await occupyPort()
    const { createRuntime } = await import('../server/createRuntime')
    const { resolveSettings } = await import('../server/lib/appSettings')

    const runtime = createRuntime({
      skipStartupSequence: true,
      hostname: '127.0.0.1',
      settings: resolveSettings({ env: {}, file: { port: taken } }),
    })

    await expect(runtime.start()).rejects.toThrow(`Port ${taken} is already in use`)
    expect(runtime.address).toBeNull()
  })

  it('names config.json as the origin of an explicit port', async () => {
    const taken = await occupyPort()
    const { createRuntime } = await import('../server/createRuntime')
    const { resolveSettings } = await import('../server/lib/appSettings')

    const runtime = createRuntime({
      skipStartupSequence: true,
      hostname: '127.0.0.1',
      settings: resolveSettings({ env: {}, file: { port: taken } }),
    })

    await expect(runtime.start()).rejects.toThrow('config.json')
  })

  it('falls back to an OS-assigned port when only the default is taken', async () => {
    const taken = await occupyPort()
    const { createRuntime } = await import('../server/createRuntime')
    const { resolveSettings } = await import('../server/lib/appSettings')

    // A default-sourced port may relocate, so a first run never fails on a busy 3000.
    const settings = resolveSettings({ env: {}, file: {} })
    const runtime = createRuntime({
      skipStartupSequence: true,
      hostname: '127.0.0.1',
      settings: { ...settings, port: taken, portIsExplicit: false },
    })

    const address = await runtime.start()
    cleanups.push(() => runtime.close())

    expect(address.port).toBeGreaterThan(0)
    expect(address.port).not.toBe(taken)
  })
})
