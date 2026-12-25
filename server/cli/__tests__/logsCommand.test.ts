import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, type BigIntStats, type Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { getDaemonLogPath } from '../../lib/daemonPaths'

const TAIL_CHUNK_BYTES = 64 * 1024

const watchMock = vi.fn()
const createReadStreamMock = vi.fn()

const roots: string[] = []
const originalConfigDir = process.env.LOOPTROOP_CONFIG_DIR

afterEach(() => {
  vi.restoreAllMocks()
  vi.doUnmock('node:fs')
  vi.doUnmock('node:fs/promises')
  vi.resetModules()
  watchMock.mockReset()
  createReadStreamMock.mockReset()
  if (originalConfigDir === undefined) delete process.env.LOOPTROOP_CONFIG_DIR
  else process.env.LOOPTROOP_CONFIG_DIR = originalConfigDir
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function loadLogsCommand(): Promise<typeof import('../logsCommand').logsCommand> {
  return (await import('../logsCommand')).logsCommand
}

function mockFollowIO(identity?: { path: string, inode: () => bigint }): void {
  const withIdentity = (stats: Stats | BigIntStats | undefined) => {
    if (!identity || !stats) return stats
    const ino = identity.inode()
    // NTFS can preserve creation time when a renamed path is recreated.
    return typeof stats.ino === 'bigint'
      ? Object.assign(stats, { ino, birthtimeMs: 1n, birthtimeNs: 1_000_000n })
      : Object.assign(stats, { ino: Number(ino), birthtimeMs: 1 })
  }
  vi.doMock('node:fs', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
    return {
      ...actual,
      watch: watchMock,
      createReadStream: createReadStreamMock,
      statSync: identity
        ? (...args: Parameters<typeof actual.statSync>) => {
            const stats = actual.statSync(...args)
            return String(args[0]) === identity.path ? withIdentity(stats) : stats
          }
        : actual.statSync,
    }
  })
  if (identity) vi.doMock('node:fs/promises', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    return {
      ...actual,
      open: async (...args: Parameters<typeof actual.open>) => {
        const handle = await actual.open(...args)
        if (String(args[0]) === identity.path) {
          const stat = handle.stat.bind(handle)
          handle.stat = (async (...args: Parameters<typeof handle.stat>) => withIdentity(await stat(...args))) as typeof handle.stat
        }
        return handle
      },
    }
  })
  vi.resetModules()
}

/** Points the CLI at a throwaway config dir and writes `content` as the log. */
function withDaemonLog(content: string | Uint8Array): void {
  const root = mkdtempSync(join(tmpdir(), 'looptroop-logs-test-'))
  roots.push(root)
  process.env.LOOPTROOP_CONFIG_DIR = root
  const logPath = getDaemonLogPath()
  mkdirSync(dirname(logPath), { recursive: true })
  if (typeof content === 'string') writeFileSync(logPath, content, 'utf8')
  else writeFileSync(logPath, content)
}

/** Everything the command wrote to stdout. */
function captureStdout(): { text: () => string } {
  const written: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  })
  return { text: () => written.join('') }
}

describe('logsCommand', () => {
  it('prints the last lines of the log', async () => {
    withDaemonLog('one\ntwo\nthree\nfour\n')
    const stdout = captureStdout()
    const logsCommand = await loadLogsCommand()

    expect(await logsCommand({ follow: false, lines: 2 })).toBe(0)
    expect(stdout.text()).toBe('three\nfour\n')
  })

  it('keeps a multi-byte character that straddles a read boundary intact', async () => {
    // The tail is read backwards in 64 KiB chunks. Decoding each chunk on its
    // own turned whatever character sat on the boundary into two replacement
    // characters, so a log with any non-ASCII text in it corrupted every 64 KiB.
    // `é` is placed so its two bytes land either side of the first boundary.
    const trailer = '\nsecond\nthird\n'
    const filler = 'a'.repeat(TAIL_CHUNK_BYTES - 1 - Buffer.byteLength(trailer))
    withDaemonLog(`first line\né${filler}${trailer}`)
    const stdout = captureStdout()
    const logsCommand = await loadLogsCommand()

    expect(await logsCommand({ follow: false, lines: 3 })).toBe(0)
    const [firstTailLine] = stdout.text().split('\n')
    expect(firstTailLine?.startsWith('é')).toBe(true)
    expect(stdout.text()).not.toContain('�')
  })

  it('reports a missing log file rather than printing nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'looptroop-logs-test-'))
    roots.push(root)
    process.env.LOOPTROOP_CONFIG_DIR = root
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const logsCommand = await loadLogsCommand()

    expect(await logsCommand({ follow: false })).toBe(1)
  })

  it('reads the handoff gap once and joins UTF-8 split across follow windows', async () => {
    withDaemonLog('tail\n')
    const stdout = captureStdout()
    const logPath = getDaemonLogPath()
    mockFollowIO()
    const logsCommand = await loadLogsCommand()
    let drain: (() => void) | undefined
    let reads = 0

    watchMock.mockImplementation((_path: string, _options: { persistent: boolean }, listener: () => void) => {
      drain = listener
      // This write happens after the initial tail's stat but before the watcher
      // exists. The explicit first drain must pick it up.
      writeFileSync(logPath, Buffer.from([0xe2]), { flag: 'a' })
      return { close: vi.fn() }
    })

    createReadStreamMock.mockImplementation((path: string, options: { start: number, end: number }) => {
      const stream = new EventEmitter()
      const contents = Buffer.from(readFileSync(path))
      const bytes = contents.subarray(options.start, options.end + 1)
      reads += 1
      stream.once('end', () => {
        if (reads === 1) {
          // Complete the character in a later watcher window. StringDecoder
          // must retain the leading byte from the first window.
          writeFileSync(logPath, Buffer.from([0x82, 0xac]), { flag: 'a' })
          drain?.()
        } else {
          process.emit('SIGINT')
        }
      })
      queueMicrotask(() => {
        if (bytes.length > 0) stream.emit('data', bytes)
        stream.emit('end')
      })
      return stream as unknown as ReturnType<typeof import('node:fs').createReadStream>
    })

    expect(await logsCommand({ follow: true, lines: 1 })).toBe(0)
    expect(stdout.text()).toBe('tail\n€')
  })

  it('carries an incomplete initial line and UTF-8 character into follow', async () => {
    // The initial tail ends after the first byte of `€`. It must not finalize
    // that decoder or add a newline before the writer supplies the rest.
    withDaemonLog(Buffer.concat([Buffer.from('partial'), Buffer.from([0xe2])]))
    const stdout = captureStdout()
    const logPath = getDaemonLogPath()
    mockFollowIO()
    const logsCommand = await loadLogsCommand()
    let drain: (() => void) | undefined
    let reads = 0

    watchMock.mockImplementation((_path: string, _options: { persistent: boolean }, listener: () => void) => {
      drain = listener
      // Complete the character in the watcher handoff window. The first read
      // then appends the remainder of the line for a second follow window.
      writeFileSync(logPath, Buffer.from([0x82, 0xac]), { flag: 'a' })
      return { close: vi.fn() }
    })

    createReadStreamMock.mockImplementation((path: string, options: { start: number, end: number }) => {
      const stream = new EventEmitter()
      const contents = Buffer.from(readFileSync(path))
      const bytes = contents.subarray(options.start, options.end + 1)
      reads += 1
      stream.once('end', () => {
        if (reads === 1) {
          writeFileSync(logPath, Buffer.from(' rest\n'), { flag: 'a' })
          drain?.()
        } else {
          process.emit('SIGINT')
        }
      })
      queueMicrotask(() => {
        if (bytes.length > 0) stream.emit('data', bytes)
        stream.emit('end')
      })
      return stream as unknown as ReturnType<typeof import('node:fs').createReadStream>
    })

    expect(await logsCommand({ follow: true, lines: 1 })).toBe(0)
    expect(stdout.text()).toBe('partial€ rest\n')
  })

  it('continues following when startup rotation replaces the log file', async () => {
    withDaemonLog('old output that is longer\n')
    const stdout = captureStdout()
    const logPath = getDaemonLogPath()
    mockFollowIO()
    const logsCommand = await loadLogsCommand()
    let onChange: ((event: string, filename?: string) => void) | undefined

    watchMock.mockImplementation((_path: string, _options: { persistent: boolean }, listener: typeof onChange) => {
      onChange = listener
      return { close: vi.fn() }
    })
    createReadStreamMock.mockImplementation((path: string, options: { start: number, end: number }) => {
      const stream = new EventEmitter()
      const bytes = readFileSync(path).subarray(options.start, options.end + 1)
      queueMicrotask(() => {
        if (bytes.length > 0) stream.emit('data', bytes)
        stream.emit('end')
        process.emit('SIGINT')
      })
      return stream as unknown as ReturnType<typeof import('node:fs').createReadStream>
    })

    const pending = logsCommand({ follow: true, lines: 1 })
    await vi.waitFor(() => expect(onChange).toBeDefined())
    renameSync(logPath, `${logPath}.1`)
    writeFileSync(logPath, 'new output that is definitely longer than old\n')
    onChange?.('rename', 'daemon.log')

    await expect(pending).resolves.toBe(0)
    expect(stdout.text()).toBe('old output that is longer\nnew output that is definitely longer than old\n')
  })

  it('reads a completed copytruncate generation from zero even after rapid regrowth', async () => {
    withDaemonLog('old\n')
    const stdout = captureStdout()
    const logPath = getDaemonLogPath()
    mockFollowIO()
    const logsCommand = await loadLogsCommand()
    let onChange: ((event: string, filename?: string) => void) | undefined
    watchMock.mockImplementation((_path: string, _options: unknown, listener: typeof onChange) => {
      onChange = listener
      return { close: vi.fn() }
    })
    createReadStreamMock.mockImplementation((path: string, options: { start: number, end: number }) => {
      const stream = new EventEmitter()
      const bytes = readFileSync(path).subarray(options.start, options.end + 1)
      queueMicrotask(() => {
        stream.emit('data', bytes)
        stream.emit('end')
        onChange?.('change', 'daemon.log.rotation')
        process.emit('SIGINT')
      })
      return stream as unknown as ReturnType<typeof import('node:fs').createReadStream>
    })
    const pending = logsCommand({ follow: true, lines: 1 })
    await vi.waitFor(() => expect(onChange).toBeDefined())
    writeFileSync(`${logPath}.rotation`, 'pending:next')
    onChange?.('change', 'daemon.log.rotation')
    writeFileSync(logPath, 'new output longer than the old log\n')
    onChange?.('change', 'daemon.log')
    expect(createReadStreamMock).not.toHaveBeenCalled()
    writeFileSync(`${logPath}.rotation`, 'ready:next')
    onChange?.('change', 'daemon.log.rotation')
    await expect(pending).resolves.toBe(0)
    expect(stdout.text()).toBe('old\nnew output longer than the old log\n')
    expect(createReadStreamMock).toHaveBeenCalledTimes(1)
  })

  it('does not publish a stale read window across a copytruncate boundary', async () => {
    withDaemonLog('tail\n')
    const stdout = captureStdout()
    const logPath = getDaemonLogPath()
    mockFollowIO()
    const logsCommand = await loadLogsCommand()
    let reads = 0
    watchMock.mockImplementation(() => {
      writeFileSync(logPath, 'old unread window\n', { flag: 'a' })
      return { close: vi.fn() }
    })
    createReadStreamMock.mockImplementation((path: string, options: { start: number, end: number }) => {
      const stream = new EventEmitter()
      const bytes = readFileSync(path).subarray(options.start, options.end + 1)
      const readNumber = ++reads
      queueMicrotask(() => {
        if (readNumber === 1) {
          writeFileSync(`${logPath}.rotation`, 'pending:next')
          writeFileSync(logPath, 'complete new generation\n')
          writeFileSync(`${logPath}.rotation`, 'ready:next')
        }
        stream.emit('data', bytes)
        stream.emit('end')
        if (readNumber === 2) process.emit('SIGINT')
      })
      return stream as unknown as ReturnType<typeof import('node:fs').createReadStream>
    })
    expect(await logsCommand({ follow: true, lines: 1 })).toBe(0)
    expect(stdout.text()).toBe('tail\ncomplete new generation\n')
  })

  it.each([
    { phase: 'handoff', identity: 'native' },
    { phase: 'active read', identity: 'native' },
    { phase: 'handoff', identity: 'large colliding IDs' },
    { phase: 'active read', identity: 'large colliding IDs' },
  ])('keeps replacement bytes when rotation happens during $phase ($identity)', async ({ phase, identity }) => {
    withDaemonLog('tail\n')
    const stdout = captureStdout()
    const logPath = getDaemonLogPath()
    const replacement = 'replacement longer than the old log\n'
    let rotated = false
    const oldInode = 2n ** 54n
    const newInode = oldInode + 1n
    if (identity === 'large colliding IDs') {
      expect(newInode).not.toBe(oldInode)
      expect(Number(newInode)).toBe(Number(oldInode))
    }
    mockFollowIO(identity === 'large colliding IDs'
      ? { path: logPath, inode: () => rotated ? newInode : oldInode }
      : undefined)
    const logsCommand = await loadLogsCommand()
    let onChange: ((event: string, filename?: string) => void) | undefined
    let reads = 0
    const rotate = () => {
      renameSync(logPath, `${logPath}.1`)
      writeFileSync(logPath, replacement)
      rotated = true
    }
    watchMock.mockImplementation((_path: string, _options: unknown, listener: typeof onChange) => {
      onChange = listener
      if (phase === 'handoff') rotate()
      else writeFileSync(logPath, 'last old bytes\n', { flag: 'a' })
      return { close: vi.fn() }
    })
    createReadStreamMock.mockImplementation((path: string, options: { start: number, end: number }) => {
      const stream = new EventEmitter()
      const bytes = readFileSync(path).subarray(options.start, options.end + 1)
      const readNumber = ++reads
      queueMicrotask(() => {
        stream.emit('data', bytes)
        if (phase === 'active read' && readNumber === 1) {
          rotate()
          onChange?.('rename')
          onChange?.('rename', 'daemon.log')
        }
        stream.emit('end')
        if (phase === 'handoff' || readNumber === 2) process.emit('SIGINT')
      })
      return stream as unknown as ReturnType<typeof import('node:fs').createReadStream>
    })

    expect(await logsCommand({ follow: true, lines: 1 })).toBe(0)
    expect(stdout.text()).toBe(`tail\n${phase === 'active read' ? 'last old bytes\n' : ''}${replacement}`)
  })
})

describe('logs into a pipe', () => {
  // `looptroop logs | head`, which used to end in an unhandled EPIPE stack trace.
  it.runIf(process.platform !== 'win32').each([false, true])('ends quietly when the reader closes early (follow: %s)', async (follow) => {
    const root = mkdtempSync(join(tmpdir(), 'looptroop-logs-pipe-'))
    roots.push(root)
    const logPath = getDaemonLogPath(root)
    mkdirSync(dirname(logPath), { recursive: true })
    writeFileSync(logPath, 'a line of the daemon log\n'.repeat(100_000))

    const child = spawn(process.execPath, [
      resolve('node_modules/tsx/dist/cli.mjs'), resolve('server/cli/cli.ts'),
      'logs', '--lines', '100000', ...(follow ? ['--follow'] : []),
    ], { env: { ...process.env, LOOPTROOP_CONFIG_DIR: root }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.stdout.once('data', () => child.stdout.destroy())

    const [code] = await once(child, 'close') as [number | null]
    expect(stderr).toBe('')
    expect(code).toBe(0)
  }, 30_000)
})
