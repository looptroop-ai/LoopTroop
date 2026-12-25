import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, rmSync, statSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import { clearProjectDatabaseCache, getProjectDatabase } from '../../db/project'
import { sqlite } from '../../db/index'
import { appendLogEvent } from '../../log/executionLog'
import { exportLogEntries, queryLogPage } from '../../log/projection'
import { ticketRouter } from '../tickets'
import { health } from '../health'
import { createTestRepoManager, createUninitializedTestTicket, resetTestDb } from '../../test/integration'
import { createTicket, getTicketPaths, recordTicketErrorOccurrence, resolveLatestTicketErrorOccurrence } from '../../storage/tickets'
import * as ticketStorage from '../../storage/tickets'
import { getTicketContext } from '../../storage/ticketQueries'
import { ticketStatusHistory } from '../../db/schema'
import type {
  OpenCodeNativeLogEntry,
  OpenCodeNativeLogFile,
  OpenCodeNativeLogReadOptions,
} from '../../opencode/logDiagnostics'

type NativeLogReader = (
  file: OpenCodeNativeLogFile,
  sessionIds: string[],
  options?: OpenCodeNativeLogReadOptions,
) => Promise<OpenCodeNativeLogEntry[]>

const { listOpenCodeNativeLogFilesMock, readOpenCodeNativeLogFileMock } = vi.hoisted(() => ({
  listOpenCodeNativeLogFilesMock: vi.fn(() => [] as OpenCodeNativeLogFile[]),
  readOpenCodeNativeLogFileMock: vi.fn<NativeLogReader>(async () => []),
}))

vi.mock('../../opencode/logDiagnostics', async importOriginal => ({
  ...await importOriginal<typeof import('../../opencode/logDiagnostics')>(),
  listOpenCodeNativeLogFiles: listOpenCodeNativeLogFilesMock,
  readOpenCodeNativeLogFile: readOpenCodeNativeLogFileMock,
}))

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
}))

const repoManager = createTestRepoManager('log-projection-')
const app = new Hono()
app.route('/api', ticketRouter)
app.route('/api', health)

function createLogTestTicket() {
  const fixture = createUninitializedTestTicket(repoManager)
  mkdirSync(dirname(fixture.paths.executionLogPath), { recursive: true })
  return fixture
}

beforeEach(() => {
  clearProjectDatabaseCache()
  resetTestDb()
  listOpenCodeNativeLogFilesMock.mockReset()
  listOpenCodeNativeLogFilesMock.mockReturnValue([])
  readOpenCodeNativeLogFileMock.mockReset()
  readOpenCodeNativeLogFileMock.mockResolvedValue([])
})

function nativeCandidate(path: string): OpenCodeNativeLogFile {
  const stats = statSync(path)
  return {
    path,
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    fileIdentity: typeof stats.dev === 'number' && typeof stats.ino === 'number'
      ? `${stats.dev}:${stats.ino}`
      : undefined,
  }
}

async function writeNativeFixture(repoDir: string, name: string, size: number): Promise<string> {
  const path = join(repoDir, name)
  await fsPromises.writeFile(path, 'x'.repeat(size))
  return path
}

afterAll(() => {
  clearProjectDatabaseCache()
  repoManager.cleanup()
  sqlite.close()
})

describe('ticket log projection API', () => {
  it('pages each error occurrence within its own phase run even when retries share attempt 1', async () => {
    const { ticket } = createLogTestTicket()
    const context = getTicketContext(ticket.id)
    assert(context)
    const time = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
    context.projectDb.insert(ticketStatusHistory).values([
      { ticketId: context.localTicketId, newStatus: 'CODING', changedAt: time(0) },
      { ticketId: context.localTicketId, newStatus: 'BLOCKED_ERROR', changedAt: time(10) },
      { ticketId: context.localTicketId, newStatus: 'CODING', changedAt: time(20) },
      { ticketId: context.localTicketId, newStatus: 'BLOCKED_ERROR', changedAt: time(30) },
      { ticketId: context.localTicketId, newStatus: 'CODING', changedAt: time(40) },
    ]).run()
    const first = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'first failure', occurredAt: time(10) })
    assert(first)
    resolveLatestTicketErrorOccurrence(ticket.id, { resolutionStatus: 'RETRIED', resumedToStatus: 'CODING', resolvedAt: time(20) })
    const second = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'second failure', occurredAt: time(30) })
    assert(second)
    for (const second of [0, 9, 10, 19, 20, 25, 30, 31]) {
      appendLogEvent(ticket.id, 'debug', 'CODING', `coding-${second}`, { timestamp: time(second), phaseAttempt: 1 }, 'debug', 'CODING')
    }
    appendLogEvent(ticket.id, 'debug', 'DRAFTING_PRD', 'other phase', { timestamp: time(25) }, 'debug', 'DRAFTING_PRD')

    const baseUrl = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&errorOccurrenceId=${second.id}&limit=2&scope=lifecycle&phase=DRAFT&phaseAttempt=99&modelId=none&beadId=other`
    const response = await app.request(baseUrl)
    expect(response.status).toBe(200)
    const body = await response.json() as { entries: Array<{ content: string }>; olderCursor: string; totalEntries: number; boundary: unknown }
    expect(body.entries.map(entry => entry.content)).toEqual(['coding-25', 'coding-30'])
    expect(body.totalEntries).toBe(3)
    expect(body.boundary).toEqual({ phase: 'CODING', phaseAttempt: null, errorOccurrenceId: String(second.id), startedAt: time(20), endedAt: time(30) })
    const olderResponse = await app.request(`${baseUrl}&before=${encodeURIComponent(body.olderCursor)}`)
    expect((await olderResponse.json() as { entries: Array<{ content: string }>; hasOlder: boolean })).toMatchObject({
      entries: [{ content: 'coding-20' }], hasOlder: false,
    })
    const firstResponse = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&errorOccurrenceId=${first.id}`)
    expect((await firstResponse.json() as { entries: Array<{ content: string }> }).entries.map(entry => entry.content)).toEqual(['coding-0', 'coding-9', 'coding-10'])
    const exported = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs/export?view=debug&errorOccurrenceId=${second.id}`)
    expect(await exported.text()).toBe([20, 25, 30].map(second => `[${time(second)}] coding-${second}`).join('\n'))
  })

  it('rejects invalid and another ticket’s error occurrence IDs', async () => {
    const { ticket, project } = createLogTestTicket()
    const otherTicket = createTicket({ projectId: project.id, title: 'other ticket' })
    const otherOccurrence = recordTicketErrorOccurrence(otherTicket.id, { blockedFromStatus: 'CODING', errorMessage: 'other error' })
    assert(otherOccurrence)
    const baseUrl = `/api/tickets/${encodeURIComponent(ticket.id)}/logs`
    for (const id of ['0', '-1', 'NaN', '1.5', '9007199254740992', '']) {
      expect((await app.request(`${baseUrl}?errorOccurrenceId=${id}`)).status).toBe(400)
    }
    expect((await app.request(`${baseUrl}?errorOccurrenceId=${otherOccurrence.id}`)).status).toBe(404)
    expect((await app.request(`${baseUrl}/export?errorOccurrenceId=${otherOccurrence.id}`)).status).toBe(404)
  })

  it('selects the latest five records inside an explicit failure window before applying the limit', async () => {
    const { ticket } = createLogTestTicket()
    const time = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
    for (let second = 0; second <= 15; second += 1) {
      appendLogEvent(ticket.id, 'debug', 'CODING', `record-${second}`, { timestamp: time(second), secretKey: 'private-evidence' }, 'debug', 'CODING')
    }
    const response = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&phase=CODING&limit=5&startedAt=${time(1)}&endedAt=${time(8)}`)
    expect(response.status).toBe(200)
    const body = await response.json() as { entries: Array<{ content: string }>; totalEntries: number; boundary: unknown }
    expect(body.entries.map(entry => entry.content)).toEqual([4, 5, 6, 7, 8].map(second => `record-${second}`))
    expect(body.totalEntries).toBe(8)
    expect(body.boundary).toEqual({ phase: 'CODING', phaseAttempt: null, startedAt: time(1), endedAt: time(8) })
    expect(JSON.stringify(body)).not.toContain('private-evidence')
  })

  it('rejects invalid and reversed time bounds and normalizes valid offsets', async () => {
    const { ticket } = createLogTestTicket()
    const baseUrl = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug`
    for (const name of ['startedAt', 'endedAt']) {
      for (const value of ['', 'yesterday', '2026-01-01', '2026-02-30T00:00:00Z']) {
        expect((await app.request(`${baseUrl}&${name}=${encodeURIComponent(value)}`)).status).toBe(400)
      }
    }
    expect((await app.request(`${baseUrl}&startedAt=2026-01-01T00:00:02Z&endedAt=2026-01-01T00:00:01Z`)).status).toBe(400)
    const response = await app.request(`${baseUrl}&startedAt=${encodeURIComponent('2026-01-01T02:00:01+02:00')}&endedAt=2026-01-01T00:00:02Z`)
    expect(response.status).toBe(200)
    expect((await response.json() as { boundary: unknown }).boundary).toEqual({
      phase: null, phaseAttempt: null, startedAt: '2026-01-01T00:00:01.000Z', endedAt: '2026-01-01T00:00:02.000Z',
    })
  })

  it.each(['resolved', 'unresolved'])('starts after the %s predecessor using chronological timestamp order', async (predecessorState) => {
    const { ticket } = createLogTestTicket()
    const context = getTicketContext(ticket.id)
    assert(context)
    context.projectDb.insert(ticketStatusHistory).values({ ticketId: context.localTicketId, newStatus: 'CODING', changedAt: '2026-01-01T00:00:20Z' }).run()
    const predecessor = recordTicketErrorOccurrence(ticket.id, {
      blockedFromStatus: 'CODING', errorMessage: 'earlier failure',
      occurredAt: predecessorState === 'resolved' ? '2026-01-01T00:00:10.000Z' : '2026-01-01T00:00:20.500Z',
    })
    assert(predecessor)
    if (predecessorState === 'resolved') {
      resolveLatestTicketErrorOccurrence(ticket.id, { resolutionStatus: 'RETRIED', resumedToStatus: 'CODING', resolvedAt: '2026-01-01T02:00:20.500+02:00' })
    }
    const occurrence = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'current failure', occurredAt: '2026-01-01T00:00:30.000Z' })
    assert(occurrence)
    for (const milliseconds of [250, 500, 750]) {
      appendLogEvent(ticket.id, 'debug', 'CODING', `record-${milliseconds}`, { timestamp: `2026-01-01T00:00:20.${milliseconds}Z` }, 'debug', 'CODING')
    }
    const response = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&errorOccurrenceId=${occurrence.id}`)
    const body = await response.json() as { entries: Array<{ content: string }>; boundary: { startedAt: string } }
    expect(body.boundary.startedAt).toBe('2026-01-01T00:00:20.500Z')
    expect(body.entries.map(entry => entry.content)).toEqual(['record-500', 'record-750'])
  })

  it('reports ticket-context unavailability separately from an unknown occurrence', async () => {
    const { ticket } = createLogTestTicket()
    const occurrence = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'failure' })
    assert(occurrence)
    const contextSpy = vi.spyOn(ticketStorage, 'getTicketContext').mockReturnValue(undefined)
    try {
      expect((await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?errorOccurrenceId=${occurrence.id}`)).status).toBe(500)
      expect((await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs/export?errorOccurrenceId=${occurrence.id}`)).status).toBe(500)
    } finally {
      contextSpy.mockRestore()
    }
  })

  it('leaves ordinary log contents, exports and pagination metadata unchanged', async () => {
    const { ticket } = createLogTestTicket()
    const content = 'See https://example.com/search?q=loop&page=2#section; token: abc123; const password = "example";'
    for (let second = 1; second <= 3; second += 1) {
      appendLogEvent(ticket.id, 'debug', 'CODING', content, {
        timestamp: `2026-01-01T00:00:0${second}.000Z`, inputToken: 3, nextPageToken: 'opaque-page-token',
      }, 'debug', 'CODING')
    }
    const page = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 2 })
    assert(page)
    const baseUrl = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&phase=CODING&limit=2`
    const body = await (await app.request(baseUrl)).json() as { entries: Array<{ content: string; data: unknown }>; olderCursor: string }
    expect(body.entries.map(entry => entry.content)).toEqual([content, content])
    const firstEntry = body.entries[0]
    assert(firstEntry)
    expect(firstEntry.data).toMatchObject({ inputToken: 3, nextPageToken: 'opaque-page-token' })
    expect(body.olderCursor).toBe(page.olderCursor)
    const exported = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs/export?view=debug&phase=CODING`)
    expect(await exported.text()).toBe([1, 2, 3].map(second => `[2026-01-01T00:00:0${second}.000Z] ${content}`).join('\n'))
  })

  it('does not roll an entry back when a catch-up reads a line a live append already indexed', async () => {
    const { ticket } = createLogTestTicket()
    const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`
    const status = { entryId: 'build-status', op: 'upsert', streaming: false } as const
    appendLogEvent(ticket.id, 'info', 'CODING', 'before', { timestamp: at(1) }, 'system', 'CODING')
    await Promise.resolve()

    // v1 is written before the catch-up's stat and v2 after it, and each is indexed as it is
    // written. The catch-up still reads v1 from the cursor it started with: merging it again
    // would put v1 over v2.
    const realStat = fsPromises.stat
    const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementationOnce(async (...args: Parameters<typeof fsPromises.stat>) => {
      appendLogEvent(ticket.id, 'info', 'CODING', 'status v1', { ...status, timestamp: at(2) }, 'system', 'CODING')
      const stats = await realStat(...args)
      appendLogEvent(ticket.id, 'info', 'CODING', 'status v2', { ...status, timestamp: at(3) }, 'system', 'CODING')
      return stats
    })
    try {
      const page = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 10 })
      expect(statSpy).toHaveBeenCalled()
      expect(page?.entries.map(entry => entry.content)).toEqual(['before', 'status v2'])
    } finally {
      statSpy.mockRestore()
    }
  })

  it('recovers a line whose live indexing failed even after later lines were appended', async () => {
    const { ticket } = createLogTestTicket()
    const context = getTicketContext(ticket.id)
    assert(context)
    const query = () => queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 10 })
    const append = (second: number, content: string) => appendLogEvent(
      ticket.id, 'info', 'CODING', content, { timestamp: `2026-01-01T00:00:0${second}.000Z` }, 'system', 'CODING',
    )
    append(1, 'before')
    await Promise.resolve()
    expect((await query())?.entries.map(entry => entry.content)).toEqual(['before'])

    const projectSqlite = getProjectDatabase(context.projectRoot).sqlite
    projectSqlite.exec(`CREATE TEMP TRIGGER fail_one_line BEFORE INSERT ON execution_log_projection
      WHEN NEW.entry_json LIKE '%unindexed%' BEGIN SELECT RAISE(ABORT, 'injected projection failure'); END`)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      append(2, 'unindexed')
      append(3, 'after')
      await Promise.resolve()
    } finally {
      projectSqlite.exec('DROP TRIGGER fail_one_line')
      warn.mockRestore()
    }

    expect((await query())?.entries.map(entry => entry.content)).toEqual(['before', 'unindexed', 'after'])
    append(4, 'live again')
    await Promise.resolve()
    expect((await query())?.entries.map(entry => entry.content)).toEqual(['before', 'unindexed', 'after', 'live again'])
  })

  it('includes lines appended while a cold catch-up is reading the older tail', async () => {
    const { ticket, paths } = createLogTestTicket()
    const cold = Array.from({ length: 600 }, (_, index) => JSON.stringify({
      timestamp: `2026-01-01T00:00:00.${String(index).padStart(3, '0')}Z`, type: 'info', ticketId: ticket.id,
      phase: 'CODING', phaseAttempt: 1, status: 'CODING', source: 'system', message: `cold-${index}`,
    })).join('\n') + '\n'
    appendFileSync(paths.executionLogPath, cold)
    const realStat = fsPromises.stat
    const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementationOnce(async (...args: Parameters<typeof fsPromises.stat>) => {
      const stats = await realStat(...args)
      appendLogEvent(ticket.id, 'info', 'CODING', 'appended live', { timestamp: '2026-01-01T00:00:05.000Z' }, 'system', 'CODING')
      return stats
    })
    try {
      const page = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 1_000, includeTotals: true })
      expect(page?.totalEntries).toBe(601)
      expect(page?.entries.at(-1)?.content).toBe('appended live')
    } finally {
      statSpy.mockRestore()
    }
  })

  it('drops deleted logs even when the first line never reached the projection', async () => {
    const { ticket, paths } = createLogTestTicket()
    const context = getTicketContext(ticket.id)
    assert(context)
    // A first read, as when the ticket opens, creates the projection's tables.
    expect((await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 10 }))?.entries).toEqual([])
    const projectSqlite = getProjectDatabase(context.projectRoot).sqlite
    projectSqlite.exec(`CREATE TEMP TRIGGER poison_first_line BEFORE INSERT ON execution_log_projection
      WHEN NEW.entry_json LIKE '%poisoned%' BEGIN SELECT RAISE(ABORT, 'injected projection failure'); END`)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      appendLogEvent(ticket.id, 'info', 'CODING', 'poisoned', { timestamp: '2026-01-01T00:00:01.000Z' }, 'system', 'CODING')
      appendLogEvent(ticket.id, 'info', 'CODING', 'kept', { timestamp: '2026-01-01T00:00:02.000Z' }, 'system', 'CODING')
      await Promise.resolve()
    } finally {
      projectSqlite.exec('DROP TRIGGER poison_first_line')
      warn.mockRestore()
    }

    // Canceling with "delete logs" removes the files and leaves the projection to the next read,
    // which resets a channel whose cursor is past the end of its file. A row past the cursor
    // would survive that.
    rmSync(paths.executionLogPath)
    const page = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 10 })
    expect(page?.entries).toEqual([])
  })

  it('rejects a cursor reused for another occurrence instead of replaying its native session set', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    const context = getTicketContext(ticket.id)
    assert(context)
    const time = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
    context.projectDb.insert(ticketStatusHistory).values([
      { ticketId: context.localTicketId, newStatus: 'CODING', changedAt: time(0) },
      { ticketId: context.localTicketId, newStatus: 'CODING', changedAt: time(20) },
    ]).run()
    const first = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'first failure', occurredAt: time(10) })
    assert(first)
    resolveLatestTicketErrorOccurrence(ticket.id, { resolutionStatus: 'RETRIED', resumedToStatus: 'CODING', resolvedAt: time(20) })
    const second = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'second failure', occurredAt: time(30) })
    assert(second)
    appendLogEvent(ticket.id, 'info', 'CODING', 'first session owner', { timestamp: time(1), sessionId: 'first-session' }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'second session owner', { timestamp: time(21), sessionId: 'second-session' }, 'system', 'CODING')
    const nativePath = await writeNativeFixture(repoDir, 'window-cursor.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockResolvedValue([9, 29].map(second => ({
      timestamp: time(second), type: 'debug', source: 'debug', audience: 'debug', kind: 'session', op: 'append',
      phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native', message: `native-${second}`, content: `native-${second}`,
      sessionId: second === 9 ? 'first-session' : 'second-session', data: {}, nativeIdentity: `window-cursor.log:${second}`,
    })))
    const baseUrl = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&limit=1`
    const firstPage = await (await app.request(`${baseUrl}&errorOccurrenceId=${first.id}`)).json() as { olderCursor: string }
    assert(firstPage.olderCursor)
    const replay = await app.request(`${baseUrl}&errorOccurrenceId=${second.id}&before=${encodeURIComponent(firstPage.olderCursor)}`)
    expect(replay.status).toBe(409)
    expect(await replay.json()).toMatchObject({ code: 'LOG_CURSOR_EXPIRED' })
    const fresh = await (await app.request(`${baseUrl}&errorOccurrenceId=${second.id}`)).json() as { entries: Array<{ content: string }> }
    expect(fresh.entries.map(entry => entry.content)).toEqual(['native-29'])
  })

  it('keeps the latest same-time anonymous debug records across offset digit widths', async () => {
    const { ticket } = createLogTestTicket()
    const timestamp = new Date().toISOString()
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      appendLogEvent(ticket.id, 'debug', 'CODING', 'request failed', { timestamp, attempt }, 'debug', 'CODING')
    }
    const occurrence = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'failure', occurredAt: timestamp })
    assert(occurrence)
    const url = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&errorOccurrenceId=${occurrence.id}&limit=5`
    const response = await app.request(url)
    const body = await response.json() as { entries: Array<{ entryId: string; data: { attempt: number } }> }
    expect(body.entries.map(entry => entry.data.attempt)).toEqual([8, 9, 10, 11, 12])
    expect(new Set(body.entries.map(entry => entry.entryId)).size).toBe(5)
    expect((await (await app.request(url)).json() as typeof body).entries).toEqual(body.entries)
  })

  it('keeps stable evidence identities for same-time errors sharing one entry ID across pages and refreshes', async () => {
    const { ticket } = createLogTestTicket()
    const timestamp = new Date().toISOString()
    for (const attempt of [1, 2, 3, 4, 4]) {
      appendLogEvent(ticket.id, 'error', 'CODING', 'request failed', { timestamp, errorDetails: { attempt } }, 'model:provider/model', 'CODING', {
        entryId: 'shared-session:error', audience: 'ai', kind: 'error', op: 'append',
        sessionId: 'shared-session', modelId: 'provider/model',
      })
    }
    const occurrence = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'failure', occurredAt: timestamp })
    assert(occurrence)
    const baseUrl = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&errorOccurrenceId=${occurrence.id}&limit=3`
    type EvidenceEntry = { entryId: string; _logMirrorKey: string; _logMirrorOccurrence: number; data: { errorDetails: { attempt: number } } }
    const first = await (await app.request(baseUrl)).json() as { entries: EvidenceEntry[]; olderCursor: string; totalEntries: number }
    expect(first.totalEntries).toBe(5)
    expect(first.entries.map(entry => entry.data.errorDetails.attempt)).toEqual([3, 4, 4])
    const older = await (await app.request(`${baseUrl}&before=${encodeURIComponent(first.olderCursor)}`)).json() as { entries: EvidenceEntry[]; hasOlder: boolean }
    expect(older.hasOlder).toBe(false)
    const entries = [...older.entries, ...first.entries]
    expect(entries.map(entry => entry.data.errorDetails.attempt)).toEqual([1, 2, 3, 4, 4])
    expect(entries.map(entry => entry.entryId)).toEqual(Array(5).fill('shared-session:error'))
    const identity = (entry: EvidenceEntry) => `${entry._logMirrorKey}:${entry._logMirrorOccurrence}`
    expect(new Set(entries.map(identity)).size).toBe(5)
    const refreshed = await (await app.request(baseUrl)).json() as typeof first
    expect(refreshed.entries.map(identity)).toEqual(first.entries.map(identity))
    const ordinary = await (await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&phase=CODING`)).json() as typeof first
    expect(ordinary.entries.every(entry => entry._logMirrorKey === undefined && entry._logMirrorOccurrence === undefined)).toBe(true)
  })

  it('keeps the latest same-time native records across line number digit widths', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    const startedAt = new Date().toISOString()
    const timestamp = new Date(Date.parse(startedAt) + 1).toISOString()
    appendLogEvent(ticket.id, 'info', 'CODING', 'session owner', { timestamp: startedAt, sessionId: 'native-session' }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'other session owner', { timestamp: startedAt, sessionId: 'other-native-session' }, 'system', 'CODING')
    const occurrence = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'failure', occurredAt: timestamp })
    assert(occurrence)
    const nativePath = await writeNativeFixture(repoDir, 'same-time-native.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockResolvedValue(Array.from({ length: 12 }, (_, index) => ({
      timestamp, type: 'debug', source: 'debug', audience: 'debug', kind: 'session', op: 'append',
      phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native', message: `native-${index + 1}`, content: `native-${index + 1}`,
      sessionId: index % 2 === 0 ? 'native-session' : 'other-native-session', data: {}, nativeIdentity: `same-time-native.log:${index + 1}`,
    })))
    const response = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&errorOccurrenceId=${occurrence.id}&limit=5`)

    expect((await response.json() as { entries: Array<{ content: string }> }).entries.map(entry => entry.content)).toEqual([
      'native-8', 'native-9', 'native-10', 'native-11', 'native-12',
    ])
  })

  it('keeps complete structured diagnostics and bounds native rows from a reused debug session', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    const context = getTicketContext(ticket.id)
    assert(context)
    const time = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
    context.projectDb.insert(ticketStatusHistory).values({ ticketId: context.localTicketId, newStatus: 'CODING', changedAt: time(20) }).run()
    const occurrence = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'failure', occurredAt: time(30) })
    assert(occurrence)
    const longEvidence = 'provider evidence '.repeat(200)
    appendLogEvent(ticket.id, 'debug', 'CODING', 'request failure', {
      timestamp: time(22), sessionId: 'reused-session', modelId: 'provider/model',
      error: { message: longEvidence, details: { statusCode: 401, authorization: 'Bearer private-value', apiKey: 'private-key', outputTokens: 42 } },
    }, 'debug', 'CODING')
    const nativePath = await writeNativeFixture(repoDir, 'error-context.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockResolvedValue([5, 19, 20, 25, 30, 31].map(second => ({
      timestamp: time(second), type: 'debug', source: 'debug', audience: 'debug',
      kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1,
      status: 'opencode_native', message: `native-${second}`, content: `native-${second}`,
      sessionId: 'reused-session', data: { rawLine: `msg="native-${second}" authorization="Bearer native-secret"` },
      nativeIdentity: `error-context.log:${second}`,
    })))
    const baseUrl = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&errorOccurrenceId=${occurrence.id}&limit=2`
    const firstResponse = await app.request(baseUrl)
    const first = await firstResponse.json() as { entries: Array<{ content: string }>; olderCursor: string; totalEntries: number }
    expect(first.totalEntries).toBe(4)
    expect(first.entries.map(entry => entry.content)).toEqual(['native-25', 'native-30'])
    const olderResponse = await app.request(`${baseUrl}&before=${encodeURIComponent(first.olderCursor)}`)
    const older = await olderResponse.json() as { entries: Array<Record<string, unknown>>; hasOlder: boolean }
    expect(older.entries.map(entry => entry.content)).toEqual(['native-20', 'request failure'])
    expect(older.hasOlder).toBe(false)
    expect(older.entries[1]).toMatchObject({ data: {
      sessionId: 'reused-session', modelId: 'provider/model',
      error: { message: longEvidence, details: { statusCode: 401, authorization: '[redacted]', apiKey: '[redacted]', outputTokens: 42 } },
    } })
    const payload = JSON.stringify([first, older])
    expect(payload).not.toContain('private-value')
    expect(payload).not.toContain('private-key')
    expect(payload).not.toContain('native-secret')
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledWith(nativeCandidate(nativePath), ['reused-session'], expect.any(Object))
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledTimes(1)
  })

  it.each(['saved occurrence', 'phase/bead window'])('finds native evidence from earlier ownership for a %s', async (scope) => {
    const { ticket, project, repoDir } = createLogTestTicket()
    const context = getTicketContext(ticket.id)
    assert(context)
    const time = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
    context.projectDb.insert(ticketStatusHistory).values({ ticketId: context.localTicketId, newStatus: 'CODING', changedAt: time(20) }).run()
    appendLogEvent(ticket.id, 'info', 'CODING', 'earlier session owner', {
      timestamp: time(5), sessionId: 'earlier-session', phaseAttempt: 2, beadId: 'target-bead',
    }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'DRAFTING_PRD', 'another phase owner', {
      timestamp: time(5), sessionId: 'other-phase-session',
    }, 'system', 'DRAFTING_PRD')
    const otherTicket = createTicket({ projectId: project.id, title: 'another ticket' })
    appendLogEvent(otherTicket.id, 'info', 'CODING', 'another ticket owner', {
      timestamp: time(5), sessionId: 'other-ticket-session',
    }, 'system', 'CODING')
    if (scope === 'phase/bead window') {
      appendLogEvent(ticket.id, 'info', 'CODING', 'another bead owner', {
        timestamp: time(5), sessionId: 'other-bead-session', phaseAttempt: 2, beadId: 'other-bead',
      }, 'system', 'CODING')
      appendLogEvent(ticket.id, 'info', 'CODING', 'another attempt owner', {
        timestamp: time(5), sessionId: 'other-attempt-session', phaseAttempt: 1, beadId: 'target-bead',
      }, 'system', 'CODING')
    }
    const occurrence = recordTicketErrorOccurrence(ticket.id, { blockedFromStatus: 'CODING', errorMessage: 'failure', occurredAt: time(30) })
    assert(occurrence)
    const nativePath = await writeNativeFixture(repoDir, 'earlier-session.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    const rows = [10, 19, 20, 25, 30, 31].map(second => ({ sessionId: 'earlier-session', second, content: `native-${second}` }))
    rows.push(...['other-phase-session', 'other-ticket-session', 'other-bead-session', 'other-attempt-session'].map(sessionId => ({ sessionId, second: 25, content: sessionId })))
    readOpenCodeNativeLogFileMock.mockResolvedValue(rows.map(({ sessionId, second, content }, index) => ({
      timestamp: time(second), type: 'debug', source: 'debug', audience: 'debug', kind: 'session', op: 'append',
      phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native', message: content, content,
      sessionId, data: {}, nativeIdentity: `earlier-session.log:${index + 1}`,
    })))
    const query = scope === 'saved occurrence'
      ? `errorOccurrenceId=${occurrence.id}`
      : `phase=CODING&phaseAttempt=2&beadId=target-bead&startedAt=${time(20)}&endedAt=${time(30)}`
    const baseUrl = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=debug&limit=2&${query}`
    const response = await app.request(baseUrl)
    expect(response.status).toBe(200)
    const first = await response.json() as { entries: Array<{ content: string }>; totalEntries: number; olderCursor: string }
    expect(first.entries.map(entry => entry.content)).toEqual(['native-25', 'native-30'])
    expect(first.totalEntries).toBe(3)
    const older = await (await app.request(`${baseUrl}&before=${encodeURIComponent(first.olderCursor)}`)).json() as { entries: Array<{ content: string }>; hasOlder: boolean }
    expect(older.entries.map(entry => entry.content)).toEqual(['native-20'])
    expect(older.hasOlder).toBe(false)
    const exported = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs/export?view=debug&${query}`)
    expect(await exported.text()).toBe([20, 25, 30].map(second => `[${time(second)}] native-${second}`).join('\n'))
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledWith(nativeCandidate(nativePath), ['earlier-session'], expect.any(Object))
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledTimes(1)
  })

  it('filters command chatter before paginating the overview', async () => {
    const { ticket } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'visible milestone', {}, 'system', 'CODING')
    for (let index = 0; index < 25; index += 1) {
      appendLogEvent(ticket.id, 'info', 'CODING', `[CMD] $ command-${index}`, {}, 'system', 'CODING')
    }

    const overview = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=overview`)
    expect(overview.status).toBe(200)
    expect((await overview.json() as { entries: Array<{ content: string }> }).entries.map(entry => entry.content))
      .toEqual(['visible milestone'])

    const commands = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=command`)
    expect(commands.status).toBe(200)
    const commandBody = await commands.json() as { entries: Array<{ content: string }>; hasOlder: boolean }
    expect(commandBody.entries).toHaveLength(20)
    expect(commandBody.entries.every(entry => entry.content.startsWith('[CMD]'))).toBe(true)
    expect(commandBody.hasOlder).toBe(true)
  })

  it('filters historical rows by bead id so completed bead transcripts remain addressable', async () => {
    const { ticket } = createLogTestTicket()
    appendLogEvent(ticket.id, 'model_output', 'CODING', 'older bead output', {
      audience: 'ai',
      kind: 'text',
      entryId: 'bead-1-output',
      beadId: 'bead-1',
      beadIteration: 1,
    }, 'opencode', 'CODING')
    appendLogEvent(ticket.id, 'model_output', 'CODING', 'other bead output', {
      audience: 'ai',
      kind: 'text',
      entryId: 'bead-2-output',
      beadId: 'bead-2',
      beadIteration: 1,
    }, 'opencode', 'CODING')

    const response = await app.request(
      `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=ai&beadId=bead-1`,
    )
    expect(response.status).toBe(200)
    expect((await response.json() as { entries: Array<{ entryId: string }> }).entries.map((entry) => entry.entryId))
      .toEqual(['bead-1-output'])
  })

  it('filters AI detail-only rows before paginating the overview', async () => {
    const { ticket } = createLogTestTicket()
    for (let index = 0; index < 25; index += 1) {
      appendLogEvent(ticket.id, 'model_output', 'CODING', `tool detail ${index}`, {
        audience: 'ai',
        kind: 'tool',
        entryId: `tool-detail-${index}`,
      }, 'opencode', 'CODING')
    }
    appendLogEvent(ticket.id, 'info', 'CODING', 'visible milestone', {}, 'system', 'CODING')

    const overview = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=overview`)
    expect(overview.status).toBe(200)
    expect(await overview.json()).toEqual(expect.objectContaining({
      entries: [expect.objectContaining({ content: 'visible milestone' })],
      totalEntries: 1,
      hasOlder: false,
    }))
  })

  it('paginates newest rows during a shared cold projection catch-up', async () => {
    const { ticket, paths } = createLogTestTicket()
    const lines = Array.from({ length: 2_000 }, (_, index) => JSON.stringify({
      timestamp: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      type: 'info',
      ticketId: ticket.id,
      phase: 'CODING',
      phaseAttempt: 1,
      status: 'CODING',
      source: 'system',
      message: `cold-${index}`,
      content: `cold-${index}`,
    })).join('\n') + '\n'
    appendFileSync(paths.executionLogPath, lines)

    const firstHistory = app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=overview`)
    const secondHistory = app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=overview`)
    const healthResponse = await app.request('/api/health')
    expect(healthResponse.status).toBe(200)
    expect(await healthResponse.json()).toEqual(expect.objectContaining({ status: 'ok' }))

    const [first, second] = await Promise.all([firstHistory, secondHistory])
    const firstBody = await first.json() as {
      entries: Array<{ content: string }>
      hasOlder: boolean
      olderCursor: string
      totalEntries: number
      totalTextLines: number
    }
    const secondBody = await second.json() as typeof firstBody
    expect(firstBody.entries.map(({ content }) => content)).toEqual(
      Array.from({ length: 20 }, (_, index) => `cold-${1_980 + index}`),
    )
    expect(secondBody).toEqual(firstBody)
    expect(firstBody.hasOlder).toBe(true)
    expect(firstBody.olderCursor).toEqual(expect.any(String))
    expect(firstBody.totalEntries).toBe(2_000)
    expect(firstBody.totalTextLines).toBe(2_000)
  })

  it('returns newest matching rows first, pages older rows, and exports complete history', async () => {
    const { ticket } = createLogTestTicket()
    for (let index = 0; index < 4; index += 1) {
      appendLogEvent(ticket.id, 'info', 'CODING', `row-${index}`, { timestamp: `2026-01-01T00:00:0${index}.000Z` }, 'system', 'CODING')
    }

    const first = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=overview&limit=2`)
    expect(first.status).toBe(200)
    const firstBody = await first.json() as {
      entries: Array<{ content: string }>
      hasOlder: boolean
      olderCursor: string
      totalEntries: number
      totalTextLines: number
    }
    expect(firstBody.entries.map(entry => entry.content)).toEqual(['row-2', 'row-3'])
    expect(firstBody.hasOlder).toBe(true)
    expect(firstBody.totalEntries).toBe(4)
    expect(firstBody.totalTextLines).toBe(4)

    const older = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=overview&limit=2&before=${encodeURIComponent(firstBody.olderCursor)}`)
    const olderBody = await older.json() as {
      entries: Array<{ content: string }>
      totalEntries?: number
      totalTextLines?: number
    }
    expect(olderBody.entries.map(entry => entry.content)).toEqual(['row-0', 'row-1'])
    expect(olderBody.totalEntries).toBeUndefined()
    expect(olderBody.totalTextLines).toBeUndefined()

    const exported = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs/export?scope=phase&phase=CODING&view=overview`)
    expect(exported.headers.get('content-type')).toContain('text/plain')
    expect((await exported.text()).split('\n').map(line => line.slice(-5))).toEqual(['row-0', 'row-1', 'row-2', 'row-3'])
  })

  it('exports the same complete history whether it fits one page or five', async () => {
    const { ticket } = createLogTestTicket()
    for (let index = 0; index < 5; index += 1) {
      appendLogEvent(ticket.id, 'info', 'CODING', `row-${index}`, { timestamp: `2026-01-01T00:00:0${index}.000Z` }, 'system', 'CODING')
    }
    const query = { scope: 'phase', phase: 'CODING', view: 'overview' } as const

    const singlePage = await exportLogEntries(ticket.id, query)
    // One row per page walks four cursors, so an off-by-one or a reversed page order
    // shows up here and nowhere else.
    const manyPages = await exportLogEntries(ticket.id, query, { pageSize: 1 })

    expect(singlePage?.map(entry => entry.content))
      .toEqual(['row-0', 'row-1', 'row-2', 'row-3', 'row-4'])
    expect(manyPages).toEqual(singlePage)

    // A page size below one asks SQLite for nothing, and the walk would end on the first
    // turn — a complete export replaced by an empty one, with nothing to say so.
    await expect(exportLogEntries(ticket.id, query, { pageSize: 0 })).rejects.toThrow(RangeError)
  })

  describe.each(['ai', 'activity'] as const)('%s history read as one set', (view) => {
    function seed(count = 5) {
      const fixture = createLogTestTicket()
      const rows = Array.from({ length: count }, (_, index) => ({
        type: 'model_output', phase: 'CODING', phaseAttempt: 1, source: 'opencode', audience: 'ai', kind: 'prompt',
        op: 'append', entryId: `row-${index}`, timestamp: `2026-01-01T00:00:0${index}.000Z`, content: `row-${index}`,
      }))
      appendFileSync(fixture.paths.executionLogPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
      return fixture
    }
    const query = { scope: 'phase', phase: 'CODING', view } as const

    /** Runs `change` when the export catches up for its second slice. */
    async function exportWhile(ticketId: string, path: string, change: () => void) {
      const realStat = fsPromises.stat
      let catchUps = 0
      const stat = vi.spyOn(fsPromises, 'stat').mockImplementation((target, options) => {
        if (target === path && ++catchUps === 2) change()
        return realStat(target, options)
      })
      try {
        const exported = await exportLogEntries(ticketId, query, { pageSize: 2 })
        expect(catchUps).toBeGreaterThan(1)
        return exported
      } finally {
        stat.mockRestore()
      }
    }

    function countSetQueries() {
      const read = { count: 0 }
      const spies = (['all', 'get'] as const).map((method) => {
        const real = StatementSync.prototype[method] as (...args: unknown[]) => unknown
        return vi.spyOn(StatementSync.prototype, method).mockImplementation(function (this: StatementSync, ...args: unknown[]) {
          if (/text_lines|LIMIT/.test(this.sourceSQL) && this.sourceSQL.includes('execution_log_projection')) read.count += 1
          return real.apply(this, args) as never
        })
      })
      return { read, restore: () => spies.forEach(spy => spy.mockRestore()) }
    }

    it('chooses the exported rows once however many slices they fill', async () => {
      const { ticket } = seed()
      await queryLogPage(ticket.id, { ...query, limit: 1 })
      const { read, restore } = countSetQueries()
      try {
        const exported = await exportLogEntries(ticket.id, query, { pageSize: 1 })
        expect(exported?.map(entry => entry.content)).toEqual(['row-0', 'row-1', 'row-2', 'row-3', 'row-4'])
        expect(read.count).toBe(1)
      } finally {
        restore()
      }
    })

    it('reads a first page and its totals in one query, and reports zero totals for no rows', async () => {
      const { ticket } = seed()
      await queryLogPage(ticket.id, { ...query, limit: 1 })
      const { read, restore } = countSetQueries()
      try {
        const page = await queryLogPage(ticket.id, { ...query, limit: 2 })
        expect(page).toMatchObject({
          entries: [{ content: 'row-3' }, { content: 'row-4' }], hasOlder: true, totalEntries: 5, totalTextLines: 5,
        })
        expect(read.count).toBe(1)
      } finally {
        restore()
      }
      expect(await queryLogPage(ticket.id, { ...query, phase: 'DRAFTING_PRD', limit: 2 })).toMatchObject({
        entries: [], olderCursor: null, hasOlder: false, totalEntries: 0, totalTextLines: 0,
      })
    })

    it('returns nothing rather than a prefix when the ticket is deleted between two slices', async () => {
      const { ticket } = seed()
      await queryLogPage(ticket.id, { ...query, limit: 1 })
      const context = getTicketContext(ticket.id)!
      const pause = vi.spyOn(globalThis, 'setImmediate').mockImplementationOnce(((resume: () => void) => {
        getProjectDatabase(context.projectRoot).sqlite.prepare('DELETE FROM tickets WHERE id = ?').run(context.localTicketId)
        resume()
      }) as never)
      try {
        expect(await exportLogEntries(ticket.id, query, { pageSize: 2 })).toBeNull()
        expect(pause).toHaveBeenCalled()
      } finally {
        pause.mockRestore()
      }
    })

    it('leaves out rows pruned and uses rows changed while the export runs', async () => {
      const { ticket, paths } = seed()
      const context = getTicketContext(ticket.id)!
      const { sqlite: projectSqlite } = getProjectDatabase(context.projectRoot)
      const exported = await exportWhile(ticket.id, paths.executionLogPath, () => {
        projectSqlite.prepare("DELETE FROM execution_log_projection WHERE json_extract(entry_json, '$.entryId') = 'row-1'").run()
        projectSqlite.prepare("UPDATE execution_log_projection SET entry_json = replace(entry_json, '\"content\":\"row-0\"', '\"content\":\"changed\"') WHERE json_extract(entry_json, '$.entryId') = 'row-0'").run()
      })
      expect(exported?.map(entry => entry.content)).toEqual(['changed', 'row-2', 'row-3', 'row-4'])
    })
  })

  it('counts logical text lines for the complete filtered result without applying the page cursor', async () => {
    const { ticket } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'first\nsecond\nthird', {}, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', '', {}, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', '[CMD] $ ignored-overview\nsecond-command-line', {}, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'RUNNING_FINAL_TEST', 'different phase\nline', {}, 'system', 'RUNNING_FINAL_TEST')

    const overviewResponse = await app.request(
      `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=overview&limit=1`,
    )
    const overview = await overviewResponse.json() as {
      olderCursor: string
      totalEntries: number
      totalTextLines: number
    }
    expect(overview.totalEntries).toBe(2)
    expect(overview.totalTextLines).toBe(3)

    const olderResponse = await app.request(
      `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=overview&limit=1&before=${encodeURIComponent(overview.olderCursor)}`,
    )
    expect(await olderResponse.json()).not.toEqual(expect.objectContaining({
      totalEntries: expect.any(Number),
      totalTextLines: expect.any(Number),
    }))

    const commandResponse = await app.request(
      `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=command`,
    )
    expect(await commandResponse.json()).toEqual(expect.objectContaining({
      totalEntries: 1,
      totalTextLines: 2,
    }))
  })

  it('uses the shared classification for command, error, AI, and debug views', async () => {
    const { ticket } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', '[CMD] $ npm test', {}, 'system', 'CODING')
    appendLogEvent(ticket.id, 'error', 'CODING', 'failed', {}, 'error', 'CODING')
    appendLogEvent(ticket.id, 'model_output', 'CODING', 'thinking', { audience: 'ai', modelId: 'test/model' }, 'opencode', 'CODING')
    appendLogEvent(ticket.id, 'debug', 'CODING', 'trace', {}, 'debug', 'CODING')

    for (const [view, expected] of [['command', '[CMD] $ npm test'], ['error', 'failed'], ['ai', 'thinking'], ['debug', 'trace']] as const) {
      const response = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=lifecycle&view=${view}`)
      expect(response.status).toBe(200)
      expect((await response.json() as { entries: Array<{ content: string }> }).entries.map(entry => entry.content)).toContain(expected)
    }
  })

  it('pages compact activity evidence across channels without changing source log content', async () => {
    const { ticket } = createLogTestTicket()
    const paths = getTicketPaths(ticket.id)
    if (!paths) throw new Error('Expected ticket paths for the test ticket')
    const fields = { phaseAttempt: 2, modelId: 'test/model', sessionId: 'session-activity' }
    const time = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
    const prompt = '[PROMPT] test/model prompt #1\n' + 'prompt body '.repeat(100)
    const text = '  ' + 'response text '.repeat(100) + '  '
    const continuation = '[CMD] is literal model text. ' + 'continuation '.repeat(100)
    appendLogEvent(ticket.id, 'info', 'CODING', prompt, {
      ...fields, timestamp: time(0), audience: 'ai', kind: 'prompt', entryId: 'activity-prompt',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'First AI activity observed.', {
      ...fields, timestamp: time(1), audience: 'all', kind: 'milestone', entryId: 'activity-started',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'Session retry #1: provider unavailable.', {
      ...fields, timestamp: time(3), audience: 'ai', kind: 'session', entryId: 'activity-retry',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'error', 'CODING', 'Workflow deadline timeout after 1000ms', {
      ...fields, timestamp: time(4), audience: 'debug', kind: 'error', entryId: 'activity-timeout',
    }, 'error', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'OpenCode coding_main: test/model session=session-activity, messages=1, responseChars=20.', {
      ...fields, timestamp: time(4), audience: 'all', kind: 'milestone', entryId: 'activity-result',
    }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'model_output', 'CODING', 'middle detail dropped from compact activity.', {
      ...fields, timestamp: time(5), audience: 'ai', kind: 'reasoning', entryId: 'activity-middle-detail',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'AI session completed.', {
      ...fields, timestamp: time(6), audience: 'all', kind: 'milestone', entryId: 'activity-completed',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'model_output', 'CODING', text, {
      ...fields, timestamp: time(7), audience: 'ai', kind: 'text', entryId: 'activity-text',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', '[PROMPT] test/model prompt #2', {
      ...fields, timestamp: time(8), audience: 'ai', kind: 'prompt', entryId: 'activity-prompt-2',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'model_output', 'CODING', continuation, {
      ...fields, timestamp: time(8), audience: 'ai', kind: 'reasoning', entryId: 'activity-continuation',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'debug', 'CODING', 'raw debug chatter', {
      ...fields, timestamp: time(8), kind: 'milestone',
    }, 'debug', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', '[CMD] $ ignored-command', {
      ...fields, timestamp: time(9), kind: 'milestone',
    }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'error', 'CODING', '[CMD] $ npm test  →  error: exit 1', {
      ...fields, timestamp: time(9), audience: 'all', kind: 'error', entryId: 'failed-command',
    }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'model_output', 'CODING', 'Unlinked detail without session metadata', {
      phaseAttempt: 2, modelId: fields.modelId, timestamp: '2026-01-01T00:00:09.500Z',
      audience: 'ai', kind: 'text', entryId: 'orphan-detail',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'other attempt', {
      ...fields, phaseAttempt: 1, timestamp: time(10), kind: 'prompt',
    }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'RUNNING_FINAL_TEST', 'other phase', {
      ...fields, timestamp: time(11), kind: 'prompt',
    }, 'system', 'RUNNING_FINAL_TEST')
    appendFileSync(paths.aiLogPath, JSON.stringify({
      ...fields, phase: 'CODING', status: 'CODING', timestamp: time(2), type: 'info',
      audience: 'ai', kind: 'tool', source: 'model:test/model', entryId: 'activity-tool',
      content: 'tool output '.repeat(100),
    }) + '\n')

    const url = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&phaseAttempt=2&view=activity&limit=1`
    const entries: Array<{ entryId: string; content: string; modelId: string; sessionId: string }> = []
    let before: string | null = null
    let totalEntries: number | undefined
    do {
      const response = await app.request(url + (before ? `&before=${encodeURIComponent(before)}` : ''))
      expect(response.status).toBe(200)
      const page = await response.json() as { entries: typeof entries; olderCursor: string | null; hasOlder: boolean; totalEntries?: number }
      totalEntries ??= page.totalEntries
      entries.unshift(...page.entries)
      before = page.hasOlder ? page.olderCursor : null
    } while (before)

    const activityIds = [
      'activity-prompt', 'activity-started', 'activity-tool', 'activity-retry',
      'activity-timeout', 'activity-result', 'activity-completed', 'activity-text', 'activity-prompt-2', 'activity-continuation', 'orphan-detail',
    ]
    expect(entries.map(entry => entry.entryId)).toEqual(activityIds)
    expect(totalEntries).toBe(activityIds.length)
    expect(entries.filter(entry => entry.entryId !== 'orphan-detail')
      .every(entry => entry.modelId === fields.modelId && entry.sessionId === fields.sessionId)).toBe(true)
    expect(entries.at(-1)?.sessionId).toBeUndefined()
    const firstEntry = entries.at(0)
    if (!firstEntry) throw new Error('Expected activity entries')
    expect(firstEntry.content).toBe(prompt.slice(0, 256))
    expect(entries.find(entry => entry.entryId === 'activity-continuation')?.content).toBe(continuation.slice(0, 256))
    expect(entries.map(entry => entry.entryId)).not.toContain('failed-command')
    expect(entries.map(entry => entry.entryId)).not.toContain('activity-middle-detail')
    expect(entries.find(entry => entry.entryId === 'activity-text')?.content).toBe(text.trim().slice(0, 256))
    expect(listOpenCodeNativeLogFilesMock).not.toHaveBeenCalled()
    const activityExport = await exportLogEntries(ticket.id, {
      scope: 'phase', phase: 'CODING', phaseAttempt: 2, view: 'activity',
    }, { pageSize: 2 })
    expect(activityExport?.map(entry => entry.entryId)).toEqual(activityIds)
    expect(activityExport?.find(entry => entry.entryId === 'activity-prompt')?.content).toBe(prompt)
    expect(activityExport?.find(entry => entry.entryId === 'activity-continuation')?.content).toBe(continuation)
    expect(activityExport?.find(entry => entry.entryId === 'activity-text')?.content).toBe(text)
    expect(activityExport?.map(entry => entry.entryId)).not.toContain('activity-middle-detail')
    expect(activityExport?.find(entry => entry.entryId === 'orphan-detail')?.content).toBe('Unlinked detail without session metadata')
    const exportedText = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs/export?scope=phase&phase=CODING&phaseAttempt=2&view=activity`)
    expect(exportedText.status).toBe(200)
    expect(await exportedText.text()).toContain(continuation)
    const original = await exportLogEntries(ticket.id, {
      scope: 'phase', phase: 'CODING', phaseAttempt: 2, view: 'ai',
    })
    expect(original?.find(entry => entry.entryId === 'activity-prompt')?.content).toBe(prompt)
    expect(original?.find(entry => entry.entryId === 'activity-text')?.content).toBe(text)
  })

  it('uses per-channel append order for equal-timestamp activity pages', async () => {
    const { ticket } = createLogTestTicket()
    const timestamp = '2026-01-01T00:00:01.000Z'
    appendLogEvent(ticket.id, 'info', 'CODING', 'prior idle', {
      timestamp, audience: 'all', kind: 'milestone', entryId: 'z-prior-idle', sessionId: 'same-turn',
    }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'next prompt', {
      timestamp, audience: 'all', kind: 'prompt', entryId: 'a-next-prompt', sessionId: 'same-turn',
    }, 'system', 'CODING')
    const query = { scope: 'phase', phase: 'CODING', view: 'activity', limit: 1 } as const

    const newest = await queryLogPage(ticket.id, query)
    expect(newest?.entries.map(entry => entry.content)).toEqual(['next prompt'])
    expect(newest?.hasOlder).toBe(true)
    const cursor = newest?.olderCursor
    if (!cursor) throw new Error('Expected a cursor for the older activity page')
    const older = await queryLogPage(ticket.id, { ...query, before: cursor })
    expect(older?.entries.map(entry => entry.content)).toEqual(['prior idle'])
    expect(older?.hasOlder).toBe(false)
  })

  it('orders an updated session status by its latest activity timestamp', async () => {
    const { ticket } = createLogTestTicket()
    const fields = {
      audience: 'ai', kind: 'session', entryId: 'session-1:status', sessionId: 'session-1',
      modelId: 'test/model', op: 'upsert', streaming: false,
    } as const
    appendLogEvent(ticket.id, 'info', 'CODING', 'Session status: busy.', {
      ...fields, timestamp: '2026-01-01T00:00:01.000Z',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'error', 'CODING', 'Session retry #1: rate limited.', {
      ...fields, entryId: 'session-1:retry:1', op: 'append', timestamp: '2026-01-01T00:00:02.000Z',
    }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'Session status: busy.', {
      ...fields, timestamp: '2026-01-01T00:00:03.000Z',
    }, 'model:test/model', 'CODING')

    const latest = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'activity', limit: 1 })
    expect(latest?.entries.map(entry => entry.content)).toEqual(['Session status: busy.'])
    expect(latest?.entries[0]?.timestamp).toBe('2026-01-01T00:00:03.000Z')
    if (!latest?.olderCursor) throw new Error('Expected the retry notice on an older page')
    const older = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'activity', limit: 1, before: latest.olderCursor,
    })
    expect(older?.entries.map(entry => entry.content)).toEqual(['Session retry #1: rate limited.'])
    expect(older?.hasOlder).toBe(false)
  })

  it('uses the ticket/phase/attempt index for activity candidate scans', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', phaseAttempt: 1, view: 'activity', limit: 1 })
    const context = getTicketContext(ticket.id)
    if (!context) throw new Error('Expected ticket context')
    const plan = getProjectDatabase(repoDir).sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT p.identity FROM execution_log_projection AS p
      WHERE p.ticket_id = ? AND p.phase = ? AND p.phase_attempt = ?
        AND p.classification != 'command'
        AND json_extract(p.entry_json, '$.kind') IN ('prompt', 'milestone', 'session', 'error', 'text', 'tool')
      ORDER BY CASE WHEN p.timestamp = '' THEN 1 ELSE 0 END DESC,
        p.timestamp DESC, p.channel DESC, p.ordinal DESC
    `).all(context.localTicketId, 'CODING', 1) as Array<{ detail: string }>
    expect(plan.some(row => row.detail.includes('idx_execution_log_projection_activity')
      && row.detail.includes('phase=?') && row.detail.includes('phase_attempt=?'))).toBe(true)
  })

  it('makes historical DEBUG a four-source ticket-scoped union', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'system row', {
      sessionId: 'session-debug', phaseAttempt: 2, timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'model_output', 'CODING', 'AI row', {
      audience: 'ai', kind: 'text', sessionId: 'session-debug', entryId: 'ai-row',
      phaseAttempt: 2, timestamp: '2026-01-01T00:00:02.000Z',
    }, 'opencode', 'CODING')
    appendLogEvent(ticket.id, 'debug', 'CODING', 'debug row', {
      phaseAttempt: 2, timestamp: '2026-01-01T00:00:03.000Z',
    }, 'debug', 'CODING')
    const nativePath = await writeNativeFixture(repoDir, 'debug.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockResolvedValue([
      {
        timestamp: '2026-01-01T00:00:04.000Z', type: 'debug', source: 'debug', audience: 'debug',
        kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1,
        status: 'opencode_native', message: 'native row', content: 'native row',
        sessionId: 'session-debug', data: {}, nativeIdentity: 'debug.log:1',
      },
      {
        timestamp: '2026-01-01T00:00:05.000Z', type: 'debug', source: 'debug', audience: 'debug',
        kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1,
        status: 'opencode_native', message: 'other ticket native row', content: 'other ticket native row',
        sessionId: 'other-ticket-session', data: {}, nativeIdentity: 'debug.log:2',
      },
    ])

    const response = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&phaseAttempt=2&view=debug&limit=2`)
    expect(response.status).toBe(200)
    const body = await response.json() as { entries: Array<{ content: string }>; olderCursor: string | null }
    const pages = [body.entries]
    let before = body.olderCursor
    while (before) {
      const olderResponse = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&phaseAttempt=2&view=debug&limit=2&before=${encodeURIComponent(before)}`)
      expect(olderResponse.status).toBe(200)
      const olderBody = await olderResponse.json() as { entries: Array<{ content: string }>; olderCursor: string | null }
      pages.push(olderBody.entries)
      before = olderBody.olderCursor
    }
    expect(pages.toReversed().flatMap(page => page.map(entry => entry.content))).toEqual([
      'system row', 'AI row', 'debug row', 'native row',
    ])
    expect(new Set(pages.flatMap(page => page.map(entry => entry.content))).size).toBe(4)
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledWith(
      nativeCandidate(nativePath),
      ['session-debug'],
      expect.objectContaining({ startOffset: 0, startLine: 0 }),
    )
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledTimes(1)
  })

  it('keeps native DEBUG rows when their session owner has a different model', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'session owner', {
      sessionId: 'session-native-model',
      modelId: 'test/owner-model',
      timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativePath = await writeNativeFixture(repoDir, 'native-model.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockResolvedValue([{
      timestamp: '2026-01-01T00:00:02.000Z', type: 'debug', source: 'debug', audience: 'debug',
      kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1,
      status: 'opencode_native', message: 'native model row', content: 'native model row',
      sessionId: 'session-native-model', data: {}, nativeIdentity: 'native-model.log:1',
      modelId: 'test/native-model',
    } as unknown as OpenCodeNativeLogEntry])

    const page = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'debug', modelId: 'test/native-model', limit: 20,
    })

    expect(page?.entries.map(entry => entry.content)).toEqual(['native model row'])
  })

  it('uses the native timestamp index for newest and older keyset pages', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-plan', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativeEntry = (entryId: string, timestamp: string): OpenCodeNativeLogEntry => ({
      timestamp, type: 'debug', source: 'debug', audience: 'debug', kind: 'session', op: 'append',
      phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native', message: entryId, content: entryId,
      sessionId: 'session-plan', data: {}, nativeIdentity: 'native.log:' + entryId,
    })
    const nativePath = await writeNativeFixture(repoDir, 'native-plan.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockResolvedValue([
      nativeEntry('native-new', '2026-01-01T00:00:03.000Z'),
      nativeEntry('native-old', '2026-01-01T00:00:02.000Z'),
    ])

    const first = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'debug', limit: 1,
    })
    expect(first?.olderCursor).toEqual(expect.any(String))
    const cursor = JSON.parse(Buffer.from(first!.olderCursor!, 'base64url').toString('utf8')) as {
      nativeSnapshot: string
      timestamp: string
      mirrorKey: string
    }
    const sqlite = getProjectDatabase(repoDir).sqlite
    const ticketContext = getTicketContext(ticket.id)
    expect(ticketContext?.localTicketId).toEqual(expect.any(Number))
    const snapshotFile = sqlite.prepare(`
      SELECT path, generation, session_ids
      FROM execution_log_native_snapshot_files
      WHERE ticket_id = ? AND snapshot_key = ?
    `).get(ticketContext!.localTicketId, cursor.nativeSnapshot) as {
      path: string
      generation: number
      session_ids: string
    }
    const indexedRows = sqlite.prepare(`
      SELECT COUNT(*) AS count
      FROM execution_log_native_index_entries
      WHERE ticket_id = ? AND path = ? AND generation = ?
    `).get(ticketContext!.localTicketId, snapshotFile.path, snapshotFile.generation) as { count: number }
    const snapshotPointers = sqlite.prepare(`
      SELECT COUNT(*) AS count
      FROM execution_log_native_snapshot_files
      WHERE ticket_id = ? AND snapshot_key = ?
    `).get(ticketContext!.localTicketId, cursor.nativeSnapshot) as { count: number }
    expect(indexedRows.count).toBe(2)
    expect(snapshotPointers.count).toBe(1)
    const newestPlan = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT timestamp, sort_key, model_id, entry_json
      FROM execution_log_native_index_entries
      WHERE ticket_id = ? AND path = ? AND generation = ? AND session_id = ?
      ORDER BY timestamp_rank DESC, timestamp DESC, sort_key DESC
      LIMIT 2
    `).all(ticketContext!.localTicketId, snapshotFile.path, snapshotFile.generation, 'session-plan') as Array<{ detail: string }>
    const olderPlan = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT timestamp, sort_key, model_id, entry_json
      FROM execution_log_native_index_entries
      WHERE ticket_id = ? AND path = ? AND generation = ? AND session_id = ?
        AND (timestamp_rank, timestamp, sort_key) < (?, ?, ?)
      ORDER BY timestamp_rank DESC, timestamp DESC, sort_key DESC
      LIMIT 2
    `).all(ticketContext!.localTicketId, snapshotFile.path, snapshotFile.generation, 'session-plan', 0, cursor.timestamp, cursor.mirrorKey) as Array<{ detail: string }>
    expect(newestPlan.map(row => row.detail).join(' ')).toContain('idx_execution_log_native_index_entries_order')
    expect(olderPlan.map(row => row.detail).join(' ')).toContain('idx_execution_log_native_index_entries_order')
    expect((newestPlan.map(row => row.detail).join(' ') + ' ' + olderPlan.map(row => row.detail).join(' ')))
      .not.toContain('USE TEMP B-TREE FOR ORDER BY')
    const actualPlan = sqlite.prepare(`
      EXPLAIN QUERY PLAN
      SELECT timestamp, sort_key, model_id, entry_json, e.path, e.generation, e.line_number
      FROM execution_log_native_index_entries AS e
        INDEXED BY idx_execution_log_native_index_entries_global
      JOIN execution_log_native_snapshot_files AS sf
        ON sf.ticket_id = e.ticket_id AND sf.snapshot_key = ? AND sf.path = e.path
      WHERE e.ticket_id = ? AND e.session_id = ?
        AND e.generation >= sf.root_generation AND e.generation <= sf.generation
        AND NOT EXISTS (
          SELECT 1 FROM execution_log_native_index_versions AS newer
          WHERE newer.ticket_id = e.ticket_id AND newer.path = e.path
            AND newer.generation > e.generation AND newer.generation <= sf.generation
            AND newer.replace_from_line <= e.line_number
        )
        AND (e.timestamp_rank, e.timestamp, e.sort_key) < (?, ?, ?)
      ORDER BY e.timestamp_rank DESC, e.timestamp DESC, e.sort_key DESC, e.line_number DESC
      LIMIT ?
    `).all(cursor.nativeSnapshot, ticketContext!.localTicketId, 'session-plan', 0, cursor.timestamp, cursor.mirrorKey, 2) as Array<{ detail: string }>
    const actualPlanDetails = actualPlan.map(row => row.detail).join(' ')
    expect(actualPlanDetails).toContain('idx_execution_log_native_index_entries_global')
    expect(actualPlanDetails).toContain('sqlite_autoindex_execution_log_native_index_versions_1')
    expect(actualPlanDetails).not.toContain('USE TEMP B-TREE FOR ORDER BY')
  })

  it('pages persisted debug rows when a ticket has no native sessions', async () => {
    const { ticket } = createLogTestTicket()
    appendLogEvent(ticket.id, 'debug', 'CODING', 'persisted debug newest', { timestamp: '2026-01-01T00:00:03.000Z' }, 'debug', 'CODING')
    appendLogEvent(ticket.id, 'debug', 'CODING', 'persisted debug oldest', { timestamp: '2026-01-01T00:00:01.000Z' }, 'debug', 'CODING')
    const first = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'debug', limit: 1,
    })
    expect(first?.entries).toHaveLength(1)
    expect(first?.olderCursor).toEqual(expect.any(String))
    const older = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'debug', limit: 1, before: first!.olderCursor!,
    })
    expect(older?.entries.map(entry => entry.content)).toEqual(['persisted debug oldest'])
  })

  it('reports an expired native cursor instead of returning a partial page', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-expiry', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativeEntry = (entryId: string): OpenCodeNativeLogEntry => ({
      timestamp: '2026-01-01T00:00:02.000Z', type: 'debug', source: 'debug', audience: 'debug', kind: 'session', op: 'append',
      phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native', message: entryId, content: entryId,
      sessionId: 'session-expiry', data: {}, nativeIdentity: 'native.log:' + entryId,
    })
    const nativePath = await writeNativeFixture(repoDir, 'native-expiry.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockResolvedValue([nativeEntry('rotation-1'), nativeEntry('rotation-2')])
    const first = await app.request('/api/tickets/' + encodeURIComponent(ticket.id) + '/logs?scope=phase&phase=CODING&view=debug&limit=1')
    const firstBody = await first.json() as { olderCursor: string }
    expect(firstBody.olderCursor).toEqual(expect.any(String))

    for (let rotation = 3; rotation <= 7; rotation += 1) {
      await fsPromises.writeFile(nativePath, 'x'.repeat(rotation + 1))
      listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
      readOpenCodeNativeLogFileMock.mockResolvedValue([nativeEntry('rotation-' + rotation)])
      const response = await app.request('/api/tickets/' + encodeURIComponent(ticket.id) + '/logs?scope=phase&phase=CODING&view=debug&limit=1')
      expect(response.status).toBe(200)
    }

    const expired = await app.request(
      '/api/tickets/' + encodeURIComponent(ticket.id) + '/logs?scope=phase&phase=CODING&view=debug&limit=1&before=' + encodeURIComponent(firstBody.olderCursor),
    )
    expect(expired.status).toBe(409)
    expect(await expired.json()).toMatchObject({ code: 'LOG_CURSOR_EXPIRED' })
  })

  it('does not cache an empty complete history when a native candidate read fails', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-read-error', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativePath = await writeNativeFixture(repoDir, 'unreadable.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockRejectedValue(new Error('EACCES'))

    const response = await app.request('/api/tickets/' + encodeURIComponent(ticket.id) + '/logs?scope=phase&phase=CODING&view=debug')
    expect(response.status).toBe(500)
  })

  it('accepts native growth after the captured boundary during indexing', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-source-change', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativePath = await writeNativeFixture(repoDir, 'source-change.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockImplementation(async (file, _sessions, options) => {
      await fsPromises.appendFile(nativePath, 'y')
      const entry = {
        timestamp: '2026-01-01T00:00:02.000Z', type: 'debug', source: 'debug', audience: 'debug',
        kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1,
        status: 'opencode_native', message: 'native row', content: 'native row',
        sessionId: 'session-source-change', data: {}, nativeIdentity: 'source-change.log:1',
      } satisfies OpenCodeNativeLogEntry
      options?.onEntry?.(entry, { lineNumber: 0, byteOffset: 0, byteLength: file.size, complete: true })
      if (options?.stats) {
        options.stats.bytesRead = file.size
        options.stats.linesRead = 1
        options.stats.indexedOffset = file.size
        options.stats.indexedLines = 1
        options.stats.indexedHash = createHash('sha256').update('xx').digest('hex')
        options.stats.tailOffset = file.size
        options.stats.endedWithNewline = true
        options.stats.entriesRead = 1
      }
      return []
    })

    const response = await app.request('/api/tickets/' + encodeURIComponent(ticket.id) + '/logs?scope=phase&phase=CODING&view=debug')
    expect(response.status).toBe(200)
    expect((await response.json()).entries.map((entry: { content: string }) => entry.content)).toContain('native row')
  })

  it('fails closed when indexed native bytes are rewritten during indexing', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-source-rewrite', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativePath = await writeNativeFixture(repoDir, 'source-rewrite.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockImplementation(async (file, _sessions, options) => {
      await fsPromises.writeFile(nativePath, 'zx')
      const entry = {
        timestamp: '2026-01-01T00:00:02.000Z', type: 'debug', source: 'debug', audience: 'debug',
        kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1,
        status: 'opencode_native', message: 'native row', content: 'native row',
        sessionId: 'session-source-rewrite', data: {}, nativeIdentity: 'source-rewrite.log:1',
      } satisfies OpenCodeNativeLogEntry
      options?.onEntry?.(entry, { lineNumber: 0, byteOffset: 0, byteLength: file.size, complete: true })
      if (options?.stats) {
        options.stats.indexedOffset = file.size
        options.stats.indexedLines = 1
        options.stats.indexedHash = createHash('sha256').update('xx').digest('hex')
        options.stats.tailOffset = file.size
        options.stats.endedWithNewline = true
        options.stats.entriesRead = 1
      }
      return []
    })

    const response = await app.request('/api/tickets/' + encodeURIComponent(ticket.id) + '/logs?scope=phase&phase=CODING&view=debug')
    expect(response.status).toBe(500)
  })

  it('fails closed when an unterminated native tail is rewritten during indexing', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-tail-rewrite', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const prefix = 'p'.repeat(100)
    const oldTail = 'old-tail'
    const newTail = 'new-tail'
    const nativePath = join(repoDir, 'partial-tail-rewrite.log')
    await fsPromises.writeFile(nativePath, prefix + oldTail)
    const candidate = nativeCandidate(nativePath)
    listOpenCodeNativeLogFilesMock.mockReturnValue([candidate])
    readOpenCodeNativeLogFileMock.mockImplementation(async (_file, _sessions, options) => {
      options?.onEntry?.({
        timestamp: '2026-01-01T00:00:02.000Z', type: 'debug', source: 'debug', audience: 'debug',
        kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1,
        status: 'opencode_native', message: 'stale tail', content: 'stale tail',
        sessionId: 'session-tail-rewrite', data: {}, nativeIdentity: 'partial-tail-rewrite.log:1',
      }, {
        lineNumber: 1, byteOffset: prefix.length, byteLength: oldTail.length, complete: false,
      })
      if (options?.stats) {
        options.stats.bytesRead = candidate.size
        options.stats.linesRead = 1
        options.stats.indexedOffset = prefix.length
        options.stats.indexedLines = 1
        options.stats.indexedHash = createHash('sha256').update(prefix).digest('hex')
        options.stats.tailOffset = prefix.length
        options.stats.tailHash = createHash('sha256').update(oldTail).digest('hex')
        options.stats.endedWithNewline = false
        options.stats.entriesRead = 1
      }
      await fsPromises.writeFile(nativePath, prefix + newTail)
      return []
    })

    const response = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=debug`)
    expect(response.status).toBe(500)
    const context = getTicketContext(ticket.id)
    const rows = getProjectDatabase(repoDir).sqlite.prepare(`
      SELECT COUNT(*) AS count
      FROM execution_log_native_index_entries
      WHERE ticket_id = ? AND path = ?
    `).get(context!.localTicketId, nativePath) as { count: number }
    expect(rows.count).toBe(0)
  })

  it('refreshes same-size native rewrites while keeping an older cursor immutable', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-rewrite', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativePath = await writeNativeFixture(repoDir, 'same-size-rewrite.log', 100)
    await fsPromises.utimes(nativePath, 100, 100)
    let revision = 1
    listOpenCodeNativeLogFilesMock.mockImplementation(() => [nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockImplementation(async () => [2, 3].map(second => ({
      timestamp: `2026-01-01T00:00:0${second}.000Z`, type: 'debug', source: 'debug', audience: 'debug',
      kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native',
      message: `revision-${revision}-${second}`, content: `revision-${revision}-${second}`,
      sessionId: 'session-rewrite', data: {}, nativeIdentity: `native.log:${second}`,
    })))
    const query = { scope: 'phase', phase: 'CODING', view: 'debug', limit: 1 } as const
    const first = await queryLogPage(ticket.id, query)
    expect(first?.entries.map(entry => entry.content)).toEqual(['revision-1-3'])
    await fsPromises.writeFile(nativePath, 'y'.repeat(100))
    await fsPromises.utimes(nativePath, 200, 200)
    revision = 2
    const fresh = await queryLogPage(ticket.id, query)
    expect(fresh?.entries.map(entry => entry.content)).toEqual(['revision-2-3'])
    const older = await queryLogPage(ticket.id, { ...query, before: first!.olderCursor! })
    expect(older?.entries.map(entry => entry.content)).toEqual(['revision-1-2'])
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledTimes(2)
  })

  it('replaces a same-inode native file when a growing rewrite changes the indexed prefix', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-growing-rewrite', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativePath = join(repoDir, 'growing-rewrite.log')
    await fsPromises.writeFile(nativePath, 'x'.repeat(100))
    let revision = 1
    listOpenCodeNativeLogFilesMock.mockImplementation(() => {
      return [nativeCandidate(nativePath)]
    })
    readOpenCodeNativeLogFileMock.mockImplementation(async (file, _sessions, options) => {
      const records = [2, 3].map(second => ({
        timestamp: `2026-01-01T00:00:0${second}.000Z`, type: 'debug', source: 'debug', audience: 'debug',
        kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native',
        message: `revision-${revision}-${second}`, content: `revision-${revision}-${second}`,
        sessionId: 'session-growing-rewrite', data: {}, nativeIdentity: `growing-rewrite.log:${second}`,
      } satisfies OpenCodeNativeLogEntry))
      const startOffset = options?.startOffset ?? 0
      const startLine = options?.startLine ?? 0
      records.forEach((record, index) => options?.onEntry?.(record, {
        lineNumber: startLine + index,
        byteOffset: startOffset + index * 50,
        byteLength: 50,
        complete: true,
      }))
      if (options?.stats) {
        options.stats.linesRead = records.length
        options.stats.indexedOffset = file.size
        options.stats.indexedLines = startLine + records.length
        options.stats.tailOffset = file.size
        options.stats.endedWithNewline = true
        options.stats.entriesRead = records.length
      }
      return []
    })

    const query = { scope: 'phase', phase: 'CODING', view: 'debug', limit: 20 } as const
    const first = await queryLogPage(ticket.id, query)
    expect(first?.entries.map(entry => entry.content)).toEqual([
      'ticket session', 'revision-1-2', 'revision-1-3',
    ])

    await fsPromises.writeFile(nativePath, 'y'.repeat(130))
    revision = 2
    const fresh = await queryLogPage(ticket.id, query)
    expect(fresh?.entries.map(entry => entry.content)).toEqual([
      'ticket session', 'revision-2-2', 'revision-2-3',
    ])
    expect(readOpenCodeNativeLogFileMock.mock.calls[1]?.[2]).toEqual(expect.objectContaining({
      startOffset: 0,
      startLine: 0,
    }))
  })

  it('indexes an append from the saved byte offset and snapshots one generation pointer', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-append', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativePath = join(repoDir, 'native.log')
    await fsPromises.writeFile(nativePath, 'x'.repeat(100))
    let appended = false
    const nativeEntry = (entryId: string, timestamp: string): OpenCodeNativeLogEntry => ({
      timestamp, type: 'debug', source: 'debug', audience: 'debug', kind: 'session', op: 'append',
      phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native', message: entryId, content: entryId,
      sessionId: 'session-append', data: {}, nativeIdentity: `native.log:${entryId}`,
    })
    listOpenCodeNativeLogFilesMock.mockImplementation(() => {
      return [nativeCandidate(nativePath)]
    })
    readOpenCodeNativeLogFileMock.mockImplementation(async (file, _sessions, options) => {
      const records = appended
        ? [nativeEntry('third', '2026-01-01T00:00:04.000Z')]
        : [nativeEntry('first', '2026-01-01T00:00:02.000Z'), nativeEntry('second', '2026-01-01T00:00:03.000Z')]
      const startOffset = options?.startOffset ?? 0
      const startLine = options?.startLine ?? 0
      records.forEach((record, index) => options?.onEntry?.(record, {
        lineNumber: startLine + index,
        byteOffset: startOffset + index * 15,
        byteLength: 15,
        complete: true,
      }))
      if (options?.stats) {
        options.stats.linesRead = records.length
        options.stats.indexedOffset = file.size
        options.stats.indexedLines = startLine + records.length
        options.stats.tailOffset = file.size
        options.stats.endedWithNewline = true
        options.stats.entriesRead = records.length
      }
      return []
    })

    const first = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'debug', limit: 20,
    })
    expect(first?.entries.map(entry => entry.content)).toEqual(['ticket session', 'first', 'second'])
    await fsPromises.appendFile(nativePath, 'x'.repeat(30))
    appended = true
    const second = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'debug', limit: 20,
    })
    expect(second?.entries.map(entry => entry.content)).toEqual(['ticket session', 'first', 'second', 'third'])
    expect(readOpenCodeNativeLogFileMock.mock.calls[1]?.[2]).toEqual(expect.objectContaining({
      startOffset: 100,
      startLine: 2,
    }))

    const sqlite = getProjectDatabase(repoDir).sqlite
    const ticketContext = getTicketContext(ticket.id)
    const generations = sqlite.prepare(`
      SELECT COUNT(*) AS count
      FROM execution_log_native_index_versions
      WHERE ticket_id = ? AND path = ?
    `).get(ticketContext!.localTicketId, nativePath) as { count: number }
    const indexed = sqlite.prepare(`
      SELECT COUNT(*) AS count
      FROM execution_log_native_index_entries
      WHERE ticket_id = ? AND path = ?
    `).get(ticketContext!.localTicketId, nativePath) as { count: number }
    const prefix = sqlite.prepare(`
      SELECT prefix_hash FROM execution_log_native_index_files
      WHERE ticket_id = ? AND path = ?
    `).get(ticketContext!.localTicketId, nativePath) as { prefix_hash: string | null }
    const snapshotPointers = sqlite.prepare(`
      SELECT COUNT(*) AS count
      FROM execution_log_native_snapshot_files
      WHERE ticket_id = ?
    `).get(ticketContext!.localTicketId) as { count: number }
    expect(generations.count).toBe(2)
    expect(indexed.count).toBe(3)
    expect(prefix.prefix_hash).toEqual(expect.any(String))
    expect(snapshotPointers.count).toBe(2)
    const exported = await exportLogEntries(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'debug',
    }, { pageSize: 1 })
    expect(exported?.map(entry => entry.content)).toEqual(['ticket session', 'first', 'second', 'third'])
  })

  it('bounds a missing-session prefix before appending the suffix for every session', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'session A', {
      sessionId: 'session-a', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    let fileSize = 200
    const nativePath = await writeNativeFixture(repoDir, 'missing-session.log', fileSize)
    const records = [
      ['session-a', 'A old'],
      ['session-b', 'B old'],
      ['session-b', 'B new'],
      ['session-a', 'A new'],
    ] as const
    const nativeEntry = (sessionId: string, content: string, index: number): OpenCodeNativeLogEntry => ({
      timestamp: `2026-01-01T00:00:0${index}.000Z`, type: 'debug', source: 'debug', audience: 'debug',
      kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native',
      message: content, content, sessionId, data: {}, nativeIdentity: `native.log:${index}`,
    })
    listOpenCodeNativeLogFilesMock.mockImplementation(() => [nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockImplementation(async (_file, sessions, options) => {
      const start = (options?.startOffset ?? 0) >= 200 ? 2 : 0
      const end = fileSize === 200 ? 2 : records.length
      for (let index = start; index < end; index += 1) {
        const [sessionId, content] = records[index]!
        if (!sessions.includes(sessionId)) continue
        options?.onEntry?.(nativeEntry(sessionId, content, index), {
          lineNumber: index,
          byteOffset: index * 100,
          byteLength: 100,
          complete: true,
        })
      }
      if (options?.stats) {
        options.stats.indexedOffset = fileSize
        options.stats.indexedLines = fileSize === 200 ? 2 : 4
        options.stats.tailOffset = fileSize
      }
      return []
    })

    const first = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 20 })
    expect(first?.entries.map(entry => entry.content)).toContain('A old')
    appendLogEvent(ticket.id, 'info', 'CODING', 'session B', {
      sessionId: 'session-b', timestamp: '2026-01-01T00:00:02.000Z',
    }, 'system', 'CODING')
    fileSize = 400
    await fsPromises.appendFile(nativePath, 'x'.repeat(200))
    const second = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 20 })
    const nativeContents = second?.entries
      .filter(entry => entry.source === 'debug' && entry.phase === 'opencode_native')
      .map(entry => entry.content)
    expect(nativeContents).toEqual(['A old', 'B old', 'B new', 'A new'])
    expect(nativeContents?.filter(content => content === 'B new')).toHaveLength(1)
  })

  it('replaces an existing unterminated tail while adding a newly requested session', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'session A', {
      sessionId: 'session-tail-a', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    let appended = false
    const nativePath = await writeNativeFixture(repoDir, 'tail.log', 100)
    const nativeEntry = (sessionId: string, content: string, index: number): OpenCodeNativeLogEntry => ({
      timestamp: `2026-01-01T00:00:0${index}.000Z`, type: 'debug', source: 'debug', audience: 'debug',
      kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native',
      message: content, content, sessionId, data: {}, nativeIdentity: `tail.log:${index}`,
    })
    listOpenCodeNativeLogFilesMock.mockImplementation(() => [nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockImplementation(async (_file, sessions, options) => {
      const records: Array<[string, string]> = appended
        ? [['session-tail-a', 'A tail'], ['session-tail-b', 'B new']]
        : [['session-tail-a', 'A tail']]
      for (const [index, [sessionId, content]] of records.entries()) {
        if (!sessions.includes(sessionId)) continue
        options?.onEntry?.(nativeEntry(sessionId, content, index), {
          lineNumber: index, byteOffset: index * 100, byteLength: 100, complete: true,
        })
      }
      if (options?.stats) {
        options.stats.indexedOffset = appended ? 0 : 0
        options.stats.indexedLines = 0
        options.stats.tailOffset = 0
      }
      return []
    })

    const first = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 20 })
    expect(first?.entries.map(entry => entry.content)).toContain('A tail')
    appended = true
    await fsPromises.appendFile(nativePath, 'x'.repeat(100))
    appendLogEvent(ticket.id, 'info', 'CODING', 'session B', {
      sessionId: 'session-tail-b', timestamp: '2026-01-01T00:00:02.000Z',
    }, 'system', 'CODING')
    const second = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 20 })
    const nativeContents = second?.entries
      .filter(entry => entry.source === 'debug' && entry.phase === 'opencode_native')
      .map(entry => entry.content)
    expect(nativeContents).toEqual(['A tail', 'B new'])
  })

  it('retains the current manifest when snapshot timestamps tie or roll back', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'session for rotation', {
      sessionId: 'session-clock', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    let rotation = 0
    const nativePath = await writeNativeFixture(repoDir, 'clock.log', 100)
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => rotation < 6 ? 1000 : 500)
    listOpenCodeNativeLogFilesMock.mockImplementation(() => [nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockImplementation(async (_file, _sessions, options) => {
      const content = `rotation-${rotation}`
      options?.onEntry?.({
        timestamp: '2026-01-01T00:00:02.000Z', type: 'debug', source: 'debug', audience: 'debug',
        kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native',
        message: content, content, sessionId: 'session-clock', data: {}, nativeIdentity: `clock.log:${rotation}`,
      }, { lineNumber: 0, byteOffset: 0, byteLength: 100, complete: true })
      if (options?.stats) {
        options.stats.indexedOffset = rotation + 100
        options.stats.indexedLines = 1
        options.stats.tailOffset = rotation + 100
      }
      return []
    })
    try {
      let lastPage
      for (rotation = 0; rotation < 12; rotation += 1) {
        await fsPromises.writeFile(nativePath, 'x'.repeat(rotation + 100))
        lastPage = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'debug', limit: 1 })
        expect(lastPage?.entries).toEqual(expect.any(Array))
      }
      const cursor = JSON.parse(Buffer.from(lastPage!.olderCursor!, 'base64url').toString('utf8')) as { nativeSnapshot: string }
      const db = getProjectDatabase(repoDir).sqlite
      const context = getTicketContext(ticket.id)
      const current = db.prepare(`
        SELECT generation FROM execution_log_native_index_files
        WHERE ticket_id = ? AND path = ?
      `).get(context!.localTicketId, nativePath) as { generation: number }
      const currentPointer = db.prepare(`
        SELECT generation FROM execution_log_native_snapshot_files
        WHERE ticket_id = ? AND snapshot_key = ? AND path = ?
      `).get(context!.localTicketId, cursor.nativeSnapshot, nativePath) as { generation: number }
      expect(currentPointer.generation).toBe(current.generation)
      const snapshots = db.prepare(`
        SELECT COUNT(*) AS count FROM execution_log_native_snapshots WHERE ticket_id = ?
      `).get(context!.localTicketId) as { count: number }
      expect(snapshots.count).toBe(4)
    } finally {
      clock.mockRestore()
    }
  })

  it('keeps unrelated native rotation out of the ticket snapshot and ingests it separately', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-incremental', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativeEntry = (): OpenCodeNativeLogEntry => ({
      timestamp: '2026-01-01T00:00:02.000Z', type: 'debug', source: 'debug', audience: 'debug', kind: 'session', op: 'append',
      phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native', message: 'ticket native', content: 'ticket native',
      sessionId: 'session-incremental', data: {}, nativeIdentity: 'relevant.log:1',
    })
    const relevantPath = await writeNativeFixture(repoDir, 'relevant.log', 2)
    const unrelatedPath = await writeNativeFixture(repoDir, 'unrelated.log', 2)
    listOpenCodeNativeLogFilesMock.mockImplementation(() => [
      nativeCandidate(relevantPath),
      nativeCandidate(unrelatedPath),
    ])
    readOpenCodeNativeLogFileMock.mockImplementation(async file => file.path === relevantPath ? [nativeEntry()] : [])

    const first = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'debug', limit: 20,
    })
    expect(first?.entries.map(entry => entry.content)).toContain('ticket native')
    readOpenCodeNativeLogFileMock.mockClear()
    await fsPromises.writeFile(unrelatedPath, 'y'.repeat(3))
    const second = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'debug', limit: 20,
    })
    expect(second?.entries.map(entry => entry.content)).toContain('ticket native')
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledTimes(1)
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledWith(
      nativeCandidate(unrelatedPath),
      ['session-incremental'],
      expect.objectContaining({ startOffset: 0, startLine: 0 }),
    )
  })

  it('serializes native ingestion across concurrent phase session scopes', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'attempt one', {
      sessionId: 'session-one', phaseAttempt: 1, timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'attempt two', {
      sessionId: 'session-two', phaseAttempt: 2, timestamp: '2026-01-01T00:00:02.000Z',
    }, 'system', 'CODING')
    const nativeEntry = (sessionId: string): OpenCodeNativeLogEntry => ({
      timestamp: '2026-01-01T00:00:03.000Z', type: 'debug', source: 'debug', audience: 'debug',
      kind: 'session', op: 'append', phase: 'opencode_native', phaseAttempt: 1,
      status: 'opencode_native', message: sessionId, content: sessionId, sessionId,
      data: {}, nativeIdentity: `native.log:${sessionId}`,
    })
    const nativePath = await writeNativeFixture(repoDir, 'native-concurrent.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    let readCount = 0
    let releaseFirst!: () => void
    let firstReadStarted!: () => void
    const firstRead = new Promise<void>(resolve => { firstReadStarted = resolve })
    const firstReadRelease = new Promise<void>(resolve => { releaseFirst = resolve })
    readOpenCodeNativeLogFileMock.mockImplementation(async (_file, sessions) => {
      readCount += 1
      if (readCount === 1) {
        firstReadStarted()
        await firstReadRelease
      }
      return sessions.map(nativeEntry)
    })

    const firstRequest = queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', phaseAttempt: 1, view: 'debug', limit: 20,
    })
    await firstRead
    const secondRequest = queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', phaseAttempt: 2, view: 'debug', limit: 20,
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(readCount).toBe(1)
    releaseFirst()

    const [first, second] = await Promise.all([firstRequest, secondRequest])
    expect(first?.entries.map(entry => entry.content)).toContain('session-one')
    expect(second?.entries.map(entry => entry.content)).toContain('session-two')
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledTimes(2)
    expect(readOpenCodeNativeLogFileMock.mock.calls[1]?.[1]).toEqual(['session-two'])
  })

  it('keeps a native cursor on its indexed snapshot when files rotate between pages', async () => {
    const { ticket, repoDir } = createLogTestTicket()
    appendLogEvent(ticket.id, 'info', 'CODING', 'ticket session', {
      sessionId: 'session-stable', timestamp: '2026-01-01T00:00:01.000Z',
    }, 'system', 'CODING')
    const nativeEntry = (entryId: string, timestamp: string): OpenCodeNativeLogEntry => ({
      timestamp, type: 'debug', source: 'debug', audience: 'debug', kind: 'session', op: 'append',
      phase: 'opencode_native', phaseAttempt: 1, status: 'opencode_native', message: entryId, content: entryId,
      sessionId: 'session-stable', data: {}, nativeIdentity: `native.log:${entryId}`,
    })
    const nativePath = await writeNativeFixture(repoDir, 'native-cursor.log', 2)
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockResolvedValue([
      nativeEntry('native-new', '2026-01-01T00:00:03.000Z'),
      nativeEntry('native-old', '2026-01-01T00:00:02.000Z'),
    ])

    const firstResponse = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=debug&limit=1`)
    const first = await firstResponse.json() as { entries: Array<{ content: string }>; olderCursor: string | null }
    expect(first.entries.map(entry => entry.content)).toEqual(['native-new'])
    expect(first.olderCursor).toEqual(expect.any(String))

    await fsPromises.appendFile(nativePath, 'x')
    listOpenCodeNativeLogFilesMock.mockReturnValue([nativeCandidate(nativePath)])
    readOpenCodeNativeLogFileMock.mockResolvedValue([nativeEntry('rotated-new', '2026-01-01T00:00:04.000Z')])
    const olderResponse = await app.request(
      `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&view=debug&limit=1&before=${encodeURIComponent(first.olderCursor!)}`,
    )
    const older = await olderResponse.json() as { entries: Array<{ content: string }> }
    expect(older.entries.map(entry => entry.content)).toEqual(['native-old'])
    expect(readOpenCodeNativeLogFileMock).toHaveBeenCalledTimes(1)
  })

  it('shows one AI provider error in both the model transcript and ERROR history', async () => {
    const { ticket } = createLogTestTicket()
    appendLogEvent(
      ticket.id,
      'error',
      'CODING',
      'Provider recovery required. Reason: overloaded',
      { audience: 'ai', kind: 'error', modelId: 'test/model' },
      'model:test/model',
      'CODING',
    )

    const modelResponse = await app.request(
      `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=lifecycle&view=ai&modelId=${encodeURIComponent('test/model')}`,
    )
    const errorResponse = await app.request(
      `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=lifecycle&view=error`,
    )
    const expected = 'Provider recovery required. Reason: overloaded'
    expect((await modelResponse.json() as { entries: Array<{ content: string }> }).entries.map(entry => entry.content)).toEqual([expected])
    expect((await errorResponse.json() as { entries: Array<{ content: string }> }).entries.map(entry => entry.content)).toEqual([expected])
  })

  it('restores model milestones and source-attributed rows once across pages and exports', async () => {
    const { ticket } = createLogTestTicket()
    const scope = { audience: 'all', kind: 'milestone', phaseAttempt: 2, beadId: 'bead-1' }
    // Explicit, increasing timestamps: this test is about paging and de-duplication,
    // not about whichever millisecond the appends happened to land in.
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
    appendLogEvent(ticket.id, 'info', 'CODING', 'model milestone', { ...scope, modelId: 'test/model', timestamp: at(1) }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'model_output', 'CODING', 'model output', { ...scope, audience: 'ai', kind: 'text', modelId: 'test/model', timestamp: at(2) }, 'opencode', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'source milestone', { ...scope, timestamp: at(3) }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'session milestone', { ...scope, sessionId: 'session-1', timestamp: at(4) }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'opencode milestone', { ...scope, timestamp: at(5) }, 'opencode', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'unrelated system row', { ...scope, timestamp: at(6) }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'debug', 'CODING', 'model debug row', { ...scope, modelId: 'test/model', timestamp: at(7) }, 'debug', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'other model', { ...scope, modelId: 'test/other', timestamp: at(8) }, 'model:test/model', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'other attempt', { ...scope, phaseAttempt: 1, modelId: 'test/model', timestamp: at(9) }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'other bead', { ...scope, beadId: 'bead-2', modelId: 'test/model', timestamp: at(10) }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'RUNNING_FINAL_TEST', 'other phase', { ...scope, modelId: 'test/model', timestamp: at(11) }, 'system', 'RUNNING_FINAL_TEST')

    const url = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&phaseAttempt=2&beadId=bead-1&view=ai&modelId=test%2Fmodel&limit=2`
    const response = await app.request(url)
    expect(response.status).toBe(200)
    const first = await response.json() as { entries: Array<{ content: string }>; olderCursor: string; totalEntries: number; totalTextLines: number }
    expect(first.entries.map(entry => entry.content)).toEqual(['model output', 'source milestone'])
    expect(first.totalEntries).toBe(3)
    expect(first.totalTextLines).toBe(3)
    const older = await app.request(`${url}&before=${encodeURIComponent(first.olderCursor)}`)
    expect(await older.json()).toMatchObject({
      entries: [{ content: 'model milestone' }],
      hasOlder: false,
    })

    const query = { scope: 'phase', phase: 'CODING', phaseAttempt: 2, beadId: 'bead-1', view: 'ai' } as const
    const modelExport = await exportLogEntries(ticket.id, { ...query, modelId: 'test/model' }, { pageSize: 1 })
    expect(modelExport?.map(entry => entry.content)).toEqual(['model milestone', 'model output', 'source milestone'])
    const aiExport = await exportLogEntries(ticket.id, query, { pageSize: 2 })
    expect(aiExport?.map(entry => entry.content)).toEqual([
      'model milestone', 'model output', 'source milestone', 'session milestone', 'opencode milestone', 'other model',
    ])
  })

  it('lists all scoped models independently of the selected view, model, and newest page', async () => {
    const { ticket } = createLogTestTicket()
    const { ticket: otherTicket } = createLogTestTicket()
    const scope = { audience: 'all', kind: 'milestone', phaseAttempt: 2, beadId: 'bead-1' }
    appendLogEvent(ticket.id, 'info', 'CODING', 'older explicit model', { ...scope, modelId: 'test/a' }, 'model:test/ignored-source', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'older source model', { ...scope, modelId: '' }, 'model:test/b', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'empty source model', scope, 'model:', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'other attempt', { ...scope, phaseAttempt: 1, modelId: 'test/attempt' }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'other bead', { ...scope, beadId: 'bead-2', modelId: 'test/bead' }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'info', 'RUNNING_FINAL_TEST', 'other phase', { ...scope, modelId: 'test/phase' }, 'system', 'RUNNING_FINAL_TEST')
    appendLogEvent(otherTicket.id, 'info', 'CODING', 'other ticket', { ...scope, modelId: 'test/ticket' }, 'system', 'CODING')
    appendLogEvent(ticket.id, 'debug', 'CODING', 'debug model', { ...scope, modelId: 'test/debug' }, 'debug', 'CODING')
    appendLogEvent(ticket.id, 'info', 'CODING', 'newest model', { ...scope, modelId: 'test/z' }, 'system', 'CODING')

    const url = `/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=phase&phase=CODING&phaseAttempt=2&beadId=bead-1&limit=1`
    const first = await (await app.request(`${url}&view=ai`)).json() as {
      entries: Array<{ content: string }>; modelIds: string[]; olderCursor: string
    }
    expect(first.entries.map(entry => entry.content)).toEqual(['newest model'])
    expect(first.modelIds).toEqual(['test/a', 'test/b', 'test/z'])
    for (const view of ['overview', 'system', 'command', 'ai', 'error', 'debug']) {
      const response = await app.request(`${url}&view=${view}&modelId=test%2Fz`)
      expect(await response.json()).toMatchObject({ modelIds: first.modelIds })
    }
    const older = await app.request(`${url}&view=ai&before=${encodeURIComponent(first.olderCursor)}`)
    expect(await older.json()).not.toHaveProperty('modelIds')
    const withoutTotals = await queryLogPage(ticket.id, {
      scope: 'phase', phase: 'CODING', view: 'ai', limit: 1, includeTotals: false,
    })
    expect(withoutTotals).not.toHaveProperty('modelIds')

    const lifecycle = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?scope=lifecycle&view=ai&limit=1`)
    expect(await lifecycle.json()).toMatchObject({
      modelIds: ['test/a', 'test/attempt', 'test/b', 'test/bead', 'test/phase', 'test/z'],
    })
  })

  it('recovers AI-only writes and newer finalizations without losing repeated anonymous appends', async () => {
    const { ticket } = createLogTestTicket()
    const paths = getTicketPaths(ticket.id)!
    const base = { phase: 'CODING', phaseAttempt: 1, type: 'model_output', audience: 'ai', source: 'model:test/model' }
    const row = (second: number, content: string, fields = {}) => ({
      ...base, timestamp: `2026-01-01T00:00:0${second}.000Z`, content, ...fields,
    })
    const prompt = row(0, 'prompt', { fingerprint: 'prompt-1' })
    const old = row(1, 'old response', { entryId: 'response-1', op: 'finalize' })
    const repeated = row(2, 'repeated\nline')
    const survivor = row(3, 'surviving AI write', { source: 'model:test/survivor', timestamp: '2026-01-01T02:00:03.000+02:00' })
    const tiedMilestone = row(2, 'tied system milestone', { type: 'info', audience: 'all', source: 'system', modelId: 'test/model', timestamp: '2026-01-01T00:00:02.500Z' })
    const milestone = row(4, 'system milestone', { type: 'info', audience: 'all', source: 'system', modelId: 'test/model' })
    appendFileSync(paths.executionLogPath, [prompt, old, repeated, tiedMilestone, milestone].map(entry => JSON.stringify(entry)).join('\n') + '\n')
    appendFileSync(paths.aiLogPath, [prompt, old, repeated, repeated, survivor, row(3, 'new response', { entryId: 'response-1', op: 'finalize' })]
      .map(entry => JSON.stringify(entry)).join('\n') + '\n')

    const query = { scope: 'phase', phase: 'CODING', phaseAttempt: 1, view: 'ai' } as const
    const first = await queryLogPage(ticket.id, { ...query, limit: 1 })
    expect(first).toMatchObject({
      entries: [{ content: 'system milestone' }], totalEntries: 7, totalTextLines: 9,
      modelIds: ['test/model', 'test/survivor'], hasOlder: true,
    })
    const complete = await exportLogEntries(ticket.id, query, { pageSize: 1 })
    expect(complete?.map(entry => entry.content)).toEqual([
      'prompt', 'new response', 'repeated\nline', 'repeated\nline', 'tied system milestone', 'surviving AI write', 'system milestone',
    ])
    expect(complete?.find(entry => entry.content === 'surviving AI write')).not.toHaveProperty('modelId')
    const model = await queryLogPage(ticket.id, { ...query, modelId: 'test/survivor', limit: 1 })
    expect(model).toMatchObject({ entries: [{ content: 'surviving AI write' }], totalEntries: 1 })

    appendFileSync(paths.executionLogPath, JSON.stringify(row(5, 'newest normal response', { entryId: 'response-1', op: 'finalize' })) + '\n')
    appendFileSync(paths.executionLogPath, JSON.stringify(row(6, 'second attempt response', { entryId: 'response-1', op: 'finalize', phaseAttempt: 2 })) + '\n')
    const updated = await exportLogEntries(ticket.id, query, { pageSize: 1 })
    expect(updated?.map(entry => entry.content)).toEqual([
      'prompt', 'newest normal response', 'repeated\nline', 'repeated\nline', 'tied system milestone', 'surviving AI write', 'system milestone',
    ])
    expect(await queryLogPage(ticket.id, { ...query, phaseAttempt: 2, limit: 1 })).toMatchObject({
      entries: [{ content: 'second attempt response' }], totalEntries: 1,
    })
  })

  it('keeps bare model output in AI and ALL without exposing detail or debug rows', async () => {
    const { ticket } = createLogTestTicket()
    const base = { phase: 'CODING', timestamp: '2026-01-01T00:00:00.000Z' }
    const rows = [
      { ...base, type: 'model_output', content: '[DEBUG] quoted by a model' },
      { ...base, type: 'info', source: 'system', modelId: 'test/model', content: 'Milestone mentions [DEBUG]' },
      { ...base, type: 'debug', source: 'model:test/debug', content: 'Private trace' },
    ]
    appendFileSync(getTicketPaths(ticket.id)!.executionLogPath, rows.map(entry => JSON.stringify(entry)).join('\n') + '\n')
    const page = await queryLogPage(ticket.id, { scope: 'phase', phase: 'CODING', view: 'ai', limit: 20 })
    expect(page).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({ content: '[DEBUG] quoted by a model' }),
        expect.objectContaining({ content: 'Milestone mentions [DEBUG]' }),
      ]),
      totalEntries: 2, modelIds: ['test/model'],
    })

    appendFileSync(getTicketPaths(ticket.id)!.executionLogPath, JSON.stringify({
      ...base, type: 'model_output', audience: 'ai', kind: 'tool', content: 'Newer tool detail',
    }) + '\n')
    const overviewQuery = { scope: 'phase', phase: 'CODING', view: 'overview', limit: 1 } as const
    const overview = await queryLogPage(ticket.id, overviewQuery)
    expect(overview).toMatchObject({
      entries: [{ content: 'Milestone mentions [DEBUG]', audience: 'all', kind: 'milestone' }],
      totalEntries: 2, totalTextLines: 2, hasOlder: true,
    })
    expect(await queryLogPage(ticket.id, { ...overviewQuery, before: overview!.olderCursor! })).toMatchObject({
      entries: [{ content: '[DEBUG] quoted by a model', audience: 'ai', kind: 'text' }], hasOlder: false,
    })
    const exported = await exportLogEntries(ticket.id, overviewQuery, { pageSize: 1 })
    expect(exported?.map(entry => entry.content)).toEqual(['[DEBUG] quoted by a model', 'Milestone mentions [DEBUG]'])
    expect(await queryLogPage(ticket.id, { ...overviewQuery, view: 'system' })).toMatchObject({
      entries: [{ content: 'Milestone mentions [DEBUG]' }], totalEntries: 1,
    })
  })

  it('keeps an AI cursor stable when finalization switches the winning channel between pages', async () => {
    const { ticket } = createLogTestTicket()
    const paths = getTicketPaths(ticket.id)!
    const base = { phase: 'CODING', type: 'model_output', audience: 'ai', op: 'finalize', modelId: 'test/model', timestamp: '2026-01-01T00:00:01.000Z' }
    appendFileSync(paths.executionLogPath, [
      { ...base, entryId: 'a', content: 'older tied row' },
      { ...base, entryId: 'z', content: 'initial response' },
    ].map(entry => JSON.stringify(entry)).join('\n') + '\n')
    const query = { scope: 'phase', phase: 'CODING', view: 'ai', limit: 1 } as const
    const first = await queryLogPage(ticket.id, query)
    expect(first).toMatchObject({ entries: [{ content: 'initial response' }], totalEntries: 2 })
    const final = { ...base, entryId: 'z', content: 'final response', timestamp: '2026-01-01T00:00:05.000Z' }
    appendFileSync(paths.aiLogPath, JSON.stringify(final) + '\n')
    const older = await queryLogPage(ticket.id, { ...query, before: first!.olderCursor! })
    expect(older).toMatchObject({ entries: [{ content: 'older tied row' }], hasOlder: false })
    expect(await queryLogPage(ticket.id, query)).toMatchObject({
      entries: [{ content: 'final response', timestamp: base.timestamp }], totalEntries: 2,
    })

    // Export catches up between pages too: switch back to a newer normal-only
    // finalization after its first page, without revisiting that logical row.
    const realStat = fsPromises.stat
    let catchUps = 0
    const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementation((path, options) => {
      if (path === paths.executionLogPath && ++catchUps === 2) {
        appendFileSync(paths.executionLogPath, JSON.stringify({ ...final, content: 'later response', timestamp: '2026-01-01T00:00:06.000Z' }) + '\n')
      }
      return realStat(path, options)
    })
    try {
      const exported = await exportLogEntries(ticket.id, query, { pageSize: 1 })
      expect(exported?.map(entry => entry.content)).toEqual(['older tied row', 'final response'])
      expect(catchUps).toBe(2)
    } finally {
      statSpy.mockRestore()
    }
  })

  it('exhausts AI pages across undated and equal-timestamp boundaries', async () => {
    const { ticket } = createLogTestTicket()
    const paths = getTicketPaths(ticket.id)!
    const rows = [
      { entryId: 'dated-a', timestamp: '2026-01-01T00:00:01.000Z', content: 'dated a' },
      { entryId: 'undated-a', timestamp: 'not-a-date', content: 'undated a' },
      { entryId: 'undated-b', timestamp: 'still-not-a-date', content: 'undated b' },
      { entryId: 'dated-b', timestamp: '2026-01-01T00:00:01.000Z', content: 'dated b' },
    ].map(row => ({
      type: 'model_output', phase: 'CODING', phaseAttempt: 1, source: 'opencode',
      audience: 'ai', kind: 'text', op: 'append', fingerprint: row.entryId, ...row,
    }))
    appendFileSync(paths.aiLogPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n')

    const query = { scope: 'phase', phase: 'CODING', view: 'ai', limit: 1 } as const
    const ids: string[] = []
    let before: string | undefined
    for (;;) {
      const page = await queryLogPage(ticket.id, { ...query, ...(before ? { before } : {}) })
      expect(page).not.toBeNull()
      ids.push(...page!.entries.map(entry => String(entry.entryId)))
      if (!page!.hasOlder || !page!.olderCursor) break
      before = page!.olderCursor
    }

    expect(ids).toHaveLength(rows.length)
    expect(new Set(ids).size).toBe(rows.length)
    // The request walk is newest-to-oldest; the canonical export/client fold is
    // the reverse: dated rows first, undated rows last, with mirror identity ties.
    expect(ids).toEqual(['undated-b', 'undated-a', 'dated-b', 'dated-a'])
  })

  it('rejects cursor fields with array values before binding them to SQLite', async () => {
    const { ticket } = createLogTestTicket()
    const valid = { scopeKey: 'scope', ordinal: 1, timestamp: '', mirrorKey: 'entry:a', mirrorOccurrence: 0 }
    for (const cursor of [
      { ordinal: 1, timestamp: '', channel: ['ai'] },
      ...Object.keys(valid).map(key => ({ ...valid, [key]: ['invalid'] })),
    ]) {
      const before = Buffer.from(JSON.stringify(cursor)).toString('base64url')
      const response = await app.request(`/api/tickets/${encodeURIComponent(ticket.id)}/logs?view=ai&before=${before}`)
      expect(response.status).toBe(400)
    }
  })
})
