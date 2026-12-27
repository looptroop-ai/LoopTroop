import { serve } from '@hono/node-server'
import type { AddressInfo } from 'node:net'
import type { Hono } from 'hono'
import { createApp, type CreateAppOptions } from './app'
import { startupSequence } from './startup'
import { broadcaster } from './sse/broadcaster'
import { closeDatabase, ensureStorageDirs } from './db/index'
import { clearProjectDatabaseCache } from './db/project'
import { assertAllowedBackendHost, getAllowedBackendHost } from '../shared/appConfig'
import { assertPublicOriginRemoteAccess, resolveSettings, type ResolvedSettings, type SettingSource } from './lib/appSettings'
import { configureOpenCodeRuntime } from './opencode/runtimeConfig'
import { resetOpenCodeAdapter } from './opencode/factory'
import { startMergePoller } from './workflow/mergePoller'
import { startUnattendedDriver } from './workflow/unattendedDriver'
import { stopActiveCommands } from './git/runCommand'
import { resetAfterRuntimeShutdown } from './machines/persistence'
import { beginRuntimeShutdown, runningPhases } from './workflow/phases/state'

/** How long `close()` lets in-flight responses finish before cutting their connections. */
export const SERVER_CLOSE_GRACE_MS = 3_000

/** How long `close()` waits for aborted work that keeps going. */
const UNWIND_GRACE_MS = 500

/** Work whose command was killed can start another one, a rollback for example, before it returns. */
async function drainWhile(isUnwinding: () => boolean): Promise<void> {
  const deadline = Date.now() + UNWIND_GRACE_MS
  while (isUnwinding() && Date.now() < deadline) {
    // A failure is reported by the final drain, which sees the same children.
    await stopActiveCommands().catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export interface RuntimeConfig extends CreateAppOptions {
  /** Overrides the resolved settings. Use 0 to let the OS assign a free port. */
  port?: number
  hostname?: string
  /** Skip database/OpenCode startup and merge polling. For tests that only need the app. */
  skipStartupSequence?: boolean
  /** Pre-resolved settings, so a caller that already parsed flags resolves once. */
  settings?: ResolvedSettings
}

export interface RuntimeAddress {
  port: number
  hostname: string
}

export interface LoopTroopRuntime {
  app: Hono
  start(): Promise<RuntimeAddress>
  close(): Promise<void>
  /** Null until start() resolves. */
  readonly address: RuntimeAddress | null
}

function isAddressInUse(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE'
}

function describeBindFailure(error: unknown, port: number, source: SettingSource): Error {
  if (!isAddressInUse(error)) return error instanceof Error ? error : new Error(String(error))

  const origin = source === 'flag' ? '--port'
    : source === 'env' ? 'LOOPTROOP_BACKEND_PORT'
      : source === 'file' ? 'config.json'
        : 'the default'
  return new Error(
    `Port ${port} is already in use (requested via ${origin}). ` +
    'Stop whatever is using it, or choose another port.',
  )
}

/**
 * Builds an embeddable runtime. Constructing one has no side effects: no files,
 * timers, sockets, child processes, or signal handlers exist until start() runs.
 * Signal handling is the caller's job, so a host can embed this without having
 * its own process lifecycle hijacked.
 */
export function createRuntime(config: RuntimeConfig = {}): LoopTroopRuntime {
  const settings = config.settings ?? resolveSettings()
  // The daemon passes this option explicitly, but embedders commonly provide
  // pre-resolved settings instead. Preserve an explicit top-level null while
  // forwarding the resolved origin when no override was supplied.
  const publicOrigin = config.publicOrigin !== undefined
    ? config.publicOrigin
    : settings.publicOrigin
  const sseScope = config.sseScope ?? broadcaster.createScope()
  const app = createApp({
    ...config,
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
    sseScope,
  })
  let handle: ReturnType<typeof serve> | null = null
  let address: RuntimeAddress | null = null
  let closing: Promise<void> | null = null
  let stopPollers: (() => Promise<unknown>) | null = null
  // `address` alone cannot say "starting": it is only set once listen succeeds,
  // so two concurrent start() calls both saw null and both ran the startup
  // sequence, each allocating its own timers.
  let starting: Promise<RuntimeAddress> | null = null
  // Handlers that have not produced their response yet. Cutting a connection
  // does not stop its handler, so close() waits for these before its final
  // command drain, which must still catch any child one of them starts.
  const pendingHandlers = new Set<Promise<Response>>()
  const fetch: typeof app.fetch = (request, env, executionCtx) => {
    const response = app.fetch(request, env, executionCtx)
    if (!(response instanceof Promise)) return response
    pendingHandlers.add(response)
    const settle = (): void => { pendingHandlers.delete(response) }
    response.then(settle, settle)
    return response
  }

  function listen(port: number, hostname: string): Promise<RuntimeAddress> {
    return new Promise<RuntimeAddress>((resolveAddress, rejectAddress) => {
      try {
        const server = serve({ fetch, port, hostname }, (info: AddressInfo) => {
          resolveAddress({ port: info.port, hostname })
        })
        handle = server
        // serve() binds asynchronously, so a failure arrives here rather than
        // as a throw; without this the process would die on an unhandled event.
        server.once('error', (error: unknown) => {
          handle = null
          server.close(() => undefined)
          rejectAddress(error)
        })
      } catch (error) {
        rejectAddress(error)
      }
    })
  }

  /**
   * Starts, waiting out a shutdown that is still running.
   *
   * The wait is what makes a runtime re-startable: `close()` holds its promise
   * until every resource it knows about is gone, and starting on top of a
   * half-finished teardown would race it for the same database handle. A
   * failed close is not a reason to refuse — the caller has already been told
   * about it — so the rejection is absorbed here rather than surfaced twice.
   */
  async function start(): Promise<RuntimeAddress> {
    if (closing) {
      await closing.catch(() => undefined)
      // Re-checked, because the await is a place another caller can get in.
      // `closing` stays settled after a shutdown rather than becoming null, so
      // two concurrent starts both passed the fence above, both awaited a
      // promise that was already resolved, and the second overwrote the first's
      // `starting` — two startup sequences, two bound sockets, one runtime.
      if (starting) return starting
    }
    if (starting) return starting
    if (address) return address
    // A new generation gets its own shutdown. Keeping the settled promise is
    // what made a runtime that had been closed once impossible to close again.
    closing = null
    starting = runStart().finally(() => { starting = null })
    return starting
  }

  /** Undoes everything `runStart` may have started, without touching `handle`. */
  function teardownStartedResources(): void {
    sseScope.stopAutoCleanup()
    clearProjectDatabaseCache()
    closeDatabase()
  }

  async function runStart(): Promise<RuntimeAddress> {
    assertPublicOriginRemoteAccess(publicOrigin)
    sseScope.startAcceptingClients()

    // Before the startup sequence, which health-checks OpenCode through the
    // adapter: resolved later, `opencodeBaseUrl` from config.json would arrive
    // after the adapter had already built its client against the environment.
    // The reset drops any instance built during module import.
    configureOpenCodeRuntime(settings)
    resetOpenCodeAdapter()

    // Everything that acquires a resource is inside this try, not just the
    // bind. The startup sequence starts the WAL checkpoint and
    // `startAutoCleanup` starts the broadcaster's timer, and a throw between
    // either of those and `listen` — a rejected hydration, a hostname the host
    // policy refuses — left them running with no handle to stop them, because
    // `close()` is only reachable once a caller holds a started runtime.
    // Verified: a runtime configured with a non-loopback hostname rejected as
    // expected and left `broadcaster.cleanupInterval` alive behind it.
    try {
      ensureStorageDirs()

      if (!config.skipStartupSequence) {
        resetAfterRuntimeShutdown()
        await startupSequence()
      }

    sseScope.startAutoCleanup()

      const hostname = config.hostname === undefined
        ? getAllowedBackendHost()
        : assertAllowedBackendHost(config.hostname)

      const requestedPort = config.port ?? settings.port
      // A port the user named must fail loudly rather than move somewhere they
      // are not pointing at. Only the untouched default may relocate.
      const portIsExplicit = config.port !== undefined || settings.portIsExplicit

      try {
        address = await listen(requestedPort, hostname)
      } catch (error) {
        if (portIsExplicit || !isAddressInUse(error)) {
          throw describeBindFailure(error, requestedPort, config.port !== undefined ? 'flag' : settings.sources.port)
        }
        // Binding 0 asks the OS for a free port. Probing first and binding after
        // would race against anything claiming the port in between.
        address = await listen(0, hostname)
        console.warn(`[server] Port ${requestedPort} is in use; listening on ${address.port} instead.`)
      }
    } catch (error) {
      teardownStartedResources()
      throw error
    }

    if (!config.skipStartupSequence) {
      const stops = [startMergePoller(), startUnattendedDriver()]
      stopPollers = () => Promise.all(stops.map(stop => stop()))
    }
    return address
  }

  /**
   * Stops, waiting out a startup that is still running.
   *
   * Without the wait this resolved against whatever existed at the moment it
   * was called, and `runStart()` then went on to start timers and bind a
   * socket that nothing could close — reachable in production by pressing
   * Ctrl-C while the daemon is still starting, which takes seconds. A start
   * that fails still has to be torn down, so its rejection is absorbed.
   */
  async function close(): Promise<void> {
    if (closing) return closing
    // Before any command is killed: a phase must not record that as its own failure.
    if (!config.skipStartupSequence) beginRuntimeShutdown()
    const shutdown = (async () => {
      if (starting) await starting.catch(() => undefined)
      const currentHandle = handle
      let serverClosed: Promise<void> | undefined
      if (currentHandle && typeof currentHandle.close === 'function') {
        serverClosed = new Promise<void>((resolveClose) => {
          try {
            currentHandle.close(() => resolveClose())
          } catch (error) {
            // A previous shutdown may have closed the listener before an
            // unverified child made the drain fail. Retrying that drain must
            // not turn the already-closed server into a second blocker.
            if ((error as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING') resolveClose()
            else throw error
          }
        })
      }
      // Stop accepting requests before closing active SSE responses. Otherwise
      // a request admitted between client cleanup and server.close could add a
      // new long-lived stream that the listener then waits for forever.
      sseScope.closeAllClients()
      const pollerStopped = stopPollers?.()
      stopPollers = null
      let pollerRunning = pollerStopped !== undefined
      const pollerDone = (): void => { pollerRunning = false }
      pollerStopped?.then(pollerDone, pollerDone)
      // Git and gh are detached so their hooks and descendants share the
      // timeout process group. Runtime shutdown owns those children too;
      // otherwise a daemon close can return while a mutation still writes.
      let stopError: unknown
      try {
        await stopActiveCommands()
      } catch (error) {
        stopError = error
      }
      const workUnwound = config.skipStartupSequence
        ? undefined
        : drainWhile(() => pollerRunning || runningPhases.size > 0)
      await pollerStopped
      // `server.close()` waits for every open connection, and a client that
      // stopped reading a streamed file holds one open forever (#415). The work
      // this runtime owns has drained by now, so in-flight responses get a
      // grace period and whatever is still open after it is cut.
      const cutConnections = setTimeout(() => {
        if (currentHandle && 'closeAllConnections' in currentHandle) currentHandle.closeAllConnections()
      }, SERVER_CLOSE_GRACE_MS)
      let handlersOverdue: ReturnType<typeof setTimeout> | undefined
      const handlerGrace = new Promise((resolve) => {
        handlersOverdue = setTimeout(resolve, SERVER_CLOSE_GRACE_MS + UNWIND_GRACE_MS)
      })
      try {
        await serverClosed
      } finally {
        clearTimeout(cutConnections)
      }
      // No connection is left to admit a request, so this set is final. A handler
      // waiting for a model can take minutes, for an answer nobody is there to read.
      await Promise.race([Promise.allSettled(pendingHandlers), handlerGrace])
      clearTimeout(handlersOverdue)
      await workUnwound
      // A request already admitted before the listener closed may start one
      // last child while its handler unwinds; drain that generation only after
      // the listener and poller have both stopped admitting work.
      try {
        await stopActiveCommands()
        stopError = undefined
      } catch (error) {
        stopError = error
      }
      if (stopError) throw stopError
      handle = null
      address = null
      teardownStartedResources()
    })()
    closing = shutdown.catch((error) => {
      // An unverified child keeps daemon ownership. Permit the next close()
      // call to retry the drain after the process tree has settled.
      closing = null
      throw error
    })

    return closing
  }

  return {
    app,
    start,
    close,
    get address() {
      return address
    },
  }
}
