import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Hono } from 'hono'
import { initializeDatabase } from '../../db/init'
import { sqlite } from '../../db/index'
import { clearProjectDatabaseCache, closeProjectDatabase } from '../../db/project'
import { attachProject, listProjects } from '../../storage/projects'
import { getProjectDbPath } from '../../storage/paths'
import * as openPath from '../../lib/openPath'
import { createTicket, getTicketPaths } from '../../storage/tickets'
import { createFixtureRepoManager } from '../../test/fixtureRepo'
import { recoverTicketRuntimeArtifacts } from '../../startup'
import * as fileReader from '../../io/readFile'
import { cleanupTicketResources } from '../../phases/cleanup/cleaner'
const { readOpenCodeNativeLogsMock } = vi.hoisted(() => ({ readOpenCodeNativeLogsMock: vi.fn<(sessionIds: string[]) => unknown[]>(() => []) }))

// The native entries come from OpenCode's own log directory, which a fixture
// repository has no way to populate; what matters here is what the route does
// with them once it has them.
vi.mock('../../opencode/logDiagnostics', () => ({
  readOpenCodeNativeLogs: readOpenCodeNativeLogsMock,
}))

import { filesRouter } from '../files'

const repoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-files-route-',
  files: {
    'README.md': '# LoopTroop Files Route Test\n',
  },
})

function writeJsonl(filePath: string, entries: Record<string, unknown>[]) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`)
}

function createProjectTicket() {
  const repoDir = repoManager.createRepo()
  const project = attachProject({
    folderPath: repoDir,
    name: 'Files Route',
    shortname: 'FILE',
  })
  const ticket = createTicket({
    projectId: project.id,
    title: 'Read logs',
    description: 'Regression coverage for log file channel reads.',
  })
  const paths = getTicketPaths(ticket.id)
  if (!paths) throw new Error('Expected ticket paths')
  return { repoDir, project, ticket, paths }
}

beforeEach(() => {
  readOpenCodeNativeLogsMock.mockReset()
  readOpenCodeNativeLogsMock.mockReturnValue([])
  clearProjectDatabaseCache()
  initializeDatabase()
  sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
})

afterAll(() => {
  clearProjectDatabaseCache()
  repoManager.cleanup()
})

describe('filesRouter GET /files/:ticketId/logs', () => {
  const app = new Hono()
  app.route('/api', filesRouter)

  it('keeps an attached folder authorized when its project metadata is unavailable', async () => {
    const { project } = createProjectTicket()
    const repoDir = project.folderPath
    expect(closeProjectDatabase(repoDir)).toBe(true)
    const projectDbPath = getProjectDbPath(repoDir)
    renameSync(projectDbPath, `${projectDbPath}.unavailable`)
    expect(listProjects()).toEqual([])
    const opener = vi.spyOn(openPath, 'revealFolderInExplorer').mockResolvedValueOnce(undefined)
    try {
      const response = await app.request('/api/files/open-path', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: repoDir }),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ success: true })
      expect(opener).toHaveBeenCalledWith(repoDir, expect.arrayContaining([repoDir]))
    } finally {
      opener.mockRestore()
    }
  })

  it('rejects an artifact directory link leaving the ticket and an outside open-path request', async () => {
    const { ticket, paths, repoDir } = createProjectTicket()
    const outside = join(repoDir, 'private')
    mkdirSync(outside)
    const runtimeParent = join(paths.ticketDir, 'runtime')
    // A directory junction works without Windows Developer Mode or symlink privileges.
    mkdirSync(runtimeParent, { recursive: true })
    symlinkSync(outside, paths.debugLogPath, 'junction')
    const response = await app.request(`/api/files/${encodeURIComponent(ticket.id)}/logs?channel=debug`)
    expect(response.status).toBe(400)
    const open = await app.request('/api/files/open-path', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: dirname(repoDir) }),
    })
    expect(open.status).toBe(400)
  })

  it('rejects open-path requests whose body has no usable path', async () => {
    for (const body of [null, 'path', [], {}, { path: 42 }, { path: '   ' }]) {
      const response = await app.request('/api/files/open-path', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'A valid "path" parameter is required.' })
    }
  })

  it('reads normal, debug, and AI logs while preserving filters and folding upserts', async () => {
    const { ticket, paths } = createProjectTicket()

    writeJsonl(paths.executionLogPath, [
      {
        timestamp: '2026-03-13T12:00:00.000Z',
        type: 'info',
        ticketId: ticket.id,
        phase: 'CODING',
        phaseAttempt: 1,
        status: 'CODING',
        message: 'normal coding entry',
        content: 'normal coding entry',
      },
    ])
    writeJsonl(paths.debugLogPath, [
      {
        timestamp: '2026-03-13T12:00:01.000Z',
        type: 'debug',
        ticketId: ticket.id,
        phase: 'CODING',
        phaseAttempt: 1,
        status: 'CODING',
        message: 'debug attempt one',
        content: 'debug attempt one',
        source: 'debug',
      },
      {
        timestamp: '2026-03-13T12:00:02.000Z',
        type: 'debug',
        ticketId: ticket.id,
        phase: 'CODING',
        phaseAttempt: 2,
        status: 'CODING',
        message: 'debug attempt two',
        content: 'debug attempt two',
        source: 'debug',
      },
    ])
    writeJsonl(paths.aiLogPath, [
      {
        timestamp: '2026-03-13T12:00:03.000Z',
        type: 'model_output',
        ticketId: ticket.id,
        phase: 'CODING',
        phaseAttempt: 1,
        status: 'CODING',
        message: 'thinking partial',
        content: 'thinking partial',
        source: 'opencode',
        audience: 'ai',
        kind: 'reasoning',
        op: 'upsert',
        streaming: true,
        entryId: 'session:thinking',
      },
      {
        timestamp: '2026-03-13T12:00:04.000Z',
        type: 'model_output',
        ticketId: ticket.id,
        phase: 'CODING',
        phaseAttempt: 1,
        status: 'CODING',
        message: 'thinking latest',
        content: 'thinking latest',
        source: 'opencode',
        audience: 'ai',
        kind: 'reasoning',
        op: 'upsert',
        streaming: true,
        entryId: 'session:thinking',
      },
      {
        timestamp: '2026-03-13T12:00:05.000Z',
        type: 'model_output',
        ticketId: ticket.id,
        phase: 'CODING',
        phaseAttempt: 2,
        status: 'CODING',
        message: 'other attempt',
        content: 'other attempt',
        source: 'opencode',
        audience: 'ai',
        kind: 'reasoning',
        op: 'upsert',
        streaming: true,
        entryId: 'session:other',
      },
    ])

    const encodedTicketId = encodeURIComponent(ticket.id)
    const normalResponse = await app.request(`/api/files/${encodedTicketId}/logs?status=CODING&phase=CODING&phaseAttempt=1`)
    expect(normalResponse.status).toBe(200)
    const normalPayload = await normalResponse.json() as Array<Record<string, unknown>>
    expect(normalPayload.map((entry) => entry.content)).toEqual(['normal coding entry'])

    const debugResponse = await app.request(`/api/files/${encodedTicketId}/logs?channel=debug&status=CODING&phase=CODING&phaseAttempt=2`)
    expect(debugResponse.status).toBe(200)
    const debugPayload = await debugResponse.json() as Array<Record<string, unknown>>
    expect(debugPayload.map((entry) => entry.content)).toEqual(['debug attempt two'])
    expect(debugPayload.every((entry) => entry.source === 'debug')).toBe(true)

    const aiResponse = await app.request(`/api/files/${encodedTicketId}/logs?channel=ai&status=CODING&phase=CODING&phaseAttempt=1`)
    expect(aiResponse.status).toBe(200)
    const aiPayload = await aiResponse.json() as Array<Record<string, unknown>>
    expect(aiPayload.map((entry) => entry.content)).toEqual(['thinking latest'])
    expect(aiPayload.every((entry) => entry.audience === 'ai')).toBe(true)
  })

  it('keeps an explicit null phase attempt unknown instead of treating it as attempt one', async () => {
    const { ticket, paths } = createProjectTicket()
    writeJsonl(paths.executionLogPath, [
      {
        timestamp: '2026-03-13T12:00:00.000Z',
        type: 'info',
        phase: 'CODING',
        status: 'CODING',
        phaseAttempt: null,
        message: 'unscoped row',
        content: 'unscoped row',
      },
      {
        timestamp: '2026-03-13T12:00:01.000Z',
        type: 'info',
        phase: 'CODING',
        status: 'CODING',
        phaseAttempt: 1,
        message: 'attempt one row',
        content: 'attempt one row',
      },
    ])

    const response = await app.request(`/api/files/${encodeURIComponent(ticket.id)}/logs?phase=CODING&phaseAttempt=1`)
    expect(response.status).toBe(200)
    expect((await response.json() as Array<Record<string, unknown>>).map((entry) => entry.content))
      .toEqual(['attempt one row'])

    const all = await app.request(`/api/files/${encodeURIComponent(ticket.id)}/logs?phase=CODING`)
    const payload = await all.json() as Array<Record<string, unknown>>
    expect(payload.find((entry) => entry.content === 'unscoped row')?.phaseAttempt).toBeNull()
  })

  it('filters native OpenCode entries on channel=all like every other source', async () => {
    const { ticket, paths } = createProjectTicket()
    writeJsonl(paths.aiLogPath, [
      {
        timestamp: '2026-03-13T12:00:00.000Z',
        type: 'model_output',
        sessionId: 'ses-1',
        phase: 'CODING',
        phaseAttempt: 1,
        status: 'CODING',
        message: 'ai entry',
        content: 'ai entry',
      },
    ])
    readOpenCodeNativeLogsMock.mockReturnValue([
      {
        timestamp: '2026-03-13T12:00:01.000Z',
        type: 'debug',
        source: 'debug',
        audience: 'debug',
        kind: 'session',
        op: 'append',
        phase: 'CODING',
        phaseAttempt: 1,
        status: 'CODING',
        message: 'native coding row',
        content: 'native coding row',
        sessionId: 'ses-1',
        data: { ocNativeLog: true },
      },
      {
        timestamp: '2026-03-13T12:00:02.000Z',
        type: 'debug',
        source: 'debug',
        audience: 'debug',
        kind: 'session',
        op: 'append',
        phase: 'opencode_native',
        phaseAttempt: 9,
        status: 'opencode_native',
        message: 'native row from another phase',
        content: 'native row from another phase',
        sessionId: 'ses-1',
        data: { ocNativeLog: true },
      },
    ] as never)

    const response = await app.request(
      `/api/files/${encodeURIComponent(ticket.id)}/logs?channel=all&phase=CODING&phaseAttempt=1`,
    )

    expect(response.status).toBe(200)
    const payload = await response.json() as Array<Record<string, unknown>>
    // Appended raw, the out-of-phase native row came back on every scoped
    // request for the ticket's sessions.
    expect(payload.map((entry) => entry.content)).toEqual(['ai entry', 'native coding row'])
  })

  it('returns redacted native evidence on channel=all without changing ordinary log text or source files', async () => {
    const { ticket, paths, repoDir } = createProjectTicket()
    writeJsonl(paths.aiLogPath, [{
      timestamp: '2026-09-25T07:46:42.000Z',
      sessionId: 'ses-native', phase: 'CODING', status: 'CODING',
      message: 'ordinary text https://example.com/search?q=keep',
      content: 'ordinary text https://example.com/search?q=keep',
    }])
    const logDir = join(repoDir, 'native-logs')
    mkdirSync(logDir)
    const nativePath = join(logDir, 'native.log')
    const line = 'timestamp=2026-09-25T07:46:43.645Z level=ERROR service=llm session.id=ses-native message="request failed" error={"apiKey":"opaque-native-secret","url":"https://api.example.com/request?api_key=opaque-url-secret","statusCode":401,"message":"login expired"}\n'
    writeFileSync(nativePath, line)
    const actual = await vi.importActual<typeof import('../../opencode/logDiagnostics')>('../../opencode/logDiagnostics')
    readOpenCodeNativeLogsMock.mockImplementation(sessionIds => actual.readOpenCodeNativeLogs(sessionIds, { logDirs: [logDir] }))

    const response = await app.request(`/api/files/${encodeURIComponent(ticket.id)}/logs?channel=all`)
    expect(response.status).toBe(200)
    const payload = await response.json() as Array<{ timestamp: string; content: string; data?: { rawLine?: string } }>
    const native = payload.find(entry => entry.data?.rawLine)
    expect(native?.timestamp).toBe('2026-09-25T07:46:43.645Z')
    expect(native?.data?.rawLine).toContain('"apiKey":"[redacted]"')
    expect(native?.data?.rawLine).toContain('"statusCode":401')
    expect(native?.content).toBe('[DEBUG] [ERROR] [opencode:llm] request failed')
    expect(JSON.stringify(payload)).not.toContain('opaque-native-secret')
    expect(JSON.stringify(payload)).not.toContain('opaque-url-secret')
    expect(payload.map(entry => entry.content)).toContain('ordinary text https://example.com/search?q=keep')
    expect(readFileSync(nativePath, 'utf8')).toBe(line)
  })

  it('puts a native entry with an unreadable timestamp last rather than first', async () => {
    const { ticket, paths } = createProjectTicket()
    writeJsonl(paths.executionLogPath, [
      {
        timestamp: '2026-03-13T12:00:05.000Z',
        type: 'info',
        phase: 'CODING',
        phaseAttempt: 1,
        status: 'CODING',
        message: 'dated entry',
        content: 'dated entry',
      },
    ])
    readOpenCodeNativeLogsMock.mockReturnValue([
      {
        timestamp: null,
        type: 'debug',
        source: 'debug',
        audience: 'debug',
        kind: 'session',
        op: 'append',
        phase: 'CODING',
        phaseAttempt: 1,
        status: 'CODING',
        message: 'undated native row',
        content: 'undated native row',
        sessionId: 'ses-1',
        data: { ocNativeLog: true },
      },
    ] as never)

    const response = await app.request(`/api/files/${encodeURIComponent(ticket.id)}/logs?channel=all`)

    const payload = await response.json() as Array<Record<string, unknown>>
    // Treated as epoch zero it sorted above everything, which is how a line
    // with no usable time ended up presented as the oldest event in the view.
    expect(payload.map((entry) => entry.content)).toEqual(['dated entry', 'undated native row'])
  })

  it('returns all matching log entries even when legacy limit parameters are present', async () => {
    const { ticket, paths } = createProjectTicket()
    writeJsonl(paths.debugLogPath, [
      { timestamp: '2026-03-13T12:00:00.000Z', message: 'first' },
      { timestamp: '2026-03-13T12:00:01.000Z', message: 'second' },
      { timestamp: '2026-03-13T12:00:02.000Z', message: 'third' },
    ])

    const response = await app.request(`/api/files/${encodeURIComponent(ticket.id)}/logs?channel=debug&limit=2`)

    expect(response.status).toBe(200)
    const payload = await response.json() as Array<Record<string, unknown>>
    expect(payload.map((entry) => entry.message)).toEqual(['first', 'second', 'third'])
  })
})

describe('recoverTicketRuntimeArtifacts', () => {
  it('repairs later logs when an earlier log cannot be opened for repair', () => {
    const { paths } = createProjectTicket()
    mkdirSync(dirname(paths.executionLogPath), { recursive: true })
    writeFileSync(paths.executionLogPath, '{"keep":true}\n')
    writeFileSync(paths.debugLogPath, '{"debug":true}\n{broken')
    writeFileSync(paths.aiLogPath, '{"ai":true}\n{broken')
    const open = fileReader.openFileNoFollowSync
    const opener = vi.spyOn(fileReader, 'openFileNoFollowSync').mockImplementation((path, flags) => {
      if (path === paths.executionLogPath) throw Object.assign(new Error('read-only log'), { code: 'EACCES' })
      return open(path, flags)
    })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(recoverTicketRuntimeArtifacts().repairedExecutionLogs).toBe(2)
      expect(readFileSync(paths.executionLogPath, 'utf8')).toBe('{"keep":true}\n')
      expect(readFileSync(paths.debugLogPath, 'utf8')).toBe('{"debug":true}\n')
      expect(readFileSync(paths.aiLogPath, 'utf8')).toBe('{"ai":true}\n')
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('Skipped log recovery'))
    } finally {
      opener.mockRestore()
      warning.mockRestore()
    }
  })

  it('repairs trailing corruption in normal, debug, and AI execution logs', () => {
    const { paths } = createProjectTicket()
    const normalEntry = JSON.stringify({ timestamp: '2026-03-13T12:00:00.000Z', message: 'normal' })
    const debugEntry = JSON.stringify({ timestamp: '2026-03-13T12:00:01.000Z', message: 'debug' })
    const aiEntry = JSON.stringify({ timestamp: '2026-03-13T12:00:02.000Z', message: 'ai', audience: 'ai' })

    mkdirSync(dirname(paths.executionLogPath), { recursive: true })
    writeFileSync(paths.executionLogPath, `${normalEntry}\n{"broken":`)
    writeFileSync(paths.debugLogPath, `${debugEntry}\n{"broken":`)
    writeFileSync(paths.aiLogPath, `${aiEntry}\n{"broken":`)

    const recovery = recoverTicketRuntimeArtifacts()

    expect(recovery.repairedExecutionLogs).toBe(3)
    expect(readFileSync(paths.executionLogPath, 'utf8')).toBe(`${normalEntry}\n`)
    expect(readFileSync(paths.debugLogPath, 'utf8')).toBe(`${debugEntry}\n`)
    expect(readFileSync(paths.aiLogPath, 'utf8')).toBe(`${aiEntry}\n`)
    expect(existsSync(paths.executionLogPath)).toBe(true)
    expect(existsSync(paths.debugLogPath)).toBe(true)
    expect(existsSync(paths.aiLogPath)).toBe(true)
  })
})

describe('cleanupTicketResources', () => {
  it('unlinks a contained setup directory alias without deleting approvals', () => {
    const { ticket, paths } = createProjectTicket()
    const approvals = join(paths.ticketDir, 'approvals')
    mkdirSync(approvals, { recursive: true })
    writeFileSync(join(approvals, 'keep.json'), '{"approved":true}')
    mkdirSync(dirname(paths.executionSetupDir), { recursive: true })
    symlinkSync(approvals, paths.executionSetupDir, 'junction')

    const report = cleanupTicketResources(ticket.id)

    expect(report.status).toBe('clean')
    expect(report.removedDirs).toContain(paths.executionSetupDir)
    expect(existsSync(paths.executionSetupDir)).toBe(false)
    expect(readFileSync(join(approvals, 'keep.json'), 'utf8')).toBe('{"approved":true}')
  })

  it('unlinks a contained setup profile alias without deleting audit evidence', () => {
    const { ticket, paths } = createProjectTicket()
    writeJsonl(paths.executionLogPath, [{ message: 'preserved audit entry' }])
    const auditDirectory = join(paths.ticketDir, 'audit-evidence')
    const sentinel = join(auditDirectory, 'keep.json')
    mkdirSync(auditDirectory)
    writeFileSync(sentinel, '{"preserved":true}')
    // Windows junctions do not require Developer Mode or file-symlink privileges.
    if (process.platform === 'win32') symlinkSync(auditDirectory, paths.executionSetupProfilePath, 'junction')
    else symlinkSync(paths.executionLogPath, paths.executionSetupProfilePath)

    const report = cleanupTicketResources(ticket.id)

    expect(report.status).toBe('clean')
    expect(report.removedFiles).toContain(paths.executionSetupProfilePath)
    expect(existsSync(paths.executionSetupProfilePath)).toBe(false)
    expect(readFileSync(paths.executionLogPath, 'utf8')).toBe('{"message":"preserved audit entry"}\n')
    expect(readFileSync(sentinel, 'utf8')).toBe('{"preserved":true}')
  })

  it('preserves normal, debug, and AI execution logs as audit artifacts', () => {
    const { ticket, paths } = createProjectTicket()
    writeJsonl(paths.executionLogPath, [{ timestamp: '2026-03-13T12:00:00.000Z', message: 'normal' }])
    writeJsonl(paths.debugLogPath, [{ timestamp: '2026-03-13T12:00:01.000Z', message: 'debug' }])
    writeJsonl(paths.aiLogPath, [{ timestamp: '2026-03-13T12:00:02.000Z', message: 'ai', audience: 'ai' }])

    const report = cleanupTicketResources(ticket.id)

    expect(report.status).toBe('clean')
    expect(report.errors).toEqual([])
    expect(report.preservedPaths).toContain(paths.executionLogPath)
    expect(report.preservedPaths).toContain(paths.debugLogPath)
    expect(report.preservedPaths).toContain(paths.aiLogPath)
    expect(existsSync(paths.executionLogPath)).toBe(true)
    expect(existsSync(paths.debugLogPath)).toBe(true)
    expect(existsSync(paths.aiLogPath)).toBe(true)
  })

  it('marks cleanup reports as warning when cleanup cannot find ticket resources', () => {
    const report = cleanupTicketResources('missing-ticket')

    expect(report.status).toBe('warning')
    expect(report.errors).toEqual(['Ticket directory not found'])
  })
})
