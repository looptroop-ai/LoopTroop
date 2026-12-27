import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Hono } from 'hono'
import { initializeDatabase } from '../../db/init'
import { sqlite } from '../../db/index'
import { clearProjectDatabaseCache } from '../../db/project'
import { createFixtureRepoManager } from '../../test/fixtureRepo'
import * as containedPath from '../../lib/containedPath'

vi.mock('../../workflow/runner', async () => (await import('../../test/routeMocks')).workflowRunnerMock())

vi.mock('../../opencode/sessionManager', async () => (await import('../../test/routeMocks')).sessionManagerMock())

vi.mock('../../opencode/contextBuilder', async () => (await import('../../test/routeMocks')).contextBuilderMock())

vi.mock('../../machines/persistence', async () => (await import('../../test/routeMocks')).machinesPersistenceMock())

import { ticketRouter } from '../tickets'
import { createInitializedTestTicket } from '../../test/integration'

const repoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-ticket-route-size-',
  files: {
    'README.md': '# LoopTroop Ticket Route Size Test\n',
  },
})

describe('ticketRouter GET /tickets/:id/size', () => {
  beforeEach(() => {
    clearProjectDatabaseCache()
    initializeDatabase()
    sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
  })

  afterAll(() => {
    clearProjectDatabaseCache()
    repoManager.cleanup()
  })

  it('returns 400 when a ticket artifact root escapes its worktree', async () => {
    const { repoDir, ticket, paths: ticketPaths } = await createInitializedTestTicket(repoManager, {
      projectName: 'Size containment', shortname: 'SIZE', title: 'Unsafe workspace', description: '',
    })
    const ticketDir = join(ticketPaths.worktreePath, '.ticket')
    const outsideTicket = join(repoDir, 'outside-ticket')
    renameSync(ticketDir, outsideTicket)
    symlinkSync(outsideTicket, ticketDir, 'junction')
    const app = new Hono()
    app.route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/size`)

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: expect.any(String) })
  })

  it('skips a nested directory whose real path leaves the project', async () => {
    const { ticket, paths: ticketPaths } = await createInitializedTestTicket(repoManager, {
      projectName: 'Size containment', shortname: 'SIZE', title: 'Swapped directory', description: '',
    })
    mkdirSync(join(ticketPaths.worktreePath, 'swapped'), { recursive: true })
    writeFileSync(join(ticketPaths.worktreePath, 'swapped', 'outside.bin'), 'x'.repeat(4096))
    writeFileSync(join(ticketPaths.worktreePath, 'kept.txt'), 'kept')
    // Stands in for a directory replaced by a link between the lstat and the read,
    // which a test cannot time: its real path is reported outside the project.
    const realEscapesRoot = containedPath.escapesRoot
    const escapes = vi.spyOn(containedPath, 'escapesRoot').mockImplementation((root, candidate) => (
      candidate.endsWith('swapped') || realEscapesRoot(root, candidate)
    ))
    const app = new Hono()
    app.route('/api', ticketRouter)

    try {
      const response = await app.request(`/api/tickets/${ticket.id}/size`)
      expect(response.status).toBe(200)
      const payload = await response.json() as { breakdown: { source: { children: Array<{ name: string }> } } }
      const names = payload.breakdown.source.children.map((child) => child.name)
      expect(names).toContain('kept.txt')
      expect(names).not.toContain('swapped')
      expect(escapes).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/swapped$/))
    } finally {
      escapes.mockRestore()
    }
  })

  it('calculates the size of a ticket worktree path recursively', async () => {
    const { ticket, paths: ticketPaths } = await createInitializedTestTicket(repoManager, {
      projectName: 'LoopTroop Size', shortname: 'SIZE', title: 'Size route test', description: 'Checks size reporting.',
    })

    const app = new Hono()
    app.route('/api', ticketRouter)

    // Create some files under the worktree to calculate size
    const file1 = join(ticketPaths.worktreePath, 'test1.txt')
    const nestedDir = join(ticketPaths.worktreePath, 'nested')
    const file2 = join(nestedDir, 'test2.txt')

    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(file1, 'hello') // 5 bytes
    writeFileSync(file2, 'world!') // 6 bytes

    // Create a mock log file inside .ticket/runtime to check logs breakdown
    const ticketDir = join(ticketPaths.worktreePath, '.ticket')
    const runtimeDir = join(ticketDir, 'runtime')
    mkdirSync(runtimeDir, { recursive: true })

    const logFile = join(runtimeDir, 'execution-log.jsonl')
    writeFileSync(logFile, 'logline') // 7 bytes

    const artifactFile = join(runtimeDir, 'some-artifact.json')
    writeFileSync(artifactFile, 'art') // 3 bytes

    const response = await app.request(`/api/tickets/${ticket.id}/size`)
    expect(response.status).toBe(200)

    interface SizeNode {
      name: string
      size: number
      isDirectory: boolean
      children?: SizeNode[]
    }
    const payload = await response.json() as {
      size: number
      exists: boolean
      breakdown: {
        logs: { total: number; children: SizeNode[] }
        artifacts: { total: number; children: SizeNode[] }
        source: { total: number; children: SizeNode[] }
      }
    }
    expect(payload.exists).toBe(true)
    // The total size is at least 21 bytes (5 + 6 + 7 + 3)
    expect(payload.size).toBeGreaterThanOrEqual(21)
    expect(payload.breakdown.logs.total).toBe(7)
    expect(payload.breakdown.artifacts.total).toBeGreaterThanOrEqual(3)
    expect(payload.breakdown.source.total).toBeGreaterThanOrEqual(11)

    // Verify children lists
    expect(payload.breakdown.logs.children.length).toBeGreaterThanOrEqual(1)
    expect(payload.breakdown.logs.children[0]!.name).toBe('execution-log.jsonl')
    expect(payload.breakdown.logs.children[0]!.size).toBe(7)

    expect(payload.breakdown.artifacts.children.length).toBeGreaterThanOrEqual(1)
    const runtimeNode = payload.breakdown.artifacts.children.find(c => c.name === 'runtime')
    expect(runtimeNode).toBeDefined()
    expect(runtimeNode!.children).toBeDefined()
    expect(runtimeNode!.children!.some(c => c.name === 'some-artifact.json')).toBe(true)

    expect(payload.breakdown.source.children.length).toBeGreaterThanOrEqual(2)
    expect(payload.breakdown.source.children.some(c => c.name === 'test1.txt')).toBe(true)
  })

  it('sums wide and deep trees exactly when the scan has to queue work', async () => {
    const { ticket, paths: ticketPaths } = await createInitializedTestTicket(repoManager, {
      projectName: 'LoopTroop Wide Size', shortname: 'WIDE', title: 'Wide size route test',
    })

    // More entries than the scan runs at once, so queued reads must still be counted.
    const wideDir = join(ticketPaths.worktreePath, 'wide')
    mkdirSync(wideDir)
    for (let index = 1; index <= 70; index++) writeFileSync(join(wideDir, `file-${index}.txt`), 'x'.repeat(index))
    const deepDir = join(ticketPaths.worktreePath, 'deep', 'a', 'b', 'c')
    mkdirSync(deepDir, { recursive: true })
    writeFileSync(join(deepDir, 'leaf.txt'), 'leaf!') // 5 bytes

    const app = new Hono()
    app.route('/api', ticketRouter)
    const response = await app.request(`/api/tickets/${ticket.id}/size`)
    expect(response.status).toBe(200)

    interface SizeNode { name: string; size: number; isDirectory: boolean; children?: SizeNode[] }
    const payload = await response.json() as { breakdown: { source: { children: SizeNode[] } } }
    const wide = payload.breakdown.source.children.find(child => child.name === 'wide')!
    expect(wide.size).toBe((70 * 71) / 2)
    expect(wide.children).toHaveLength(70)
    expect(wide.children![0]).toMatchObject({ name: 'file-70.txt', size: 70, isDirectory: false })
    const deep = payload.breakdown.source.children.find(child => child.name === 'deep')!
    expect(deep).toMatchObject({ size: 5, isDirectory: true })
    expect(deep.children![0]!.children![0]!.children![0]).toMatchObject({ name: 'c', size: 5 })
  })
})
