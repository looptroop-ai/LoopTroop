import { readPhaseRetryNote, savePhaseRetryNote } from '../../../workflow/retryNotes'
import { beginRuntimeShutdown, endRuntimeShutdown } from '../../../workflow/phases/state'
import * as fixBeadGeneration from '../fixBeads'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInitializedTestTicket, createTestRepoManager, resetTestDb } from '../../../test/integration'
import { attachProject } from '../../../storage/projects'
import {
  getLatestPhaseArtifact,
  getTicketByRef,
  getTicketPaths,
  createTicket,
  insertPhaseArtifact,
  listTickets,
  listPhaseAttempts,
  archiveActivePhaseAttempts,
  createFreshPhaseAttempts,
  resolvePhaseAttempt,
  patchTicket,
  getTicketContext,
  DISPLAY_ONLY_MOCK_BRANCH_NAME,
} from '../../../storage/tickets'
import { manualQaOperations } from '../../../db/schema'
import {
  buildFinalTestFileEffectsAudit,
  captureFinalTestDirtyFiles,
} from '../../finalTest/fileEffectsAudit'
import { prepareManualQaCheckpoint } from '../checkpoint'
import { detectManualQaWorkspaceDrift, requestManualQaSubmissionRecovery, reserveManualQaSubmissionOperation, resumeFailedManualQaSubmission, skipManualQa, submitManualQa } from '../operations'
import {
  getManualQaChecklistHash,
  getManualQaStoragePaths,
  persistManualQaChecklist,
  persistManualQaResults,
  persistManualQaSummary,
  readManualQaEvents,
  readManualQaResults,
  readManualQaSummary,
  streamManualQaEvidence,
} from '../storage'
import type { ManualQaChecklist, ManualQaDraft, ManualQaSummary } from '../types'
import { readJsonl, writeJsonl } from '../../../io/jsonl'
import type { Bead } from '../../beads/types'
import { listSkipEvents } from '../../../workflow/skipReceipts'
import { updateTicketMeta } from '../../../ticket/metadata'

const repoManager = createTestRepoManager('manual-qa-operations-')
const operationRepoDir = repoManager.createRepo()

function checklistItem(id: string, required = true): ManualQaChecklist['items'][number] {
  return {
    id,
    lineageId: `lineage-${id}`,
    priorItemIds: [],
    title: `Verify ${id}`,
    source: 'implementation_diff',
    behavior: `${id} remains usable`,
    severity: required ? 'required' : 'optional',
    recheckState: 'new',
    prerequisites: [],
    actions: [`Exercise ${id}`],
    expectedResult: `${id} works`,
    watchNotes: [],
    beadRefs: [],
    prdRefs: [],
  }
}

function finishFixture(
  setup: {
    ticket: ReturnType<typeof createTicket>
    paths: NonNullable<ReturnType<typeof getTicketPaths>>
  },
  items: ManualQaChecklist['items'],
) {
  const { ticket, paths } = setup
  persistManualQaChecklist(paths.ticketDir, {
    schemaVersion: 1,
    artifact: 'manual_qa_checklist',
    ticketId: ticket.externalId,
    version: 1,
    generatedAt: new Date().toISOString(),
    summary: 'Verify the implemented behavior.',
    notApplicablePrdRefs: [],
    items,
  })
  const checklistHash = getManualQaChecklistHash(paths.ticketDir, 1)!
  patchTicket(ticket.id, { status: 'WAITING_MANUAL_QA' })
  insertPhaseArtifact(ticket.id, {
    phase: 'UI_STATE',
    artifactType: 'ui_state:manual_qa_draft:v1',
    content: JSON.stringify({ revision: 1, data: {} }),
  })
  const draft: ManualQaDraft = {
    schemaVersion: 1,
    artifact: 'manual_qa_draft',
    ticketId: ticket.externalId,
    version: 1,
    checklistHash,
    draftRevision: 1,
    results: items.map((item) => ({
      itemId: item.id,
      outcome: 'pass',
      note: '',
      observation: '',
      reason: '',
      evidenceIds: [],
      links: [],
    })),
    improvements: [],
    evidence: [],
    updatedAt: new Date().toISOString(),
  }
  return {
    ...setup,
    draft,
    guard: { actionId: 'submit-one', operationType: 'submit' as const, expectedChecklistHash: checklistHash, expectedDraftRevision: 1 },
  }
}

function prepareFixture(items = [checklistItem('item-one')]) {
  // Most cases target operation persistence and validation; dedicated cases below retain real worktree drift coverage.
  const project = attachProject({
    folderPath: operationRepoDir,
    name: 'Manual QA operations',
    shortname: 'MQA',
    ignoreMode: 'skip',
  })
  const ticket = createTicket({ projectId: project.id, title: 'Manual QA submission' })
  updateTicketMeta(operationRepoDir, ticket.externalId, { baseBranch: 'main' })
  patchTicket(ticket.id, { branchName: DISPLAY_ONLY_MOCK_BRANCH_NAME })
  const paths = getTicketPaths(ticket.id)
  if (!paths) throw new Error('Expected ticket paths for the display-only fixture')
  return finishFixture({ ticket, paths }, items)
}

async function expectFailedFixGeneration(setup: ReturnType<typeof prepareFixture>, message: string) {
  setup.draft.results[0] = { ...setup.draft.results[0]!, outcome: 'fail', observation: 'The submitted failure.' }
  await expect(submitManualQa({
    ticketId: setup.ticket.id,
    version: 1,
    draft: setup.draft,
    guard: setup.guard,
    sendEvent: vi.fn(),
    generateFixBeads: async () => { throw new Error(message) },
  })).rejects.toThrow(message)
}

async function prepareWorkspaceFixture(items = [checklistItem('item-one')]) {
  const setup = await createInitializedTestTicket(repoManager, { title: 'Manual QA submission' })
  const clean = captureFinalTestDirtyFiles(setup.paths.worktreePath)
  insertPhaseArtifact(setup.ticket.id, {
    phase: 'RUNNING_FINAL_TEST',
    artifactType: 'final_test_file_effects_audit',
    content: JSON.stringify(buildFinalTestFileEffectsAudit({
      baselineDirtyFiles: clean,
      dirtyFilesAfterTesting: clean,
      declaredEffects: [],
    })),
  })
  await prepareManualQaCheckpoint(setup.ticket.id, 1)
  const fixture = finishFixture(setup, items)
  expect(fixture.ticket.branchName).not.toBe(DISPLAY_ONLY_MOCK_BRANCH_NAME)
  expect(detectManualQaWorkspaceDrift(fixture.ticket.id, 1)).toMatchObject({
    drifted: false,
    headChanged: false,
    files: [],
  })
  return fixture
}

function byteStream(value: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(value)
      controller.close()
    },
  })
}

function terminalSummary(
  setup: Awaited<ReturnType<typeof prepareFixture>>,
  outcome: 'passed' | 'skipped',
  skipReason?: string,
): ManualQaSummary {
  return {
    schemaVersion: 1,
    artifact: 'manual_qa_summary',
    ticketId: setup.ticket.externalId,
    version: 1,
    outcome,
    createdFixBeadIds: [],
    improvementTicketIds: [],
    waivedItemIds: [],
    waivedItems: [],
    ...(skipReason ? { skipReason } : {}),
    startedAt: '2026-07-13T12:00:00.000Z',
    completedAt: '2026-07-13T12:01:00.000Z',
    durationMs: 60_000,
    itemCounts: { pass: 1, fail: 0, waive: 0, improvement: 0, pending: 0 },
    requiredItemCount: 1,
    optionalItemCount: 0,
    evidenceCount: 0,
    nextAction: 'integrate',
    coverage: { covered: 0, partiallyCovered: 0, uncovered: 0, notApplicable: 0 },
    modelCapability: null,
  }
}

function setImprovementDraft(setup: Awaited<ReturnType<typeof prepareFixture>>, itemId = 'item-one') {
  setup.draft.results[0] = {
    ...setup.draft.results[0]!,
    outcome: 'improvement',
    improvementDraftId: 'improvement-draft',
  }
  setup.draft.improvements = [{
    id: 'improvement-draft',
    itemId,
    title: 'Improve the verified behavior',
    description: 'Make the behavior easier to understand.',
    evidenceIds: [],
    priority: 2,
    manualQaEnabled: true,
  }]
}

describe('Manual QA submission recovery and integrity', () => {
  beforeEach(() => {
    resetTestDb()
    rmSync(resolve(operationRepoDir, '.looptroop'), { recursive: true, force: true })
  })
  afterAll(() => {
    resetTestDb()
    repoManager.cleanup()
  })

  it('keeps NUL-delimited tracked paths opaque during drift detection', async () => {
    const setup = await prepareWorkspaceFixture()
    // Backslashes and control characters are valid POSIX filename bytes but
    // backslashes are separators on Windows. Exercise the opaque-path
    // contract with the strongest legal fixture on each filesystem.
    const unusual = process.platform === 'win32' ? 'qa path with spaces.txt' : 'qa\tpath\nwith\\literal.txt'
    writeFileSync(resolve(setup.paths.worktreePath, unusual), 'tracked unusual path\n')
    for (const args of [
      ['add', '--', unusual],
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-verify', '-m', 'unusual manual qa path'],
    ]) {
      const result = spawnSync('git', ['-C', setup.paths.worktreePath, ...args], { encoding: 'utf8' })
      if (result.status !== 0 || result.error) throw new Error(result.error?.message ?? result.stderr ?? 'git failed')
    }

    const drift = detectManualQaWorkspaceDrift(setup.ticket.id, 1)
    expect(drift.files.map((file) => file.path)).toContain(unusual)
  })

  it('does not block submission on test outputs the checkpoint kept local', async () => {
    const setup = await createInitializedTestTicket(repoManager, { title: 'Manual QA local outputs' })
    const { worktreePath } = setup.paths
    const clean = captureFinalTestDirtyFiles(worktreePath)
    for (const file of ['final-test.tmp', 'undeclared.out']) writeFileSync(resolve(worktreePath, file), 'output\n')
    insertPhaseArtifact(setup.ticket.id, {
      phase: 'RUNNING_FINAL_TEST',
      artifactType: 'final_test_file_effects_audit',
      content: JSON.stringify(buildFinalTestFileEffectsAudit({
        baselineDirtyFiles: clean,
        dirtyFilesAfterTesting: captureFinalTestDirtyFiles(worktreePath),
        declaredEffects: [{ path: 'final-test.tmp', intent: 'temporary' }],
      })),
    })
    await prepareManualQaCheckpoint(setup.ticket.id, 1)

    expect(detectManualQaWorkspaceDrift(setup.ticket.id, 1)).toMatchObject({ drifted: false, files: [] })
    spawnSync('git', ['-C', worktreePath, 'add', 'final-test.tmp'])
    expect(detectManualQaWorkspaceDrift(setup.ticket.id, 1)).toMatchObject({ drifted: false, files: [] })

    // The user's own edits are still drift.
    writeFileSync(resolve(worktreePath, 'user-note.txt'), 'edited during QA\n')
    expect(detectManualQaWorkspaceDrift(setup.ticket.id, 1).files.map((file) => file.path)).toEqual(['user-note.txt'])
    rmSync(resolve(worktreePath, 'user-note.txt'))

    const fixture = finishFixture(setup, [checklistItem('item-one')])
    const sendEvent = vi.fn()
    await submitManualQa({ ticketId: setup.ticket.id, version: 1, draft: fixture.draft, guard: fixture.guard, sendEvent })
    expect(sendEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_COMPLETE' })
  })

  it('treats display-only mock tickets as drift-free without reading a workspace baseline', async () => {
    const setup = await prepareFixture()

    expect(detectManualQaWorkspaceDrift(setup.ticket.id, 1)).toEqual({
      drifted: false,
      headChanged: false,
      baselineHead: '0000000000000000000000000000000000000000',
      currentHead: '0000000000000000000000000000000000000000',
      files: [],
    })
  })

  it('persists top-level summary artifacts and re-dispatches a durable untransitioned outcome', async () => {
    const setup = await prepareWorkspaceFixture()
    const firstEvent = vi.fn()
    const summary = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: firstEvent,
    })
    expect(summary.outcome).toBe('passed')
    expect(summary).toMatchObject({
      itemCounts: { pass: 1, fail: 0, waive: 0, improvement: 0, pending: 0 },
      requiredItemCount: 1,
      optionalItemCount: 0,
      evidenceCount: 0,
      nextAction: 'integrate',
      coverage: { covered: 0, partiallyCovered: 0, uncovered: 0, notApplicable: 0 },
    })
    expect(summary.durationMs).toBeGreaterThanOrEqual(0)
    expect(summary.modelCapability).toMatchObject({ imageEvidenceMode: 'references_only' })
    expect(firstEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_COMPLETE' })
    const artifact = getLatestPhaseArtifact(setup.ticket.id, 'manual_qa_summary', 'WAITING_MANUAL_QA')
    expect(JSON.parse(artifact!.content)).toMatchObject({ version: 1, outcome: 'passed' })

    const recoveryEvent = vi.fn()
    const recovered = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: recoveryEvent,
    })
    expect(recovered).toEqual(summary)
    expect(recoveryEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_COMPLETE' })

    const operationPath = getManualQaStoragePaths(setup.paths.ticketDir, 1).operationPath
    const interruptedJournal = JSON.parse(readFileSync(operationPath, 'utf8'))
    writeFileSync(operationPath, JSON.stringify({ ...interruptedJournal, state: 'creating_beads' }, null, 2))
    await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })
    expect(JSON.parse(readFileSync(operationPath, 'utf8')).state).toBe('complete')
  })

  it('records image capability from the selected OpenCode catalog model', async () => {
    const setup = await prepareFixture()
    patchTicket(setup.ticket.id, {
      lockedMainImplementer: 'openai/codex-mini-latest',
      lockedMainImplementerVariant: ' high ',
    })
    vi.stubEnv('LOOPTROOP_OPENCODE_MODE', 'mock')

    try {
      const summary = await submitManualQa({
        ticketId: setup.ticket.id,
        version: 1,
        draft: setup.draft,
        guard: setup.guard,
        sendEvent: vi.fn(),
      })
      expect(summary.modelCapability).toMatchObject({
        modelId: 'openai/codex-mini-latest',
        modelVariant: 'high',
        capabilityLookup: 'available',
        supportsImages: false,
        imageEvidenceMode: 'references_only',
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps submission available when model capability lookup fails', async () => {
    const setup = await prepareFixture()
    patchTicket(setup.ticket.id, { lockedMainImplementer: 'provider/offline-model' })
    vi.stubEnv('LOOPTROOP_OPENCODE_MODE', 'live')
    vi.stubEnv('LOOPTROOP_OPENCODE_BASE_URL', 'http://127.0.0.1:1')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('provider service is offline')))

    try {
      const summary = await submitManualQa({
        ticketId: setup.ticket.id,
        version: 1,
        draft: setup.draft,
        guard: setup.guard,
        sendEvent: vi.fn(),
      })
      expect(summary.modelCapability).toMatchObject({
        modelId: 'provider/offline-model',
        capabilityLookup: 'unavailable',
        supportsImages: null,
        imageEvidenceMode: 'references_only',
      })
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
    }
  })

  it('repairs a missing phase summary before replaying a canonical terminal outcome', async () => {
    const setup = await prepareFixture()
    persistManualQaSummary(setup.paths.ticketDir, terminalSummary(setup, 'passed'))

    const sendEvent = vi.fn()
    await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent,
    })

    const artifact = getLatestPhaseArtifact(setup.ticket.id, 'manual_qa_summary', 'WAITING_MANUAL_QA')
    expect(JSON.parse(artifact!.content)).toMatchObject({ version: 1, outcome: 'passed' })
    expect(sendEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_COMPLETE' })
  })

  it('repairs missing skip and summary phase artifacts after a terminal skip crash window', async () => {
    const setup = await prepareFixture()
    const paths = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    const actionId = 'skip-crash-window'
    reserveManualQaSubmissionOperation({
      ticketDir: setup.paths.ticketDir,
      path: paths.operationPath,
      actionId,
      operationType: 'skip',
      ticketId: setup.ticket.id,
      version: 1,
      checklistHash: setup.guard.expectedChecklistHash,
      draftRevision: 1,
    })
    writeFileSync(paths.skipReceiptPath, [
      'schemaVersion: 1',
      'artifact: manual_qa_skip_receipt',
      `ticketId: ${JSON.stringify(setup.ticket.externalId)}`,
      'version: 1',
      `actionId: ${JSON.stringify(actionId)}`,
      'reason: "Recovered skip"',
      'createdAt: "2026-07-13T12:01:00.000Z"',
      '',
    ].join('\n'))
    persistManualQaSummary(setup.paths.ticketDir, terminalSummary(setup, 'skipped', 'Recovered skip'))

    const sendEvent = vi.fn()
    await skipManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: { ...setup.guard, actionId, operationType: 'skip' },
      reason: 'Recovered skip',
      sendEvent,
    })

    expect(JSON.parse(getLatestPhaseArtifact(
      setup.ticket.id,
      'manual_qa_summary',
      'WAITING_MANUAL_QA',
    )!.content)).toMatchObject({ version: 1, outcome: 'skipped' })
    expect(JSON.parse(getLatestPhaseArtifact(
      setup.ticket.id,
      'manual_qa_skip_receipt',
      'WAITING_MANUAL_QA',
    )!.content)).toMatchObject({ actionId, version: 1, reason: 'Recovered skip' })
    expect(JSON.parse(readFileSync(paths.operationPath, 'utf8')).state).toBe('complete')
    expect(sendEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_SKIPPED' })
  })

  it.each([
    {
      recovery: 'missing',
      receipt: null,
      operationActionId: null,
      expectedError: 'skip receipt is missing during recovery',
    },
    {
      recovery: 'invalid',
      receipt: '[]',
      operationActionId: null,
      expectedError: 'skip receipt is invalid during recovery',
    },
    {
      recovery: 'mismatched with its durable summary',
      receipt: JSON.stringify({ artifact: 'manual_qa_summary', version: 1, actionId: 'skip-one' }),
      operationActionId: null,
      expectedError: 'skip receipt does not match the durable summary',
    },
    {
      recovery: 'mismatched with its operation',
      receipt: JSON.stringify({ artifact: 'manual_qa_skip_receipt', version: 1, actionId: 'other-action' }),
      operationActionId: 'expected-action',
      expectedError: 'skip receipt does not match the recovery operation',
    },
  ])('fails closed when the terminal skip receipt is $recovery', async ({
    receipt,
    operationActionId,
    expectedError,
  }) => {
    const setup = await prepareFixture()
    const paths = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    persistManualQaSummary(setup.paths.ticketDir, terminalSummary(setup, 'skipped', 'Recovered skip'))
    if (operationActionId) {
      reserveManualQaSubmissionOperation({
        ticketDir: setup.paths.ticketDir,
        path: paths.operationPath,
        actionId: operationActionId,
        operationType: 'skip',
        ticketId: setup.ticket.id,
        version: 1,
        checklistHash: setup.guard.expectedChecklistHash,
        draftRevision: setup.guard.expectedDraftRevision,
      })
    }
    if (receipt !== null) writeFileSync(paths.skipReceiptPath, receipt)

    await expect(skipManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: { ...setup.guard, operationType: 'skip' },
      sendEvent: vi.fn(),
    })).rejects.toThrow(expectedError)
  })

  it('rejects a recovered terminal summary whose operation belongs to another ticket', async () => {
    const setup = await prepareFixture()
    const paths = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    persistManualQaSummary(setup.paths.ticketDir, terminalSummary(setup, 'passed'))
    writeFileSync(paths.operationPath, JSON.stringify({
      schemaVersion: 1,
      actionId: 'wrong-ticket-operation',
      operationType: 'submit',
      ticketId: 'another-ticket',
      version: 1,
      checklistHash: setup.guard.expectedChecklistHash,
      draftRevision: 1,
      state: 'staged',
      improvementTicketIds: [],
      fixBeadIds: [],
      createdAt: '2026-07-13T12:00:00.000Z',
      updatedAt: '2026-07-13T12:00:00.000Z',
    }))

    await expect(submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })).rejects.toThrow('operation journal does not match the durable summary')
  })

  it('rejects a conflicting operation before writing canonical submission results', async () => {
    const setup = await prepareWorkspaceFixture()
    const paths = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    reserveManualQaSubmissionOperation({
      ticketDir: setup.paths.ticketDir,
      path: paths.operationPath,
      actionId: 'another-action',
      operationType: 'submit',
      ticketId: setup.ticket.id,
      version: 1,
      checklistHash: setup.guard.expectedChecklistHash,
      draftRevision: 1,
    })

    await expect(submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })).rejects.toThrow('different input')
    expect(existsSync(paths.resultsPath)).toBe(false)
  })

  it('rejects invalid action IDs before reserving an operation', async () => {
    const setup = await prepareFixture()
    const operationPath = getManualQaStoragePaths(setup.paths.ticketDir, 1).operationPath
    await expect(submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: { ...setup.guard, actionId: 'invalid action id' },
      sendEvent: vi.fn(),
    })).rejects.toThrow('valid action ID')
    expect(existsSync(operationPath)).toBe(false)
  })

  it('rejects stale mutation guards before reserving an operation', async () => {
    const setup = await prepareFixture()
    const operationPath = getManualQaStoragePaths(setup.paths.ticketDir, 1).operationPath
    const submit = (guard = setup.guard) => submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard,
      sendEvent: vi.fn(),
    })

    await expect(submit({ ...setup.guard, expectedChecklistHash: 'not-a-hash' }))
      .rejects.toThrow('valid checklist hash')
    await expect(submit({ ...setup.guard, expectedChecklistHash: '0'.repeat(64) }))
      .rejects.toThrow('checklist changed')
    await expect(submit({ ...setup.guard, expectedDraftRevision: -1 }))
      .rejects.toThrow('valid draft revision')
    await expect(submit({ ...setup.guard, expectedDraftRevision: 2 }))
      .rejects.toThrow('draft revision changed')

    insertPhaseArtifact(setup.ticket.id, {
      phase: 'UI_STATE',
      artifactType: 'ui_state:manual_qa_draft:v1',
      content: '{',
      createdAt: new Date(Date.now() + 10_000).toISOString(),
    })
    await expect(submit()).rejects.toThrow('Stored Manual QA draft state is invalid')

    insertPhaseArtifact(setup.ticket.id, {
      phase: 'UI_STATE',
      artifactType: 'ui_state:manual_qa_draft:v1',
      content: JSON.stringify({ revision: 0, data: {} }),
      createdAt: new Date(Date.now() + 20_000).toISOString(),
    })
    await expect(submit()).rejects.toThrow('draft revision conflict')
    expect(existsSync(operationPath)).toBe(false)
  })

  it('rejects required pending results and incomplete failure or improvement details', async () => {
    const setup = await prepareFixture()
    const submit = () => submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })

    setup.draft.results[0] = { ...setup.draft.results[0]!, outcome: 'pending' }
    await expect(submit()).rejects.toThrow('Item 1 Verify item-one is required')

    setup.draft.results[0] = { ...setup.draft.results[0]!, outcome: 'fail', observation: '  ' }
    await expect(submit()).rejects.toThrow('marked Fail and requires an observation')

    setImprovementDraft(setup)
    setup.draft.results[0] = { ...setup.draft.results[0]!, improvementDraftId: undefined }
    await expect(submit()).rejects.toThrow('does not have a matching reviewed draft')

    setup.draft.results[0] = { ...setup.draft.results[0]!, improvementDraftId: 'improvement-draft' }
    setup.draft.improvements[0]!.contextOverride = '  '
    await expect(submit()).rejects.toThrow('cannot have empty Manual QA context')
    expect(existsSync(getManualQaStoragePaths(setup.paths.ticketDir, 1).operationPath)).toBe(false)
  })

  it('rejects action IDs whose database input differs from the retry', async () => {
    const setup = await prepareWorkspaceFixture()
    const context = getTicketContext(setup.ticket.id)!
    context.projectDb.insert(manualQaOperations).values({
      ticketId: context.localTicketId,
      actionId: setup.guard.actionId,
      version: 2,
      checklistHash: setup.guard.expectedChecklistHash,
      draftRevision: setup.guard.expectedDraftRevision,
      state: 'staged',
      payload: '{}',
    }).run()

    await expect(submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })).rejects.toThrow('action ID was already used with different database input')
  })

  it('rejects canonical results that conflict with a reserved submission retry', async () => {
    const setup = await prepareWorkspaceFixture()
    const paths = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    reserveManualQaSubmissionOperation({
      ticketDir: setup.paths.ticketDir,
      path: paths.operationPath,
      actionId: setup.guard.actionId,
      operationType: 'submit',
      ticketId: setup.ticket.id,
      version: 1,
      checklistHash: setup.guard.expectedChecklistHash,
      draftRevision: setup.guard.expectedDraftRevision,
    })
    persistManualQaResults(setup.paths.ticketDir, {
      ...setup.draft,
      results: setup.draft.results.map((result) => ({ ...result, note: 'Different immutable input.' })),
      artifact: 'manual_qa_results',
      actionId: setup.guard.actionId,
      submittedAt: '2026-07-13T12:00:00.000Z',
    })

    await expect(submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })).rejects.toThrow('Canonical Manual QA results conflict with the reserved submission operation')
  })

  it.each([
    { reservationKind: 'wrong origin', expectedError: 'improvement reservation is invalid' },
    { reservationKind: 'non-string ticket reference', expectedError: 'improvement reservation is invalid' },
    { reservationKind: 'ticket with conflicting settings', expectedError: 'settings conflict with the reserved draft' },
  ])('rejects an improvement reservation with a $reservationKind', async ({ reservationKind, expectedError }) => {
    const setup = await prepareFixture()
    setImprovementDraft(setup)
    const originId = `manual-qa:${setup.ticket.externalId}:v1:improvement-draft`
    const reservationDir = resolve(getManualQaStoragePaths(setup.paths.ticketDir, 1).versionDir, 'improvement-operations')
    const reservationPath = resolve(
      reservationDir,
      `${createHash('sha256').update(originId).digest('hex')}.json`,
    )
    mkdirSync(dirname(reservationPath), { recursive: true })
    const reservation = reservationKind === 'wrong origin'
      ? { originId: 'another-origin', ticketId: setup.ticket.id }
      : reservationKind === 'non-string ticket reference'
        ? { originId, ticketId: 42 }
        : { originId, ticketId: setup.ticket.id }
    writeFileSync(reservationPath, JSON.stringify(reservation))

    await expect(submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })).rejects.toThrow(expectedError)
  })

  it('records removed improvement evidence as omitted instead of losing the ticket origin', async () => {
    const setup = await prepareFixture()
    setImprovementDraft(setup)
    const evidence = await streamManualQaEvidence({
      ticketDir: setup.paths.ticketDir,
      version: 1,
      itemId: 'item-one',
      evidenceId: 'removed-improvement-evidence',
      originalName: 'observation.txt',
      mediaType: 'text/plain',
      body: byteStream(new TextEncoder().encode('Evidence removed before ticket creation.')),
    })
    setup.draft.evidence = [evidence]
    setup.draft.results[0]!.evidenceIds = [evidence.id]
    setup.draft.improvements[0]!.evidenceIds = [evidence.id]
    rmSync(resolve(getManualQaStoragePaths(setup.paths.ticketDir, 1).evidenceDir, evidence.storedName))

    const summary = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })
    const childPaths = getTicketPaths(summary.improvementTicketIds[0]!)!
    const origin = JSON.parse(readFileSync(resolve(childPaths.ticketDir, 'meta', 'manual-qa-origin.json'), 'utf8'))

    expect(origin.evidenceRefs).toEqual([])
    expect(origin.omittedEvidence).toEqual([
      expect.objectContaining({ id: evidence.id, reason: expect.any(String) }),
    ])
  })

  it.each(['submit', 'skip'] as const)('rejects %s when the verified workspace has drifted', async (action) => {
    const setup = await prepareWorkspaceFixture()
    const untrackedPath = 'manual-qa-review-drift.txt'
    writeFileSync(resolve(setup.paths.worktreePath, untrackedPath), 'Changed after the QA checkpoint.\n')
    const sendEvent = vi.fn()
    const operationPath = getManualQaStoragePaths(setup.paths.ticketDir, 1).operationPath
    const request = action === 'submit'
      ? submitManualQa({ ticketId: setup.ticket.id, version: 1, draft: setup.draft, guard: setup.guard, sendEvent })
      : skipManualQa({
        ticketId: setup.ticket.id,
        version: 1,
        draft: setup.draft,
        guard: { ...setup.guard, operationType: 'skip' },
        sendEvent,
      })

    await expect(request).rejects.toMatchObject({
      code: 'MANUAL_QA_WORKSPACE_DRIFT',
      drift: { drifted: true, files: [expect.objectContaining({ path: untrackedPath })] },
    })
    expect(sendEvent).not.toHaveBeenCalled()
    expect(existsSync(operationPath)).toBe(false)
  })

  it('reuses the immutable canonical results snapshot on a partial-operation retry', async () => {
    const setup = await prepareWorkspaceFixture()
    const paths = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    reserveManualQaSubmissionOperation({
      ticketDir: setup.paths.ticketDir,
      path: paths.operationPath,
      actionId: setup.guard.actionId,
      operationType: 'submit',
      ticketId: setup.ticket.id,
      version: 1,
      checklistHash: setup.guard.expectedChecklistHash,
      draftRevision: 1,
    })
    persistManualQaResults(setup.paths.ticketDir, {
      ...setup.draft,
      artifact: 'manual_qa_results',
      actionId: setup.guard.actionId,
      submittedAt: '2026-07-13T12:00:00.000Z',
    })

    await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })
    expect(readManualQaResults(setup.paths.ticketDir, 1)?.submittedAt).toBe('2026-07-13T12:00:00.000Z')
  })

  it('waits for human input when no failed Manual QA submission exists', async () => {
    const setup = await prepareFixture()
    const generate = vi.spyOn(fixBeadGeneration, 'generateManualQaFixBeadCandidates')
    try {
      const sendEvent = vi.fn()
      await resumeFailedManualQaSubmission(setup.ticket.id, sendEvent)
      expect(generate).not.toHaveBeenCalled()
      expect(sendEvent).not.toHaveBeenCalled()
    } finally {
      generate.mockRestore()
    }
  })

  it('keeps an explicit recovery request pending when its phase is already cancelled', async () => {
    const setup = await prepareFixture()
    await expectFailedFixGeneration(setup, 'Model timed out')
    const originalResults = readManualQaResults(setup.paths.ticketDir, 1)
    requestManualQaSubmissionRecovery(setup.ticket.id)
    const controller = new AbortController()
    controller.abort()
    const sendEvent = vi.fn()

    await resumeFailedManualQaSubmission(setup.ticket.id, sendEvent, controller.signal)

    expect(getLatestPhaseArtifact(setup.ticket.id, 'manual_qa_recovery_requested', 'WAITING_MANUAL_QA')?.content)
      .toBe(JSON.stringify({ requested: true }))
    expect(readManualQaResults(setup.paths.ticketDir, 1)).toEqual(originalResults)
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('leaves a recovery request untouched after the ticket has left Manual QA', async () => {
    const setup = await prepareFixture()
    await expectFailedFixGeneration(setup, 'Model timed out')
    const originalResults = readManualQaResults(setup.paths.ticketDir, 1)
    requestManualQaSubmissionRecovery(setup.ticket.id)
    patchTicket(setup.ticket.id, { status: 'CODING' })
    const sendEvent = vi.fn()

    await resumeFailedManualQaSubmission(setup.ticket.id, sendEvent)

    expect(getLatestPhaseArtifact(setup.ticket.id, 'manual_qa_recovery_requested', 'WAITING_MANUAL_QA')?.content)
      .toBe(JSON.stringify({ requested: true }))
    expect(readManualQaResults(setup.paths.ticketDir, 1)).toEqual(originalResults)
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('recovers the completed latest round on its current attempt after an earlier round failed', async () => {
    const setup = await prepareFixture()
    await expectFailedFixGeneration(setup, 'Model timed out')
    archiveActivePhaseAttempts(setup.ticket.id, ['WAITING_MANUAL_QA'], 'manual_qa_next_round')
    createFreshPhaseAttempts(setup.ticket.id, ['WAITING_MANUAL_QA'])
    const phaseAttempt = resolvePhaseAttempt(setup.ticket.id, 'WAITING_MANUAL_QA')
    const secondVersion = 2
    const secondActionId = 'submit-second-round'
    const secondSummary = { ...terminalSummary(setup, 'passed'), version: secondVersion }
    const secondOperationPath = getManualQaStoragePaths(setup.paths.ticketDir, secondVersion).operationPath
    const secondJournal = reserveManualQaSubmissionOperation({
      ticketDir: setup.paths.ticketDir,
      path: secondOperationPath,
      actionId: secondActionId,
      operationType: 'submit',
      ticketId: setup.ticket.id,
      version: secondVersion,
      checklistHash: setup.guard.expectedChecklistHash,
      draftRevision: setup.guard.expectedDraftRevision,
    })
    writeFileSync(secondOperationPath, JSON.stringify({
      ...secondJournal,
      state: 'complete',
      sourcePhaseAttempts: { WAITING_MANUAL_QA: phaseAttempt },
    }, null, 2))
    persistManualQaSummary(setup.paths.ticketDir, secondSummary)
    insertPhaseArtifact(setup.ticket.id, {
      phase: 'WAITING_MANUAL_QA',
      phaseAttempt,
      artifactType: 'manual_qa_summary',
      content: JSON.stringify({ version: secondVersion, outcome: 'passed' }),
    })
    const sendEvent = vi.fn()

    await resumeFailedManualQaSubmission(setup.ticket.id, sendEvent)

    expect(sendEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_COMPLETE' })
    expect(JSON.parse(getLatestPhaseArtifact(
      setup.ticket.id,
      'manual_qa_summary',
      'WAITING_MANUAL_QA',
      phaseAttempt,
    )!.content)).toMatchObject({ version: secondVersion, outcome: 'passed' })
  })

  it('does not recover an old completed round on a fresh Manual QA attempt', async () => {
    const setup = await prepareFixture()
    createFreshPhaseAttempts(setup.ticket.id, ['WAITING_MANUAL_QA'])
    const oldAttempt = resolvePhaseAttempt(setup.ticket.id, 'WAITING_MANUAL_QA')
    persistManualQaSummary(setup.paths.ticketDir, terminalSummary(setup, 'passed'))
    const oldOperationPath = getManualQaStoragePaths(setup.paths.ticketDir, 1).operationPath
    const oldJournal = reserveManualQaSubmissionOperation({
      ticketDir: setup.paths.ticketDir,
      path: oldOperationPath,
      actionId: setup.guard.actionId,
      operationType: 'submit',
      ticketId: setup.ticket.id,
      version: 1,
      checklistHash: setup.guard.expectedChecklistHash,
      draftRevision: setup.guard.expectedDraftRevision,
    })
    writeFileSync(oldOperationPath, JSON.stringify({
      ...oldJournal,
      state: 'complete',
      sourcePhaseAttempts: { WAITING_MANUAL_QA: oldAttempt },
    }, null, 2))
    insertPhaseArtifact(setup.ticket.id, {
      phase: 'WAITING_MANUAL_QA',
      phaseAttempt: oldAttempt,
      artifactType: 'manual_qa_summary',
      content: JSON.stringify({ version: 1, outcome: 'passed' }),
    })
    archiveActivePhaseAttempts(setup.ticket.id, ['WAITING_MANUAL_QA'], 'manual_qa_new_attempt')
    createFreshPhaseAttempts(setup.ticket.id, ['WAITING_MANUAL_QA'])
    const sendEvent = vi.fn()

    await resumeFailedManualQaSubmission(setup.ticket.id, sendEvent)

    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('retries failed Manual QA generation from the submitted results despite a newer autosave', async () => {
    const setup = await prepareFixture()
    await expectFailedFixGeneration(setup, 'Model timed out')
    const originalResults = readManualQaResults(setup.paths.ticketDir, 1)
    const idleGenerate = vi.spyOn(fixBeadGeneration, 'generateManualQaFixBeadCandidates')
    await resumeFailedManualQaSubmission(setup.ticket.id, vi.fn())
    expect(idleGenerate).not.toHaveBeenCalled()
    idleGenerate.mockRestore()
    requestManualQaSubmissionRecovery(setup.ticket.id)
    savePhaseRetryNote(setup.ticket.id, 'WAITING_MANUAL_QA', 'Keep this guidance scoped to these failed checks.')
    insertPhaseArtifact(setup.ticket.id, {
      phase: 'UI_STATE', artifactType: 'ui_state:manual_qa_draft:v1',
      content: JSON.stringify({ revision: 2, data: { ...setup.draft, results: [] } }),
    })
    const generate = vi.spyOn(fixBeadGeneration, 'generateManualQaFixBeadCandidates').mockResolvedValue([{
      groupId: 'item:item-one', title: 'Repair item one', description: 'Correct the failed behavior.', prdRefs: [],
      contextGuidance: { patterns: ['Follow existing boundaries.'], anti_patterns: ['Do not hide the failure.'] },
      acceptanceCriteria: ['Item one works.'], tests: ['Check the failed behavior.'], testCommands: [],
      testCommandReason: 'Manual verification applies.', labels: ['manual-qa'], blockedByGroupIds: [], targetFiles: [],
    }])
    try {
      const sendEvent = vi.fn()
      await resumeFailedManualQaSubmission(setup.ticket.id, sendEvent)
      expect(generate).toHaveBeenCalledWith(expect.objectContaining({
        draft: expect.objectContaining({ results: [expect.objectContaining({ observation: 'The submitted failure.' })] }),
      }))
      expect(readManualQaResults(setup.paths.ticketDir, 1)).toEqual(originalResults)
      expect(readPhaseRetryNote(setup.ticket.id, 'WAITING_MANUAL_QA')).toBeUndefined()
      expect(sendEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_FIXES_CREATED' })
      await resumeFailedManualQaSubmission(setup.ticket.id, sendEvent)
      expect(generate).toHaveBeenCalledTimes(1)
    } finally {
      generate.mockRestore()
    }
  })

  it('retains guidance after a failed explicit replay without automatically replaying it again', async () => {
    const setup = await prepareFixture()
    await expectFailedFixGeneration(setup, 'Initial timeout')
    savePhaseRetryNote(setup.ticket.id, 'WAITING_MANUAL_QA', 'Keep the submitted failure in scope.')
    requestManualQaSubmissionRecovery(setup.ticket.id)
    const generate = vi.spyOn(fixBeadGeneration, 'generateManualQaFixBeadCandidates').mockRejectedValue(new Error('Retry timeout'))
    try {
      const sendEvent = vi.fn()
      await expect(resumeFailedManualQaSubmission(setup.ticket.id, sendEvent)).rejects.toMatchObject({
        message: 'Retry timeout', code: 'MANUAL_QA_FIX_BEADS_FAILED', manualQaErrorReported: true,
      })
      expect(sendEvent).toHaveBeenCalledTimes(1)
      expect(readPhaseRetryNote(setup.ticket.id, 'WAITING_MANUAL_QA')).toBe('Keep the submitted failure in scope.')
      await resumeFailedManualQaSubmission(setup.ticket.id, sendEvent)
      expect(generate).toHaveBeenCalledTimes(1)
    } finally {
      generate.mockRestore()
    }
  })

  it('keeps the submitted snapshot when a newer autosave exists', async () => {
    const setup = await prepareFixture()
    insertPhaseArtifact(setup.ticket.id, {
      phase: 'UI_STATE',
      artifactType: 'ui_state:manual_qa_draft:v1',
      content: JSON.stringify({
        revision: 2,
        data: {
          results: {
            'item-one': { itemId: 'item-one', status: 'pass', note: 'Edited after the click.' },
          },
        },
      }),
    })

    const summary = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })

    expect(summary.outcome).toBe('passed')
    expect(readManualQaResults(setup.paths.ticketDir, 1)?.results[0]?.note).toBe('')
  })

  it('creates nothing when the ticket is canceled while fixes are being generated', async () => {
    const setup = await prepareFixture([checklistItem('item-one'), checklistItem('item-two')])
    setImprovementDraft(setup)
    setup.draft.results[1] = { ...setup.draft.results[1]!, outcome: 'fail', observation: 'It broke.' }
    const beadsBefore = existsSync(setup.paths.beadsPath) ? readFileSync(setup.paths.beadsPath, 'utf8') : null

    await expect(submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
      generateFixBeads: async () => {
        patchTicket(setup.ticket.id, { status: 'CANCELED' })
        return [{
          groupId: 'item:item-two',
          title: 'Repair item two behavior',
          description: 'Correct the implementation.',
          prdRefs: [],
          contextGuidance: { patterns: ['Follow the boundary.'], anti_patterns: ['Do not mask it.'] },
          acceptanceCriteria: ['Item two works.'],
          tests: ['Add a regression test.'],
          testCommands: [],
          testCommandReason: 'Verify manually.',
          labels: ['manual-qa'],
          blockedByGroupIds: [],
          targetFiles: ['src/item-two.ts'],
        }]
      },
    })).rejects.toThrow('was canceled')

    expect(listTickets()).toHaveLength(1)
    expect(existsSync(setup.paths.beadsPath) ? readFileSync(setup.paths.beadsPath, 'utf8') : null).toBe(beadsBefore)
  })

  it.each([
    ['submit', submitManualQa],
    ['skip', skipManualQa],
  ] as const)('stops a %s when the ticket is canceled during the model lookup', async (operationType, run) => {
    const setup = await prepareFixture()
    if (operationType === 'submit') setImprovementDraft(setup)
    const sendEvent = vi.fn()
    const pending = run({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: { ...setup.guard, operationType },
      sendEvent,
    })
    patchTicket(setup.ticket.id, { status: 'CANCELED' })

    await expect(pending).rejects.toThrow('was canceled')
    expect(listTickets()).toHaveLength(1)
    expect(readManualQaSummary(setup.paths.ticketDir, 1)).toBeNull()
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('writes nothing for a submission still waiting when the server stops', async () => {
    const setup = await prepareFixture()
    setImprovementDraft(setup)
    const pending = submitManualQa({ ticketId: setup.ticket.id, version: 1, draft: setup.draft, guard: setup.guard, sendEvent: vi.fn() })
    beginRuntimeShutdown()
    try {
      await expect(pending).rejects.toThrow()
    } finally {
      endRuntimeShutdown()
    }
    expect(listTickets()).toHaveLength(1)
    expect(readManualQaSummary(setup.paths.ticketDir, 1)).toBeNull()
  })

  it('repeats a submission interrupted after its fixes were recorded but before its final summary', async () => {
    const setup = await prepareFixture()
    setup.draft.results[0] = { ...setup.draft.results[0]!, outcome: 'fail', observation: 'It broke.' }
    const submit = () => submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
      generateFixBeads: async () => [{
        groupId: 'item:item-one',
        title: 'Repair item one behavior',
        description: 'Correct the implementation.',
        prdRefs: [],
        contextGuidance: { patterns: ['Follow the boundary.'], anti_patterns: ['Do not mask it.'] },
        acceptanceCriteria: ['Item one works.'],
        tests: ['Add a regression test.'],
        testCommands: [],
        testCommandReason: 'Verify manually.',
        labels: ['manual-qa'],
        blockedByGroupIds: [],
        targetFiles: ['src/item-one.ts'],
      }],
    })
    const completed = await submit()
    persistManualQaSummary(setup.paths.ticketDir, { ...completed, outcome: 'failed', createdFixBeadIds: [] })
    const { eventsPath } = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    writeFileSync(eventsPath, readFileSync(eventsPath, 'utf8').split('\n').filter((line) => !line.includes('"eventType":"completed"')).join('\n'))
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 5))

    const repeated = await submit()

    expect(repeated).toMatchObject({ outcome: 'created_fixes', createdFixBeadIds: completed.createdFixBeadIds })
    expect(readManualQaEvents(setup.paths.ticketDir).filter((event) => event.eventType === 'fixes_created')).toHaveLength(1)
  })

  it('finishes an interrupted submission when the retry only carries a newer updatedAt', async () => {
    const setup = await prepareFixture()
    const submit = (draft: ManualQaDraft) => submitManualQa({
      ticketId: setup.ticket.id, version: 1, draft, guard: setup.guard, sendEvent: vi.fn(),
    })
    await submit(setup.draft)
    const recorded = readManualQaResults(setup.paths.ticketDir, 1)
    const { summaryPath, eventsPath } = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    rmSync(summaryPath)
    writeFileSync(eventsPath, readFileSync(eventsPath, 'utf8').split('\n').filter((line) => !line.includes('"eventType":"completed"')).join('\n'))

    const retried = { ...setup.draft, updatedAt: '2031-01-01T00:00:00.000Z' }
    await expect(submit({
      ...retried,
      results: retried.results.map((result) => ({ ...result, note: 'A different answer.' })),
    })).rejects.toThrow('Canonical Manual QA results conflict with the reserved submission operation')
    await expect(submit(retried)).resolves.toMatchObject({ outcome: 'passed' })
    expect(readManualQaResults(setup.paths.ticketDir, 1)).toEqual(recorded)
  })

  it('keeps the clicked snapshot through paused fix generation while a newer draft is saved', async () => {
    const setup = await prepareFixture()
    setup.draft.results[0] = {
      ...setup.draft.results[0]!,
      outcome: 'fail',
      observation: 'The clicked observation remains the submitted source.',
    }
    let releaseGeneration!: () => void
    const generationPaused = new Promise<void>((resolve) => { releaseGeneration = resolve })
    const generateFixBeads = vi.fn(async ({ draft }: { draft: ManualQaDraft }) => {
      expect(draft.results[0]?.observation).toBe('The clicked observation remains the submitted source.')
      await generationPaused
      return [{
        groupId: 'item:item-one',
        title: 'Repair item one behavior',
        description: 'Correct the implementation so item one remains usable.',
        prdRefs: [],
        contextGuidance: {
          patterns: ['Follow the existing implementation boundary.'],
          anti_patterns: ['Do not mask the failure in the UI.'],
        },
        acceptanceCriteria: ['Item one works as specified.'],
        tests: ['Add an automated regression test for item one.'],
        testCommands: [],
        testCommandReason: 'Verify item one manually in this snapshot-isolation fixture.',
        labels: ['manual-qa'],
        blockedByGroupIds: [],
        targetFiles: ['src/item-one.ts'],
      }]
    })
    const submitted = submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
      generateFixBeads,
    })

    await vi.waitFor(() => expect(generateFixBeads).toHaveBeenCalledOnce())
    const newerDraft = {
      ...setup.draft,
      draftRevision: 2,
      results: setup.draft.results.map((result) => ({
        ...result,
        observation: 'A newer autosave made after the click.',
      })),
      updatedAt: new Date().toISOString(),
    }
    insertPhaseArtifact(setup.ticket.id, {
      phase: 'UI_STATE',
      artifactType: 'ui_state:manual_qa_draft:v1',
      content: JSON.stringify({ revision: 2, data: newerDraft }),
    })
    releaseGeneration()

    const summary = await submitted
    expect(summary.outcome).toBe('created_fixes')
    expect(readManualQaResults(setup.paths.ticketDir, 1)?.results[0]?.observation)
      .toBe('The clicked observation remains the submitted source.')
    const storedDraft = JSON.parse(getLatestPhaseArtifact(
      setup.ticket.id,
      'ui_state:manual_qa_draft:v1',
      'UI_STATE',
    )!.content) as { revision: number; data: ManualQaDraft }
    expect(storedDraft).toMatchObject({
      revision: 2,
      data: { results: [{ observation: 'A newer autosave made after the click.' }] },
    })
  })

  it('supports a required waiver without a reason, optional pending, and skip completion paths', async () => {
    const waived = await prepareFixture()
    waived.draft.results[0] = { ...waived.draft.results[0]!, outcome: 'waive', reason: '' }
    expect(await submitManualQa({
      ticketId: waived.ticket.id,
      version: 1,
      draft: waived.draft,
      guard: waived.guard,
      sendEvent: vi.fn(),
    })).toMatchObject({
      outcome: 'waived_through',
      waivedItemIds: ['item-one'],
      waivedItems: [{ itemId: 'item-one', reason: '' }],
    })

    const optional = await prepareFixture([checklistItem('optional-pending', false)])
    optional.draft.results[0] = { ...optional.draft.results[0]!, outcome: 'pending' }
    expect((await submitManualQa({
      ticketId: optional.ticket.id,
      version: 1,
      draft: optional.draft,
      guard: optional.guard,
      sendEvent: vi.fn(),
    })).outcome).toBe('passed')

    const skipped = await prepareFixture()
    const skipEvent = vi.fn()
    const skippedSummary = await skipManualQa({
      ticketId: skipped.ticket.id,
      version: 1,
      draft: skipped.draft,
      guard: { ...skipped.guard, actionId: 'skip-one', operationType: 'skip' },
      reason: 'Verified separately.',
      sendEvent: skipEvent,
    })
    expect(skippedSummary).toMatchObject({
      outcome: 'skipped',
      skipReason: 'Verified separately.',
      modelCapability: { imageEvidenceMode: 'references_only' },
    })
    expect(skipEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_SKIPPED' })
  }, 120_000)


  it('stores no reason as null and reads the skip back through the shared audit trail', async () => {
    const setup = await prepareFixture()
    await skipManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: { ...setup.guard, actionId: 'skip-no-reason', operationType: 'skip' },
      sendEvent: vi.fn(),
    })

    const artifact = getLatestPhaseArtifact(setup.ticket.id, 'manual_qa_skip_receipt', 'WAITING_MANUAL_QA')
    expect(JSON.parse(artifact!.content).reason).toBeNull()

    // Manual QA already writes five records for one skip. The shared read API is
    // an adapter over those, not a sixth record.
    const events = listSkipEvents(setup.ticket.id)
    const roundSkip = events.find((event) => event.surface === 'manual_qa')
    expect(roundSkip).toMatchObject({ itemType: 'manual_qa_round', reason: null })
    expect(events.filter((event) => event.surface === 'manual_qa')).toHaveLength(1)
  })

  it.each([
    { outcome: 'pass', expectedSummaryOutcome: 'passed' },
    { outcome: 'waive', expectedSummaryOutcome: 'waived_through' },
  ] as const)('drops stale optional evidence references for $outcome while retaining stored evidence', async ({
    outcome,
    expectedSummaryOutcome,
  }) => {
    const setup = await prepareFixture()
    const evidence = await streamManualQaEvidence({
      ticketDir: setup.paths.ticketDir,
      version: 1,
      itemId: 'item-one',
      evidenceId: 'evidence-valid',
      originalName: 'result.png',
      mediaType: 'image/png',
      body: byteStream(new TextEncoder().encode('stored evidence')),
    })
    setup.draft.evidence = [evidence]
    setup.draft.results[0] = {
      ...setup.draft.results[0]!,
      outcome,
      evidenceIds: [evidence.id, 'evidence:stale-upload'],
    }

    const summary = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })

    expect(summary).toMatchObject({
      outcome: expectedSummaryOutcome,
      evidenceCount: 1,
    })
    expect(readManualQaResults(setup.paths.ticketDir, 1)?.results[0]?.evidenceIds).toEqual([
      evidence.id,
    ])
  })

  it('skips with incomplete Fail and Improvement data while preserving the draft and creating no work', async () => {
    const setup = await prepareFixture([
      checklistItem('incomplete-failure'),
      checklistItem('incomplete-improvement'),
    ])
    setup.draft.results = [
      {
        ...setup.draft.results[0]!,
        itemId: 'incomplete-failure',
        outcome: 'fail',
        observation: '',
      },
      {
        ...setup.draft.results[1]!,
        itemId: 'incomplete-improvement',
        outcome: 'improvement',
      },
    ]
    setup.draft.improvements = []

    const summary = await skipManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: { ...setup.guard, actionId: 'skip-incomplete-work', operationType: 'skip' },
      sendEvent: vi.fn(),
    })

    expect(summary).toMatchObject({
      outcome: 'skipped',
      createdFixBeadIds: [],
      improvementTicketIds: [],
      itemCounts: { pass: 0, fail: 1, waive: 0, improvement: 1, pending: 0 },
    })
    const snapshot = readFileSync(
      resolve(getManualQaStoragePaths(setup.paths.ticketDir, 1).versionDir, 'manual-qa-draft.yaml'),
      'utf8',
    )
    expect(snapshot).toContain('itemId: incomplete-failure')
    expect(snapshot).toContain('outcome: fail')
    expect(snapshot).toContain('itemId: incomplete-improvement')
    expect(snapshot).toContain('outcome: improvement')
    expect(readJsonl<Bead>(setup.paths.beadsPath).filter((bead) => bead.qaOrigin)).toEqual([])
  })

  it('resumes a failed round without duplicating fresh phase attempts', async () => {
    const setup = await prepareWorkspaceFixture()
    setup.draft.results[0] = {
      ...setup.draft.results[0]!,
      outcome: 'fail',
      observation: 'The behavior did not work.',
    }
    const firstEvent = vi.fn()
    const summary = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: firstEvent,
      generateFixBeads: async () => [{
        groupId: 'item:item-one',
        title: 'Repair item one behavior',
        description: 'Correct the implementation so item one remains usable.',
        prdRefs: [],
        contextGuidance: {
          patterns: ['Follow the existing implementation boundary.'],
          anti_patterns: ['Do not mask the failure in the UI.'],
        },
        acceptanceCriteria: ['Item one works as specified.'],
        tests: ['Add an automated regression test for item one.'],
        testCommands: [{ mode: 'process', program: 'npm', args: ['run', 'test:server'], cwd: '.', env: {} }],
        labels: ['manual-qa'],
        blockedByGroupIds: [],
        targetFiles: ['src/item-one.ts'],
      }],
    })
    expect(summary.outcome).toBe('created_fixes')
    const fixBead = readJsonl<Bead>(setup.paths.beadsPath).find((bead) => bead.qaOrigin)
    expect(fixBead?.qaOrigin).toMatchObject({
      modelId: null,
      modelSupportsImages: null,
      imageDelivery: 'references_only',
    })
    expect(fixBead?.qaOrigin?.createdFromManualQaAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(firstEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_FIXES_CREATED' })
    const attemptCounts = Object.fromEntries(
      ['RUNNING_FINAL_TEST', 'GENERATING_QA_CHECKLIST', 'WAITING_MANUAL_QA']
        .map((phase) => [phase, listPhaseAttempts(setup.ticket.id, phase).length]),
    )

    const recoveryEvent = vi.fn()
    await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: recoveryEvent,
    })
    expect(recoveryEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_FIXES_CREATED' })
    for (const [phase, count] of Object.entries(attemptCounts)) {
      expect(listPhaseAttempts(setup.ticket.id, phase)).toHaveLength(count)
    }
  })

  it('recovers a created-fixes summary when its local operation journal is missing', async () => {
    const setup = await prepareWorkspaceFixture()
    setup.draft.results[0] = {
      ...setup.draft.results[0]!,
      outcome: 'fail',
      observation: 'The verified behavior is broken.',
    }
    const summary = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
      generateFixBeads: async () => [{
        groupId: 'item:item-one',
        title: 'Repair item one behavior',
        description: 'Restore the verified behavior.',
        prdRefs: [],
        contextGuidance: { patterns: [], anti_patterns: [] },
        acceptanceCriteria: ['Item one works as specified.'],
        tests: ['Add a regression test for item one.'],
        testCommands: [],
        testCommandReason: 'Run the item one regression test.',
        labels: ['manual-qa'],
        blockedByGroupIds: [],
        targetFiles: ['src/item-one.ts'],
      }],
    })
    expect(summary.outcome).toBe('created_fixes')
    const paths = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    const beforeAttempts = Object.fromEntries(
      ['RUNNING_FINAL_TEST', 'GENERATING_QA_CHECKLIST', 'WAITING_MANUAL_QA']
        .map((phase) => [phase, listPhaseAttempts(setup.ticket.id, phase).length]),
    )
    rmSync(paths.operationPath, { force: true })
    writeJsonl(paths.eventsPath, readJsonl<{ eventType?: string }>(paths.eventsPath)
      .filter((event) => event.eventType !== 'completed'))
    const sendEvent = vi.fn()

    const recovered = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent,
    })

    expect(recovered).toEqual(summary)
    expect(sendEvent).toHaveBeenCalledWith({ type: 'MANUAL_QA_FIXES_CREATED' })
    for (const [phase, count] of Object.entries(beforeAttempts)) {
      expect(listPhaseAttempts(setup.ticket.id, phase)).toHaveLength(count + 1)
    }
  })

  it('moves fix-bead generation failures to the error path before creating any child work', async () => {
    const setup = await prepareFixture([checklistItem('failed-item'), checklistItem('improvement-item')])
    setup.draft.results = [
      {
        ...setup.draft.results[0]!,
        itemId: 'failed-item',
        outcome: 'fail',
        observation: 'The behavior is broken.',
      },
      {
        ...setup.draft.results[1]!,
        itemId: 'improvement-item',
        outcome: 'improvement',
        improvementDraftId: 'improvement-draft',
      },
    ]
    setup.draft.improvements = [{
      id: 'improvement-draft',
      itemId: 'improvement-item',
      title: 'Improve the adjacent behavior',
      description: 'Make the adjacent behavior clearer.',
      evidenceIds: [],
      priority: 4,
      manualQaEnabled: false,
    }]
    const generationError = Object.assign(new Error('invalid candidate'), {
      blockedErrorDiagnostics: {
        kind: 'timeout' as const,
        source: 'opencode' as const,
        summary: 'OpenCode request timed out.',
        sessionId: 'manual-qa-fix-session',
      },
      blockedErrorCodes: ['OPENCODE_TIMEOUT'],
    })
    const sendEvent = vi.fn()

    await expect(submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent,
      generateFixBeads: async () => { throw generationError },
    })).rejects.toThrow('invalid candidate')

    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ERROR',
      codes: ['MANUAL_QA_FIX_BEADS_FAILED', 'OPENCODE_TIMEOUT'],
      diagnostics: expect.objectContaining({ sessionId: 'manual-qa-fix-session' }),
    }))
    expect(readJsonl<Bead>(setup.paths.beadsPath).filter((bead) => bead.qaOrigin)).toEqual([])
    expect(listTickets(setup.ticket.projectId).filter((entry) => entry.manualQaOrigin)).toEqual([])
    expect(JSON.parse(readFileSync(getManualQaStoragePaths(setup.paths.ticketDir, 1).operationPath, 'utf8')).state)
      .toBe('generating_beads')
    expect(existsSync(resolve(getManualQaStoragePaths(setup.paths.ticketDir, 1).versionDir, 'fix-beads.yaml'))).toBe(false)
  })

  it('rejects evidence attached to a different checklist item', async () => {
    const setup = await prepareFixture([checklistItem('item-one'), checklistItem('item-two')])
    const evidence = await streamManualQaEvidence({
      ticketDir: setup.paths.ticketDir,
      version: 1,
      itemId: 'item-two',
      evidenceId: 'evidence-two',
      originalName: 'observation.txt',
      mediaType: 'text/plain',
      body: byteStream(new TextEncoder().encode('Observed item two')),
    })
    setup.draft.evidence = [evidence]
    setup.draft.results[0]!.evidenceIds = [evidence.id]

    await expect(submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })).rejects.toThrow('Item 1 Verify item-one references file "observation.txt", but that file belongs to item 2 Verify item-two.')
  })

  it('creates one restart-idempotent improvement ticket with human-readable context and structured provenance', async () => {
    const item = checklistItem('required-improvement')
    item.title = 'Remember the chosen value'
    item.behavior = 'The chosen value can be reused on a future visit'
    item.actions = ['Choose a value and reload the page']
    item.expectedResult = 'The chosen value remains selected after reload'
    item.prdRefs = [{ ref: 'EPIC-1/STORY-1/AC-1', coverage: 'full' }]
    item.beadRefs = ['source-bead']
    const setup = await prepareWorkspaceFixture([item])
    writeFileSync(resolve(setup.paths.ticketDir, 'prd.yaml'), [
      'epics:',
      '  - id: EPIC-1',
      '    user_stories:',
      '      - id: STORY-1',
      '        title: Remember a saved preference',
      '        acceptance_criteria:',
      '          - The saved choice is restored on the next visit.',
      '',
    ].join('\n'))
    writeJsonl(setup.paths.beadsPath, [{
      id: 'source-bead',
      title: 'Persist user preferences',
      description: 'Store and restore the selected value.',
      targetFiles: ['src/preferences.ts'],
    } as Bead])
    setup.draft.results[0] = {
      ...setup.draft.results[0]!,
      outcome: 'improvement',
      note: 'Remember this choice for future visits.',
      improvementDraftId: 'improvement-one',
    }
    setup.draft.improvements = [{
      id: 'improvement-one',
      itemId: 'required-improvement',
      title: 'Persist the choice',
      description: 'Keep the chosen value after reload.',
      evidenceIds: [],
      priority: 2,
      manualQaEnabled: true,
    }]
    const evidenceBytes = Uint8Array.from([0, 255, 128, 65])
    const evidence = await streamManualQaEvidence({
      ticketDir: setup.paths.ticketDir,
      version: 1,
      itemId: 'required-improvement',
      evidenceId: 'evidence:improvement',
      originalName: 'binary.dat',
      mediaType: 'application/octet-stream',
      body: byteStream(evidenceBytes),
    })
    setup.draft.evidence = [evidence]
    setup.draft.results[0]!.evidenceIds = [evidence.id]
    setup.draft.improvements[0]!.evidenceIds = [evidence.id]
    const summary = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })
    expect(summary.outcome).toBe('passed')
    expect(summary.improvementTicketIds).toHaveLength(1)
    const childId = summary.improvementTicketIds[0]!
    const child = getTicketByRef(childId)!
    expect(child.description).toContain('## Manual QA Context')
    expect(child.description).toContain('PRD requirement: The saved choice is restored on the next visit.')
    expect(child.description).toContain('Implementation work area: Persist user preferences')
    expect(child.description).not.toContain('required-improvement')
    expect(child.description).not.toContain('EPIC-1/STORY-1/AC-1')
    expect(child.description).not.toContain('source-bead')
    expect(child.priority).toBe(2)
    expect(child.manualQaOverride).toBe(true)
    const childPaths = getTicketPaths(childId)!
    const origin = JSON.parse(readFileSync(resolve(childPaths.ticketDir, 'meta', 'manual-qa-origin.json'), 'utf8'))
    expect(origin).toMatchObject({
      source: 'manual_qa_improvement',
      sourceItemIds: ['required-improvement'],
      resultType: 'improvement',
      evidenceRefs: [expect.objectContaining({ id: evidence.id, sha256: evidence.sha256 })],
      priority: 2,
      manualQaEnabled: true,
    })
    expect(readFileSync(resolve(childPaths.ticketDir, origin.evidenceRefs[0].relativePath))).toEqual(Buffer.from(evidenceBytes))
    const sourcePaths = getManualQaStoragePaths(setup.paths.ticketDir, 1)
    const originId = `manual-qa:${setup.ticket.externalId}:v1:improvement-one`
    const reservationPath = resolve(
      sourcePaths.versionDir,
      'improvement-operations',
      `${createHash('sha256').update(originId).digest('hex')}.json`,
    )
    rmSync(sourcePaths.summaryPath, { force: true })
    rmSync(reservationPath, { force: true })
    writeJsonl(sourcePaths.eventsPath, readJsonl<{ eventType?: string }>(sourcePaths.eventsPath)
      .filter((event) => event.eventType !== 'completed'))
    writeFileSync(resolve(childPaths.ticketDir, 'meta', 'manual-qa-origin.json'), '{')
    const retried = await submitManualQa({
      ticketId: setup.ticket.id,
      version: 1,
      draft: setup.draft,
      guard: setup.guard,
      sendEvent: vi.fn(),
    })
    expect(retried.improvementTicketIds).toEqual([childId])
    expect(JSON.parse(readFileSync(resolve(childPaths.ticketDir, 'meta', 'manual-qa-origin.json'), 'utf8')))
      .toMatchObject({ source: 'manual_qa_improvement', originId })
  })
})
