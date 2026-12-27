import { cpSync, existsSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { createFixtureRepoManager } from './fixtureRepo'
import { initializeDatabase } from '../db/init'
import { sqlite } from '../db/index'
import { projects, tickets } from '../db/schema'
import { clearProjectDatabaseCache, closeProjectDatabase, getProjectDatabase } from '../db/project'
import { attachProject } from '../storage/projects'
import { createTicket, getTicketPaths, patchTicket } from '../storage/tickets'
import { writeProjectTicketFile } from '../ticket/containedPath'
import { ensureWorktreeOwnerMarker, getWorktreeOwnerMarkerPath } from '../storage/worktreeOwnership'
import { initializeTicket } from '../ticket/initialize'
import { TEST, makeTicketContextFromTicket } from './factories'

export function createTestRepoManager(prefix = 'test-') {
  return createFixtureRepoManager({
    templatePrefix: `looptroop-${prefix}`,
    files: { 'README.md': '# Test Repository\n' },
  })
}

export function resetTestDb() {
  // A script run outside vitest resolves the user's own database.
  if (!process.env.VITEST && !process.env.LOOPTROOP_CONFIG_DIR && !process.env.LOOPTROOP_APP_DB_PATH) {
    throw new Error('Set LOOPTROOP_CONFIG_DIR to a temporary directory before resetting the test database')
  }
  clearProjectDatabaseCache()
  initializeDatabase()
  sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
}

export function createUninitializedTestTicket(
  repoManager: ReturnType<typeof createTestRepoManager>,
  overrides: {
    projectName?: string
    shortname?: string
    title?: string
    description?: string
  } = {},
) {
  const repoDir = repoManager.createRepo()
  const project = attachProject({
    folderPath: repoDir,
    name: overrides.projectName ?? TEST.projectName,
    shortname: overrides.shortname ?? TEST.shortname,
  })
  const ticket = createTicket({
    projectId: project.id,
    title: overrides.title ?? 'Test ticket',
    description: overrides.description ?? 'Test description.',
  })

  const paths = getTicketPaths(ticket.id)
  if (!paths) throw new Error('Expected ticket paths after creation')

  return {
    ticket,
    context: makeTicketContextFromTicket(ticket),
    paths,
    repoDir,
    project,
  }
}

interface TicketSnapshot {
  dir: string
  /** The directory the repository was initialized in, which git recorded in its worktree links. */
  builtAs: string
  externalId: string
}

const ticketSnapshots = new WeakMap<ReturnType<typeof createTestRepoManager>, Map<string, TicketSnapshot>>()

/** A tracked directory, so the manager's cleanup removes it, holding a copy of `source`. */
function copyRepo(repoManager: ReturnType<typeof createTestRepoManager>, source: string): string {
  const repoDir = repoManager.createRepo()
  rmSync(repoDir, { recursive: true, force: true })
  cpSync(source, repoDir, { recursive: true })
  return repoDir
}

/**
 * Initializing a ticket takes about thirty git processes, so it runs once per
 * repo manager and set of overrides. Later calls copy that repository and relink
 * its one worktree, which costs attach's three.
 */
function restoreTicket(
  repoManager: ReturnType<typeof createTestRepoManager>,
  snapshot: TicketSnapshot,
  overrides: { projectName?: string, shortname?: string, title?: string, description?: string },
) {
  const repoDir = copyRepo(repoManager, snapshot.dir)
  const worktree = join(repoDir, '.looptroop', 'worktrees', snapshot.externalId)
  for (const path of [join(repoDir, '.git', 'worktrees', snapshot.externalId, 'gitdir'), join(worktree, '.git')]) {
    const recorded = readFileSync(path, 'utf8')
    // With `worktree.useRelativePaths` set, the copy's links already point inside it.
    if (!isAbsolute(recorded.replace(/^gitdir:\s*/, '').trim())) continue
    const relinked = recorded.replace(snapshot.builtAs, basename(repoDir))
    if (relinked === recorded) throw new Error(`${path} could not be relinked`)
    // In place: Windows refuses to truncate-and-recreate the hidden `.git` file.
    writeFileSync(path, relinked, { flag: 'r+' })
    truncateSync(path, Buffer.byteLength(relinked))
  }
  const { db } = getProjectDatabase(repoDir)
  db.update(projects).set({ folderPath: repoDir }).run()
  const createdAt = new Date().toISOString()
  db.update(tickets).set({ createdAt }).run()
  const project = attachProject({
    folderPath: repoDir,
    name: overrides.projectName ?? TEST.projectName,
    shortname: overrides.shortname ?? TEST.shortname,
  })
  rmSync(getWorktreeOwnerMarkerPath(worktree))
  ensureWorktreeOwnerMarker(worktree, { projectRoot: repoDir, externalId: snapshot.externalId })
  const title = overrides.title ?? 'Test ticket'
  const ref = `${project.id}:${snapshot.externalId}`
  // The snapshot carries the first caller's title; createTicket also records it in the meta file.
  const ticket = patchTicket(ref, { title, description: overrides.description ?? 'Test description.' })
  if (!ticket) throw new Error('Expected the ticket in the copied repository')
  const metaPath = 'meta/ticket.meta.json'
  const meta = JSON.parse(readFileSync(join(worktree, '.ticket', metaPath), 'utf8'))
  writeProjectTicketFile(repoDir, snapshot.externalId, metaPath, JSON.stringify({ ...meta, title, createdAt }, null, 2))
  const paths = getTicketPaths(ticket.id)
  if (!paths) throw new Error('Expected ticket paths after restore')
  return { ticket, context: makeTicketContextFromTicket(ticket), paths, repoDir, project }
}

export async function createInitializedTestTicket(
  repoManager: ReturnType<typeof createTestRepoManager>,
  overrides: {
    projectName?: string
    shortname?: string
    title?: string
    description?: string
  } = {},
) {
  const key = JSON.stringify([overrides.projectName, overrides.shortname])
  const snapshots = ticketSnapshots.get(repoManager) ?? new Map<string, TicketSnapshot>()
  ticketSnapshots.set(repoManager, snapshots)
  const snapshot = snapshots.get(key)
  if (snapshot && existsSync(snapshot.dir)) return restoreTicket(repoManager, snapshot, overrides)

  const setup = createUninitializedTestTicket(repoManager, overrides)

  await initializeTicket({
    projectFolder: setup.repoDir,
    externalId: setup.ticket.externalId,
  })

  const paths = getTicketPaths(setup.ticket.id)
  if (!paths) throw new Error('Expected ticket paths after initialization')

  // Closing the project database checkpoints its WAL into the file being copied.
  closeProjectDatabase(setup.repoDir)
  snapshots.set(key, {
    dir: copyRepo(repoManager, setup.repoDir),
    builtAs: basename(setup.repoDir),
    externalId: setup.ticket.externalId,
  })

  return {
    ...setup,
    paths,
  }
}
