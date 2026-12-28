import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { createActor } from 'xstate'
import { ticketMachine } from '../../machines/ticketMachine'
import type { BlockedErrorDiagnostics } from '../../../shared/errorDiagnostics'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { initializeDatabase } from '../../db/init'
import { sqlite } from '../../db/index'
import { clearProjectDatabaseCache } from '../../db/project'
import { broadcaster } from '../../sse/broadcaster'
import { attachProject, updateProject } from '../../storage/projects'
import { createTicket, DISPLAY_ONLY_MOCK_BRANCH_NAME, getTicketByRef, getTicketPaths, patchTicket, updateTicket } from '../../storage/tickets'
import { getTicketState, sendTicketEvent, stopActor } from '../../machines/persistence'
import * as ticketStorage from '../../storage/tickets'
import * as ticketFileStorage from '../../ticket/containedPath'
import { createFixtureRepoManager } from '../../test/fixtureRepo'
import { makeTempDir, removeTempDir } from '../../test/tempDir'
import { LOOPTROOP_OPENCODE_ROUTING_CONFIG } from '../../../shared/openRouterRouting'
import * as ticketMetadata from '../../ticket/metadata'
const { mockGetOpenCodeConnection } = vi.hoisted(() => ({ mockGetOpenCodeConnection: vi.fn() }))
vi.mock('../../opencode/connection', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../opencode/connection')>(),
  getOpenCodeConnection: mockGetOpenCodeConnection,
}))
import { beginOpenCodePromptActivity } from '../../opencode/providerCatalogReload'
import * as workflowRunner from '../../workflow/runner'

vi.mock('../../machines/persistence', async () => {
  const storage = await import('../../storage/tickets')

  return {
    createTicketActor: vi.fn(),
    ensureActorForTicket: vi.fn(() => ({ id: 'mock-actor' })),
    sendTicketEvent: vi.fn((ticketRef: string | number, event: { type: string; message?: string | null }) => {
      const resolvedTicketRef = String(ticketRef)
      if (event.type === 'START') {
        storage.patchTicket(resolvedTicketRef, { status: 'SCANNING_RELEVANT_FILES' })
      }
      if (event.type === 'INIT_FAILED') {
        storage.patchTicket(resolvedTicketRef, {
          status: 'BLOCKED_ERROR',
          errorMessage: event.message ?? null,
        })
      }
      return { value: event.type }
    }),
    getTicketState: vi.fn((ticketRef: string | number) => {
      const ticket = storage.getTicketByRef(String(ticketRef))
      if (!ticket) return null
      return {
        state: ticket.status,
        context: {},
        status: 'active',
      }
    }),
    stopActor: vi.fn(() => true),
  }
})

vi.mock('../../opencode/modelValidation', () => ({
  validateModelSelection: vi.fn(),
}))

vi.mock('../../ticket/initialize', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ticket/initialize')>()
  return {
    ...actual,
    initializeTicket: vi.fn(actual.initializeTicket),
  }
})

import { validateModelSelection } from '../../opencode/modelValidation'
import { TicketInitializationError, initializeTicket } from '../../ticket/initialize'
import { TicketMetadataFormatError } from '../../ticket/metadata'
import { ticketRouter } from '../tickets'

const repoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-ticket-route-start-',
  files: {
    'README.md': '# LoopTroop Ticket Route Start Test\n',
  },
})

interface PersistedLogEvent {
  phase?: string
  type?: string
  message?: string
  content?: string
  data?: { diagnostics?: BlockedErrorDiagnostics }
}

function setupStartTicketApp() {
  const repoDir = repoManager.createRepo()
  const project = attachProject({
    folderPath: repoDir,
    name: 'LoopTroop',
    shortname: 'LOOP',
  })
  const ticket = createTicket({
    projectId: project.id,
    title: 'Start route',
    description: 'Verify start logging.',
  })

  const app = new Hono()
  app.route('/api', ticketRouter)

  return { app, project, ticket }
}

function readPersistedLogEvents(ticketId: string): PersistedLogEvent[] {
  const paths = getTicketPaths(ticketId)
  if (!paths || !existsSync(paths.executionLogPath)) return []

  const raw = readFileSync(paths.executionLogPath, 'utf-8').trim()
  if (!raw) return []

  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as PersistedLogEvent)
}

function getDraftLogMessages(ticketId: string): string[] {
  return readPersistedLogEvents(ticketId)
    .filter((entry) => entry.phase === 'DRAFT')
    .map((entry) => String(entry.message ?? entry.content ?? ''))
    .filter((msg) => !msg.startsWith('$ ') && !msg.startsWith('[CMD]'))
}

describe('ticketRouter POST /tickets/:id/start', () => {
  beforeEach(() => {
    clearProjectDatabaseCache()
    initializeDatabase()
    sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    mockGetOpenCodeConnection.mockReset()

    vi.mocked(validateModelSelection).mockResolvedValue({
      mainImplementer: 'openai/codex-mini-latest',
      councilMembers: [
        'openai/codex-mini-latest',
        'openai/gpt-5.3-codex',
        'anthropic/claude-sonnet-4',
      ],
    })
    vi.mocked(initializeTicket).mockClear()
    vi.mocked(sendTicketEvent).mockClear()
    vi.mocked(stopActor).mockClear()
  })

  afterAll(() => {
    clearProjectDatabaseCache()
    repoManager.cleanup()
  })

  it('persists and emits ordered DRAFT logs before the ticket leaves backlog', async () => {
    const { app, ticket } = setupStartTicketApp()
    const broadcastSpy = vi.spyOn(broadcaster, 'broadcast')

    const response = await app.request(`/api/tickets/${ticket.id}/start`, {
      method: 'POST',
    })

    expect(response.status).toBe(200)
    const payload = await response.json() as { status?: string; message?: string }
    expect(payload).toMatchObject({
      status: 'SCANNING_RELEVANT_FILES',
      message: 'Start action accepted',
    })
    expect(getTicketByRef(ticket.id)?.status).toBe('SCANNING_RELEVANT_FILES')
    expect(getTicketByRef(ticket.id)?.lockedStructuredRetryCount).toBe(1)

    expect(getDraftLogMessages(ticket.id)).toEqual([
      'Start requested.',
      'Validating model availability.',
      '✓ Model Availability: Main implementer openai/codex-mini-latest; council size 3.',
      'Initializing workspace and ticket directories.',
      `✓ Workspace Init: Ready on branch ${ticket.externalId} (new worktree and ticket directories created).`,
      'Locking start configuration.',
      '✓ Start Config: Configuration locked.',
      '✓ Workflow Dispatch: Start dispatched.',
    ])

    const emittedDraftLogs = broadcastSpy.mock.calls
      .filter(([, event, data]) => event === 'log' && data.phase === 'DRAFT')
      .map(([, , data]) => String(data.content ?? ''))
      .filter((msg: string) => !msg.startsWith('$ ') && !msg.startsWith('[CMD]'))

    expect(emittedDraftLogs).toEqual([
      'Start requested.',
      'Validating model availability.',
      '✓ Model Availability: Main implementer openai/codex-mini-latest; council size 3.',
      'Initializing workspace and ticket directories.',
      `✓ Workspace Init: Ready on branch ${ticket.externalId} (new worktree and ticket directories created).`,
      'Locking start configuration.',
      '✓ Start Config: Configuration locked.',
      '✓ Workflow Dispatch: Start dispatched.',
    ])

    broadcaster.clearTicket(ticket.id)
  })

  it('locks a setting that changed while the ticket was starting', async () => {
    const { app, ticket } = setupStartTicketApp()
    vi.mocked(validateModelSelection).mockImplementationOnce(async () => {
      patchTicket(ticket.id, { manualQaOverride: false })
      return { mainImplementer: 'openai/codex-mini-latest', councilMembers: ['openai/codex-mini-latest'] }
    })

    expect((await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })).status).toBe(200)
    expect(getTicketByRef(ticket.id)).toMatchObject({ lockedManualQaEnabled: false, lockedManualQaSource: 'ticket' })
    broadcaster.clearTicket(ticket.id)
  })

  it('refuses to go on starting a ticket that was canceled meanwhile', async () => {
    const { app, ticket } = setupStartTicketApp()
    vi.mocked(validateModelSelection).mockImplementationOnce(async () => {
      patchTicket(ticket.id, { status: 'CANCELED' })
      return { mainImplementer: 'openai/codex-mini-latest', councilMembers: ['openai/codex-mini-latest'] }
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Ticket can only be started from DRAFT status' })
    expect(getTicketByRef(ticket.id)).toMatchObject({ status: 'CANCELED', lockedMainImplementer: null, startedAt: null })
    expect(sendTicketEvent).not.toHaveBeenCalled()
    broadcaster.clearTicket(ticket.id)
  })

  it('rejects malformed ticket metadata before initializing the workspace', async () => {
    const { app, ticket } = setupStartTicketApp()
    const metadataPath = join(getTicketPaths(ticket.id)!.ticketDir, 'meta', 'ticket.meta.json')
    writeFileSync(metadataPath, '{bad')

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Ticket metadata must contain a JSON object before the ticket can start.',
    })
    expect(initializeTicket).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)).toMatchObject({ status: 'DRAFT' })
    expect(readFileSync(metadataPath, 'utf8')).toBe('{bad')
    broadcaster.clearTicket(ticket.id)
  })

  it('reports ticket metadata read failures before initializing the workspace', async () => {
    const { app, project, ticket } = setupStartTicketApp()
    ticketMetadata.writeTicketMeta(project.folderPath, ticket.externalId, { baseBranch: 'main' })
    vi.spyOn(ticketMetadata, 'readTicketMetaForMutation').mockImplementationOnce(() => {
      throw new Error('permission denied')
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Unable to read ticket metadata.' })
    expect(initializeTicket).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)).toMatchObject({ status: 'DRAFT' })
    broadcaster.clearTicket(ticket.id)
  })

  it('keeps a ticket in DRAFT if metadata becomes malformed during initialization', async () => {
    const { app, ticket } = setupStartTicketApp()
    const metadataPath = join(getTicketPaths(ticket.id)!.ticketDir, 'meta', 'ticket.meta.json')
    vi.mocked(initializeTicket).mockImplementationOnce(async () => {
      writeFileSync(metadataPath, '{bad')
      throw new TicketMetadataFormatError()
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Ticket metadata must contain a JSON object before the ticket can start.',
    })
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)).toMatchObject({ status: 'DRAFT' })
    expect(readFileSync(metadataPath, 'utf8')).toBe('{bad')
    broadcaster.clearTicket(ticket.id)
  })

  it('keeps a ticket in DRAFT if metadata becomes malformed after workspace initialization', async () => {
    const { app, ticket } = setupStartTicketApp()
    const paths = getTicketPaths(ticket.id)!
    const metadataPath = join(paths.ticketDir, 'meta', 'ticket.meta.json')
    vi.mocked(initializeTicket).mockImplementationOnce(async () => {
      writeFileSync(metadataPath, '{bad')
      return {
        worktreePath: paths.worktreePath,
        ticketDir: paths.ticketDir,
        branchName: ticket.externalId,
        baseBranch: 'main',
        reused: false,
      }
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Ticket metadata must contain a JSON object before the ticket can start.',
    })
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)).toMatchObject({ status: 'DRAFT' })
    expect(readFileSync(metadataPath, 'utf8')).toBe('{bad')
    broadcaster.clearTicket(ticket.id)
  })

  it('rejects display-only mock tickets before workspace initialization', async () => {
    const { app, ticket } = setupStartTicketApp()
    patchTicket(ticket.id, {
      branchName: DISPLAY_ONLY_MOCK_BRANCH_NAME,
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, {
      method: 'POST',
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Display-only mock tickets cannot be started',
    })
    expect(initializeTicket).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: DISPLAY_ONLY_MOCK_BRANCH_NAME,
    })
  })

  it('rejects concurrent starts through equivalent ticket refs while the first request validates models', async () => {
    const { app, project, ticket } = setupStartTicketApp()
    vi.mocked(validateModelSelection).mockClear()
    let validationStarted!: () => void
    let finishValidation!: (value: Awaited<ReturnType<typeof validateModelSelection>>) => void
    const started = new Promise<void>((resolve) => { validationStarted = resolve })
    const validation = new Promise<Awaited<ReturnType<typeof validateModelSelection>>>((resolve) => { finishValidation = resolve })
    vi.mocked(validateModelSelection).mockImplementationOnce(() => {
      validationStarted()
      return validation
    })

    const firstStart = app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })
    await started
    const alias = `0${project.id}:${ticket.externalId}`
    const overlappingStart = await app.request(`/api/tickets/${alias}/start`, { method: 'POST' })

    expect(overlappingStart.status).toBe(429)
    expect(await overlappingStart.json()).toEqual({ error: 'Ticket start is already in progress' })
    expect(validateModelSelection).toHaveBeenCalledTimes(1)

    finishValidation({
      mainImplementer: 'openai/codex-mini-latest',
      councilMembers: ['openai/codex-mini-latest', 'openai/gpt-5.3-codex'],
    })
    expect((await firstStart).status).toBe(200)
    broadcaster.clearTicket(ticket.id)
  })

  it('restores DRAFT when the start configuration lock reports that the ticket is missing', async () => {
    const { app, ticket } = setupStartTicketApp()
    vi.spyOn(ticketStorage, 'lockTicketStartConfiguration').mockReturnValueOnce(undefined)

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Ticket not found' })
    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: null,
      startedAt: null,
      lockedMainImplementer: null,
      lockedCouncilMembers: [],
    })
    expect(stopActor).toHaveBeenCalledWith(ticket.id)
    expect(sendTicketEvent).not.toHaveBeenCalled()
    broadcaster.clearTicket(ticket.id)
  })

  it.each(['undefined', 'throws'])('stops a draft actor when rollback %s after a failed start', async (rollbackResult) => {
    const { app, ticket } = setupStartTicketApp()
    vi.spyOn(ticketStorage, 'lockTicketStartConfiguration').mockReturnValueOnce(undefined)
    const rollbackSpy = vi.spyOn(ticketStorage, 'rollbackTicketStartConfiguration')
    if (rollbackResult === 'throws') {
      rollbackSpy.mockImplementationOnce(() => { throw new Error('Metadata rollback failed') })
    } else {
      rollbackSpy.mockReturnValueOnce(undefined)
    }

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(404)
    expect(stopActor).toHaveBeenCalledWith(ticket.id)
    expect(sendTicketEvent).not.toHaveBeenCalled()
    broadcaster.clearTicket(ticket.id)
  })

  it('keeps an actor running if the ticket advances while start rollback is failing', async () => {
    const { app, ticket } = setupStartTicketApp()
    vi.spyOn(ticketStorage, 'lockTicketStartConfiguration').mockReturnValueOnce(undefined)
    vi.spyOn(ticketStorage, 'rollbackTicketStartConfiguration').mockImplementationOnce(() => {
      patchTicket(ticket.id, { status: 'SCANNING_RELEVANT_FILES' })
      throw new Error('Ticket advanced during rollback')
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(404)
    expect(getTicketByRef(ticket.id)).toMatchObject({ status: 'SCANNING_RELEVANT_FILES' })
    expect(stopActor).not.toHaveBeenCalled()
    broadcaster.clearTicket(ticket.id)
  })

  it('keeps a draft retryable when writing the ticket metadata lock fails', async () => {
    const { app, ticket } = setupStartTicketApp()
    const ticketPaths = getTicketPaths(ticket.id)!
    const metadataPath = join(ticketPaths.ticketDir, 'meta', 'ticket.meta.json')
    const init = {
      worktreePath: ticketPaths.worktreePath,
      ticketDir: ticketPaths.ticketDir,
      branchName: ticket.externalId,
      baseBranch: 'main',
      reused: true,
    }
    vi.mocked(initializeTicket).mockResolvedValueOnce(init)
    vi.spyOn(ticketFileStorage, 'writeProjectTicketFile').mockImplementationOnce(() => {
      expect(getTicketByRef(ticket.id)).toMatchObject({
        status: 'DRAFT',
        lockedMainImplementer: 'openai/codex-mini-latest',
      })
      throw new Error('Metadata volume is temporarily unavailable')
    })

    const failedStart = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect({ status: failedStart.status, body: await failedStart.json() }).toMatchObject({
      status: 500,
      body: { error: 'Failed to persist ticket start configuration' },
    })
    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: null,
      startedAt: null,
      lockedMainImplementer: null,
      lockedCouncilMembers: [],
    })
    expect(stopActor).toHaveBeenCalledWith(ticket.id)
    expect(sendTicketEvent).not.toHaveBeenCalled()

    vi.mocked(initializeTicket).mockResolvedValueOnce(init)
    const retriedStart = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(retriedStart.status).toBe(200)
    expect(getTicketByRef(ticket.id)).toMatchObject({ status: 'SCANNING_RELEVANT_FILES' })
    expect(JSON.parse(readFileSync(metadataPath, 'utf8'))).toMatchObject({
      lockedMainImplementer: 'openai/codex-mini-latest',
    })
    broadcaster.clearTicket(ticket.id)
  })

  it('rejects malformed saved council variant data before locking a start', async () => {
    sqlite.exec(`
      INSERT INTO profiles (main_implementer, council_members, council_member_variants)
      VALUES ('openai/codex-mini-latest', '["openai/codex-mini-latest"]', '[]');
    `)
    const { app, ticket } = setupStartTicketApp()
    vi.mocked(initializeTicket).mockResolvedValueOnce({
      worktreePath: '/worktree',
      ticketDir: '/ticket',
      branchName: ticket.externalId,
      baseBranch: 'main',
      reused: false,
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Invalid configuration: malformed councilMemberVariants' })
    expect(getTicketByRef(ticket.id)).toMatchObject({ status: 'DRAFT', branchName: null, lockedCouncilMemberVariants: null })
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it('rejects ticket start before routing config writes while another prompt is active', async () => {
    const directory = makeTempDir('looptroop-ticket-start-busy-')
    const configPath = `${directory}/opencode.json`
    vi.stubEnv(LOOPTROOP_OPENCODE_ROUTING_CONFIG, configPath)
    mockGetOpenCodeConnection.mockResolvedValue({ version: '2.6.7', headers: {} })
    vi.mocked(validateModelSelection).mockResolvedValue({
      mainImplementer: 'openrouter/deepseek/deepseek-v4-flash:floor',
      councilMembers: ['openrouter/deepseek/deepseek-v4-flash:floor'],
    })
    const { app, ticket } = setupStartTicketApp()
    const releasePrompt = beginOpenCodePromptActivity()

    try {
      const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({
        code: 'OPENCODE_BUSY',
        error: expect.stringContaining('active work'),
      })
      expect(getTicketByRef(ticket.id)).toMatchObject({ status: 'DRAFT', branchName: null })
      expect(initializeTicket).not.toHaveBeenCalled()
      expect(() => readFileSync(configPath, 'utf8')).toThrow()
    } finally {
      releasePrompt()
      removeTempDir(directory)
    }
  })

  it('starts with an already registered routing model while another prompt is active', async () => {
    const directory = makeTempDir('looptroop-ticket-start-routing-present-')
    const configPath = `${directory}/opencode.json`
    const originalConfig = {
      providers: {
        openrouter: {
          models: { 'deepseek/deepseek-v4-flash:floor': { keep: true } },
        },
      },
    }
    writeFileSync(configPath, JSON.stringify(originalConfig))
    vi.stubEnv(LOOPTROOP_OPENCODE_ROUTING_CONFIG, configPath)
    vi.mocked(validateModelSelection).mockResolvedValue({
      mainImplementer: 'openrouter/deepseek/deepseek-v4-flash:floor',
      councilMembers: ['openrouter/deepseek/deepseek-v4-flash:floor'],
    })
    const { app, ticket } = setupStartTicketApp()
    vi.mocked(initializeTicket).mockResolvedValueOnce({
      worktreePath: '/worktree',
      ticketDir: '/ticket',
      branchName: ticket.externalId,
      baseBranch: 'main',
      reused: true,
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const releasePrompt = beginOpenCodePromptActivity()

    try {
      const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

      expect(response.status).toBe(200)
      expect(getTicketByRef(ticket.id)?.status).toBe('SCANNING_RELEVANT_FILES')
      expect(initializeTicket).toHaveBeenCalledOnce()
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual(originalConfig)
    } finally {
      releasePrompt()
      removeTempDir(directory)
    }
  })

  it('locks Configuration as it is after model validation, not as it was before', async () => {
    sqlite.exec(`
      INSERT INTO profiles (main_implementer, council_members, unattended_enabled)
      VALUES ('openai/codex-mini-latest', '["openai/codex-mini-latest"]', 1);
    `)
    const { app, ticket } = setupStartTicketApp()
    vi.mocked(validateModelSelection).mockImplementationOnce(async () => {
      sqlite.exec('UPDATE profiles SET unattended_enabled = 0')
      return { mainImplementer: 'openai/codex-mini-latest', councilMembers: ['openai/codex-mini-latest'] }
    })

    expect((await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })).status).toBe(200)
    expect(getTicketByRef(ticket.id)).toMatchObject({ lockedUnattendedEnabled: false, lockedUnattendedSource: 'profile' })
    broadcaster.clearTicket(ticket.id)
  })

  it('locks the configured structured retry count at ticket start', async () => {
    sqlite.exec(`
      INSERT INTO profiles (
        main_implementer,
        council_members,
        structured_retry_count
      ) VALUES (
        'openai/codex-mini-latest',
        '["openai/codex-mini-latest","openai/gpt-5.3-codex"]',
        4
      );
    `)

    const { app, ticket } = setupStartTicketApp()

    const response = await app.request(`/api/tickets/${ticket.id}/start`, {
      method: 'POST',
    })

    expect(response.status).toBe(200)
    expect(getTicketByRef(ticket.id)?.lockedStructuredRetryCount).toBe(4)

    broadcaster.clearTicket(ticket.id)
  })

  it.each([
    { name: 'project defaults', projectOverride: null, ticketOverride: null, enabled: true, source: 'project' },
    { name: 'project override', projectOverride: false, ticketOverride: null, enabled: false, source: 'project' },
    { name: 'ticket override', projectOverride: false, ticketOverride: true, enabled: true, source: 'ticket' },
  ])('freezes the effective Manual QA value and its inheritance source at start ($name)', async ({ projectOverride, ticketOverride, enabled, source }) => {
    sqlite.exec(`
      INSERT INTO profiles (main_implementer, council_members, manual_qa_enabled)
      VALUES ('openai/codex-mini-latest', '["openai/codex-mini-latest"]', 1);
    `)
    const { app, project, ticket } = setupStartTicketApp()
    if (projectOverride !== null) updateProject(project.id, { manualQaOverride: projectOverride })
    if (ticketOverride !== null) updateTicket(ticket.id, { manualQaOverride: ticketOverride })

    expect((await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })).status).toBe(200)
    expect(getTicketByRef(ticket.id)).toMatchObject({
      lockedManualQaEnabled: enabled,
      lockedManualQaSource: source,
    })

    broadcaster.clearTicket(ticket.id)
  })

  it.each([
    { name: 'configuration', global: 1, projectOverride: null, ticketOverride: null, unattended: true, source: 'profile' },
    { name: 'project turns it on', global: 0, projectOverride: true, ticketOverride: null, unattended: true, source: 'project' },
    { name: 'ticket turns it off', global: 1, projectOverride: true, ticketOverride: false, unattended: false, source: 'ticket' },
    { name: 'off by default', global: 0, projectOverride: null, ticketOverride: null, unattended: false, source: 'profile' },
  ])('freezes unattended mode, and with it Manual QA and AI questions off ($name)', async ({ global, projectOverride, ticketOverride, unattended, source }) => {
    sqlite.exec(`
      INSERT INTO profiles (main_implementer, council_members, manual_qa_enabled, ai_questions_enabled, unattended_enabled)
      VALUES ('openai/codex-mini-latest', '["openai/codex-mini-latest"]', 1, 1, ${global});
    `)
    const { app, project, ticket } = setupStartTicketApp()
    if (projectOverride !== null) updateProject(project.id, { unattendedOverride: projectOverride })
    if (ticketOverride !== null) updateTicket(ticket.id, { unattendedOverride: ticketOverride })

    // The draft already previews what start will lock.
    const draft = {
      effectiveUnattendedEnabled: unattended,
      effectiveUnattendedSource: source,
      effectiveManualQaEnabled: !unattended,
      effectiveAiQuestionsEnabled: !unattended,
    }
    expect(getTicketByRef(ticket.id)).toMatchObject(draft)

    expect((await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })).status).toBe(200)
    expect(getTicketByRef(ticket.id)).toMatchObject({
      ...draft,
      lockedUnattendedEnabled: unattended,
      lockedUnattendedSource: source,
      lockedManualQaEnabled: !unattended,
      lockedAiQuestionsEnabled: !unattended,
    })
    expect(() => updateTicket(ticket.id, { unattendedOverride: !unattended })).toThrow('DRAFT')
    expect(() => patchTicket(ticket.id, { unattendedOverride: !unattended })).toThrow('DRAFT')
    expect(() => patchTicket(ticket.id, { lockedUnattendedEnabled: !unattended })).toThrow('unattended mode')

    broadcaster.clearTicket(ticket.id)
  })

  it.each([
    { name: 'configuration', projectOverride: null, ticketOverride: null, unattended: 0, fastTrack: true, interview: true, source: 'profile' },
    { name: 'ticket turns the interview off', projectOverride: null, ticketOverride: false, unattended: 0, fastTrack: true, interview: false, source: 'profile' },
    { name: 'unattended turns the interview off', projectOverride: true, ticketOverride: null, unattended: 1, fastTrack: true, interview: false, source: 'project' },
    { name: 'project turns Fast Track off', projectOverride: false, ticketOverride: null, unattended: 0, fastTrack: false, interview: true, source: 'project' },
  ])('freezes Fast Track, its interview and what it turns off ($name)', async ({ projectOverride, ticketOverride, unattended, fastTrack, interview, source }) => {
    sqlite.exec(`
      INSERT INTO profiles (main_implementer, council_members, manual_qa_enabled, ai_questions_enabled, unattended_enabled, fast_track_enabled, interview_questions)
      VALUES ('openai/codex-mini-latest', '["openai/codex-mini-latest"]', 1, 1, ${unattended}, 1, 30);
    `)
    const { app, project, ticket } = setupStartTicketApp()
    if (projectOverride !== null) updateProject(project.id, { fastTrackOverride: projectOverride })
    if (ticketOverride !== null) updateTicket(ticket.id, { fastTrackInterviewOverride: ticketOverride })

    const draft = {
      effectiveFastTrackEnabled: fastTrack,
      effectiveFastTrackSource: source,
      effectiveFastTrackInterviewEnabled: interview,
      effectiveManualQaEnabled: !fastTrack,
      // Fast Track leaves AI questions as configured; only Unattended turns them off.
      effectiveAiQuestionsEnabled: !unattended,
    }
    expect(getTicketByRef(ticket.id)).toMatchObject(draft)

    expect((await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })).status).toBe(200)
    expect(getTicketByRef(ticket.id)).toMatchObject({
      ...draft,
      lockedFastTrackEnabled: fastTrack,
      lockedFastTrackSource: source,
      lockedFastTrackInterviewEnabled: interview,
      lockedManualQaEnabled: !fastTrack,
      lockedInterviewQuestions: fastTrack ? 5 : 30,
      lockedCouncilMembers: fastTrack
        ? ['openai/codex-mini-latest']
        : ['openai/codex-mini-latest', 'openai/gpt-5.3-codex', 'anthropic/claude-sonnet-4'],
    })
    expect(vi.mocked(sendTicketEvent).mock.lastCall?.[1]).toMatchObject({
      type: 'START', lockedFastTrackEnabled: fastTrack, lockedFastTrackInterviewEnabled: interview,
    })
    expect(() => updateTicket(ticket.id, { fastTrackOverride: !fastTrack })).toThrow('DRAFT')
    expect(() => patchTicket(ticket.id, { fastTrackInterviewOverride: !interview })).toThrow('DRAFT')
    expect(() => patchTicket(ticket.id, { lockedFastTrackEnabled: !fastTrack })).toThrow('Fast Track')

    broadcaster.clearTicket(ticket.id)
  })

  it.each(['observe_only', 'use_native_hooks'] as const)('freezes the saved project Git hook policy at start: %s', async (policy) => {
    sqlite.exec(`
      INSERT INTO profiles (main_implementer, council_members, git_hook_policy)
      VALUES ('openai/codex-mini-latest', '["openai/codex-mini-latest"]', 'observe_only');
    `)
    const { app, project, ticket } = setupStartTicketApp()
    if (policy === 'use_native_hooks') updateProject(project.id, { gitHookPolicy: policy })
    expect((await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })).status).toBe(200)
    expect(getTicketByRef(ticket.id)).toMatchObject({
      lockedGitHookPolicy: policy,
      lockedGitHookPolicySource: 'project',
    })
    broadcaster.clearTicket(ticket.id)
  })

  it('writes a DRAFT error log when model validation fails and leaves the ticket in DRAFT', async () => {
    const { app, ticket } = setupStartTicketApp()

    vi.mocked(validateModelSelection).mockRejectedValueOnce(
      new Error('No configured OpenCode models are available.'),
    )

    const response = await app.request(`/api/tickets/${ticket.id}/start`, {
      method: 'POST',
    })

    expect(response.status).toBe(400)
    const payload = await response.json() as { error?: string }
    expect(payload.error).toBe('No configured OpenCode models are available.')
    expect(getTicketByRef(ticket.id)?.status).toBe('DRAFT')

    expect(getDraftLogMessages(ticket.id)).toEqual([
      'Start requested.',
      'Validating model availability.',
      '✗ Model Availability: No configured OpenCode models are available.',
    ])

    broadcaster.clearTicket(ticket.id)
  })

  it('writes a DRAFT initialization error log before blocking the ticket', async () => {
    const { app, ticket } = setupStartTicketApp()
    const cause = new TypeError('Git checkout failed')

    vi.mocked(initializeTicket).mockImplementationOnce(() => {
      throw new TicketInitializationError('INIT_TEST', 'Worktree initialization exploded.', { cause })
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, {
      method: 'POST',
    })

    expect(response.status).toBe(200)
    const payload = await response.json() as { status?: string; message?: string; details?: string }
    expect(payload).toMatchObject({
      status: 'BLOCKED_ERROR',
      message: 'Start blocked during initialization',
      details: 'Worktree initialization exploded.',
    })
    expect(getTicketByRef(ticket.id)?.status).toBe('BLOCKED_ERROR')
    const event = vi.mocked(sendTicketEvent).mock.calls.find(([, event]) => event.type === 'INIT_FAILED')?.[1]
    if (!event || event.type !== 'INIT_FAILED') throw new Error('Expected initialization failure event')
    expect(event.diagnostics).toMatchObject({
      kind: 'runtime', source: 'system', operation: 'initializing the ticket workspace',
      errorName: 'TicketInitializationError', stackTrace: expect.stringContaining('Caused by: TypeError: Git checkout failed'),
    })
    expect(readPersistedLogEvents(ticket.id).find((entry) => entry.type === 'error')?.data?.diagnostics)
      .toEqual(event.diagnostics)
    const actor = createActor(ticketMachine, { input: { ticketId: ticket.id, projectId: ticket.projectId, externalId: ticket.externalId } })
    actor.start()
    actor.send(event)
    expect(actor.getSnapshot().value).toBe('BLOCKED_ERROR')
    expect(actor.getSnapshot().context.errorDiagnostics).toEqual(event.diagnostics)
    expect(actor.getSnapshot().context.errorCodes).toEqual(['INIT_TEST'])
    actor.stop()

    expect(getDraftLogMessages(ticket.id)).toEqual([
      'Start requested.',
      'Validating model availability.',
      '✓ Model Availability: Main implementer openai/codex-mini-latest; council size 3.',
      'Initializing workspace and ticket directories.',
      '✗ Workspace Init: Worktree initialization exploded.',
    ])

    broadcaster.clearTicket(ticket.id)
  })

  it('retains and sanitizes an unexpected initialization error without adding provider advice codes', async () => {
    const { app, ticket } = setupStartTicketApp()
    const cause = new TypeError('Authentication cache is read-only')
    cause.stack = 'TypeError: Authentication cache is read-only\n    at createDirectory (workspace.ts:22:4)\napiKey=sk-private-initialization-key'
    vi.mocked(initializeTicket).mockRejectedValueOnce(cause)

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'BLOCKED_ERROR', codes: ['INIT_UNKNOWN'] })
    const event = vi.mocked(sendTicketEvent).mock.calls.find(([, event]) => event.type === 'INIT_FAILED')?.[1]
    if (!event || event.type !== 'INIT_FAILED') throw new Error('Expected initialization failure event')
    expect(event.codes).toEqual(['INIT_UNKNOWN'])
    expect(event.diagnostics).toMatchObject({
      kind: 'runtime', source: 'system', summary: 'Authentication cache is read-only',
      stackTrace: expect.stringContaining('Caused by: TypeError: Authentication cache is read-only'),
    })
    const log = readPersistedLogEvents(ticket.id).find((entry) => entry.type === 'error')
    expect(log?.data?.diagnostics).toEqual(event.diagnostics)
    expect(JSON.stringify(log)).not.toContain('sk-private-initialization-key')
    expect(event.diagnostics?.stackTrace).toContain('[redacted]')
    broadcaster.clearTicket(ticket.id)
  })

  it.each(['known', 'unexpected'])('redacts %s initialization messages before logs, events, storage and the response', async (kind) => {
    const { app, ticket } = setupStartTicketApp()
    const message = 'Worktree initialization failed: apiKey=init-message-secret see https://example.test/init?token=signed-url-secret#private'
    vi.mocked(initializeTicket).mockRejectedValueOnce(kind === 'known'
      ? new TicketInitializationError('INIT_TEST', message)
      : new Error(message))

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(200)
    const event = vi.mocked(sendTicketEvent).mock.calls.find(([, value]) => value.type === 'INIT_FAILED')?.[1]
    expect(event).toMatchObject({
      type: 'INIT_FAILED',
      codes: [kind === 'known' ? 'INIT_TEST' : 'INIT_UNKNOWN'],
      message: expect.stringContaining('Worktree initialization failed'),
    })
    const surfaces = [await response.json(), event, getTicketByRef(ticket.id), readPersistedLogEvents(ticket.id)]
    for (const surface of surfaces) {
      const serialized = JSON.stringify(surface)
      expect(serialized).not.toContain('init-message-secret')
      expect(serialized).not.toContain('signed-url-secret')
      expect(serialized).toContain('[redacted]')
    }
    broadcaster.clearTicket(ticket.id)
  })

  it('returns an initialization error when INIT_FAILED cannot be dispatched', async () => {
    const { app, ticket } = setupStartTicketApp()
    vi.mocked(initializeTicket).mockRejectedValueOnce(new Error('Worktree initialization exploded.'))
    vi.mocked(sendTicketEvent).mockImplementationOnce(() => {
      throw new Error('Actor is unavailable')
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({
      error: 'Failed to block ticket after initialization error',
      details: 'Actor is unavailable',
    })
    expect(getTicketByRef(ticket.id)?.status).toBe('DRAFT')
    expect(getDraftLogMessages(ticket.id)).toContain('Failed to block ticket after initialization error: Actor is unavailable')
    broadcaster.clearTicket(ticket.id)
  })

  it('stops an actor whose START advanced in memory but failed to persist', async () => {
    const { app, ticket } = setupStartTicketApp()
    // The actor advanced, but the mocked START dispatch fails before its persisted row changes.
    vi.mocked(getTicketState).mockReturnValue({ ...getTicketState(ticket.id)!, state: 'SCANNING_RELEVANT_FILES' })
    vi.mocked(sendTicketEvent).mockImplementationOnce(() => {
      throw new Error('Snapshot persistence failed')
    })
    const cancel = vi.spyOn(workflowRunner, 'cancelTicket')

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({
      error: 'Failed to start ticket',
      details: 'Snapshot persistence failed',
    })
    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'DRAFT',
      branchName: null,
      startedAt: null,
      lockedMainImplementer: null,
      lockedCouncilMembers: [],
    })
    expect(cancel).toHaveBeenCalledWith(ticket.id)
    expect(stopActor).toHaveBeenCalledWith(ticket.id)
  })

  it('preserves a started actor when START persisted before dispatch threw', async () => {
    const { app, ticket } = setupStartTicketApp()
    vi.mocked(sendTicketEvent).mockImplementationOnce((ticketRef) => {
      ticketStorage.patchTicket(String(ticketRef), { status: 'SCANNING_RELEVANT_FILES' })
      throw new Error('START dispatch failed after persistence')
    })

    const response = await app.request(`/api/tickets/${ticket.id}/start`, { method: 'POST' })

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({
      error: 'Failed to start ticket',
      details: 'START dispatch failed after persistence',
    })
    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'SCANNING_RELEVANT_FILES',
      branchName: ticket.externalId,
      lockedMainImplementer: 'openai/codex-mini-latest',
      lockedCouncilMembers: [
        'openai/codex-mini-latest',
        'openai/gpt-5.3-codex',
        'anthropic/claude-sonnet-4',
      ],
    })
    expect(stopActor).not.toHaveBeenCalled()
  })
})
