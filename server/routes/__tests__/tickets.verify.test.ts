import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { request } from 'node:http'
import { once } from 'node:events'
import { initializeDatabase } from '../../db/init'
import { sqlite } from '../../db/index'
import { clearProjectDatabaseCache } from '../../db/project'
import { attachProject } from '../../storage/projects'
import {
  archiveActivePhaseAttempts,
  createFreshPhaseAttempts,
  createTicket,
  ensureActivePhaseAttempt,
  getLatestPhaseArtifact,
  getTicketByRef,
  insertPhaseArtifact,
  patchTicket,
} from '../../storage/tickets'
import { createFixtureRepoManager } from '../../test/fixtureRepo'
import { ticketRouter } from '../tickets'
import * as routeUtils from '../ticketHandlers/routeUtils'
import { listSkipEvents } from '../../workflow/skipReceipts'
import { completeTicketMerge, hasClosedUnmergedReport, hasVerifiedMergeReport, syncWaitingPullRequestTicket } from '../../workflow/mergeCompletion'
import { beginRuntimeShutdown, endRuntimeShutdown } from '../../workflow/phases/state'
import { EarlyMergeRecoveryManualError } from '../../git/earlyMergedPullRequestRecovery'
import { sendTicketEvent } from '../../machines/persistence'
import * as ticketStorage from '../../storage/tickets'

const {
  readPullRequestReportMock,
  refreshPullRequestReportMock,
  refreshPullRequestStateMock,
  buildObservedPullRequestReportMock,
  recordPullRequestRefreshFailureMock,
  reconcileEarlyMergedPullRequestMock,
  completeMergedPullRequestMock,
  completeCloseUnmergedMock,
  resolvePullRequestHeadBranchMock,
} = vi.hoisted(() => ({
  readPullRequestReportMock: vi.fn(),
  refreshPullRequestReportMock: vi.fn(),
  refreshPullRequestStateMock: vi.fn(),
  buildObservedPullRequestReportMock: vi.fn((report: Record<string, unknown>, pr: Record<string, unknown>, message = report.message) => ({
    ...report,
    prNumber: pr.number,
    prUrl: pr.url ?? report.prUrl,
    prState: pr.state,
    prHeadSha: pr.headRefOid ?? report.prHeadSha,
    title: pr.title ?? report.title,
    body: pr.body ?? report.body,
    createdAt: pr.createdAt ?? report.createdAt,
    updatedAt: pr.updatedAt ?? report.updatedAt,
    mergedAt: pr.mergedAt ?? report.mergedAt,
    closedAt: pr.closedAt ?? report.closedAt,
    message,
  })),
  recordPullRequestRefreshFailureMock: vi.fn(),
  reconcileEarlyMergedPullRequestMock: vi.fn(),
  completeMergedPullRequestMock: vi.fn(),
  completeCloseUnmergedMock: vi.fn(),
  resolvePullRequestHeadBranchMock: vi.fn((_ticketId: string, _ticketBranch: string, report: { headBranch: string }) => report.headBranch),
}))

vi.mock('../../workflow/phases/pullRequestPhase', () => ({
  readPullRequestReport: readPullRequestReportMock,
  refreshPullRequestReport: refreshPullRequestReportMock,
  refreshPullRequestState: refreshPullRequestStateMock,
  buildObservedPullRequestReport: buildObservedPullRequestReportMock,
  recordPullRequestRefreshFailure: recordPullRequestRefreshFailureMock,
  reconcileEarlyMergedPullRequest: reconcileEarlyMergedPullRequestMock,
  completeMergedPullRequest: completeMergedPullRequestMock,
  completeCloseUnmerged: completeCloseUnmergedMock,
  resolvePullRequestHeadBranch: resolvePullRequestHeadBranchMock,
}))

vi.mock('../../machines/persistence', async () => {
  const storage = await import('../../storage/tickets')

  return {
    createTicketActor: vi.fn(),
    ensureActorForTicket: vi.fn(() => ({ id: 'mock-actor' })),
    sendTicketEvent: vi.fn((ticketRef: string | number, event: { type: string; message?: string | null }) => {
      const resolvedTicketRef = String(ticketRef)
      if (event.type === 'MERGE_COMPLETE' || event.type === 'CLOSE_UNMERGED_COMPLETE') {
        storage.patchTicket(resolvedTicketRef, { status: 'CLEANING_ENV' })
      }
      if (event.type === 'EARLY_MERGE_CORRECTION_READY') {
        storage.patchTicket(resolvedTicketRef, { status: 'RUNNING_FINAL_TEST' })
      }
      if (event.type === 'ERROR') {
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

const repoManager = createFixtureRepoManager({
  templatePrefix: 'looptroop-ticket-route-pr-review-',
  files: {
    'README.md': 'base\n',
  },
})

async function createWaitingPrReviewTicket() {
  const repoDir = repoManager.createRepo()
  const project = attachProject({
    folderPath: repoDir,
    name: 'LoopTroop',
    shortname: 'LOOP',
  })
  const ticket = createTicket({
    projectId: project.id,
    title: 'PR review',
    description: 'Verify the PR review routes.',
  })

  patchTicket(ticket.id, {
    status: 'WAITING_PR_REVIEW',
    branchName: ticket.externalId,
  })
  const ticketBranch = getTicketByRef(ticket.id)?.branchName?.trim() || ticket.externalId
  readPullRequestReportMock.mockReturnValue({ ...readPullRequestReportMock(), headBranch: ticketBranch })
  refreshPullRequestStateMock.mockResolvedValue({
    number: 42,
    url: readPullRequestReportMock().prUrl,
    state: 'draft',
    baseRefName: ticket.runtime.baseBranch,
    headRefName: ticketBranch,
    headRefOid: ticket.runtime.candidateCommitSha,
  })

  insertPhaseArtifact(ticket.id, {
    phase: 'INTEGRATING_CHANGES',
    artifactType: 'integration_report',
    content: JSON.stringify({
      status: 'passed',
      baseBranch: ticket.runtime.baseBranch,
      candidateCommitSha: 'abc123def456',
      preSquashHead: 'old789hash',
      mergeBase: 'mergebase123',
    }),
  })

  return { ticket, repoDir }
}

function makeObservedMergedPullRequest(headRefName = 'TEST-1') {
  return {
    number: 42,
    url: 'https://github.com/test/repo/pull/42',
    title: 'TEST-1: PR review',
    body: 'Already merged.',
    state: 'merged' as const,
    baseRefName: 'main',
    headRefName,
    headRefOid: 'merged-pr-head',
    mergeCommitSha: 'landed123',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    mergedAt: '2026-01-01T00:05:00.000Z',
    closedAt: null,
  }
}

function insertClosedUnmergedCheckpoint(
  ticketId: string,
  overrides: { prNumber?: number; prUrl?: string; prHeadSha?: string } = {},
) {
  const ticket = getTicketByRef(ticketId)!
  insertPhaseArtifact(ticketId, {
    phase: 'WAITING_PR_REVIEW',
    artifactType: 'merge_report',
    content: JSON.stringify({
      status: 'passed',
      disposition: 'closed_unmerged',
      baseBranch: ticket.runtime.baseBranch,
      headBranch: ticket.branchName,
      candidateCommitSha: ticket.runtime.candidateCommitSha,
      prNumber: overrides.prNumber ?? 42,
      prUrl: overrides.prUrl ?? 'https://github.com/test/repo/pull/42',
      prState: 'open',
      prHeadSha: overrides.prHeadSha ?? ticket.runtime.candidateCommitSha,
      localBaseHead: null,
      remoteBaseHead: null,
      remoteBranchDeleteWarning: null,
      closeReason: 'Superseded.',
      message: 'Ticket finished without merging the pull request. The pull request and remote branch were left untouched.',
    }),
  })
}

describe('ticketRouter PR review routes', () => {
  afterAll(() => repoManager.cleanup())

  beforeEach(() => {
    clearProjectDatabaseCache()
    initializeDatabase()
    sqlite.exec('DELETE FROM attached_projects; DELETE FROM profiles;')
    vi.clearAllMocks()
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      title: 'TEST-1: PR review',
      body: '## Summary\n- test',
      state: 'draft',
      baseRefName: 'main',
      headRefName: 'TEST-1',
      headRefOid: 'abc123def456',
      mergeCommitSha: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      mergedAt: null,
      closedAt: null,
    })
    readPullRequestReportMock.mockReturnValue({
      status: 'passed',
      completedAt: '2026-01-01T00:00:00.000Z',
      baseBranch: 'main',
      headBranch: 'TEST-1',
      candidateCommitSha: 'abc123def456',
      prNumber: 42,
      prUrl: 'https://github.com/test/repo/pull/42',
      prState: 'draft',
      prHeadSha: 'abc123def456',
      title: 'TEST-1: PR review',
      body: '## Summary\n- test',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      mergedAt: null,
      closedAt: null,
      message: 'Draft PR ready.',
    })
    completeMergedPullRequestMock.mockImplementation((input: { ticketId: string; headBranch?: string }) => {
      const ticket = getTicketByRef(input.ticketId)!
      const report = {
        status: 'passed',
        completedAt: '2026-01-01T00:00:00.000Z',
        disposition: 'merged',
        baseBranch: ticket.runtime.baseBranch,
        headBranch: input.headBranch ?? (ticket.branchName || ticket.externalId),
        candidateCommitSha: 'abc123def456',
        prNumber: 42,
        prUrl: 'https://github.com/test/repo/pull/42',
        prState: 'merged',
        prHeadSha: 'abc123def456',
        landedCommitSha: 'landed123',
        localBaseHead: null,
        remoteBaseHead: 'base123',
        remoteBranchDeleteWarning: null,
        message: 'Pull request merged into origin/main. Local checkout was not modified.',
      }
      insertPhaseArtifact(input.ticketId, {
        phase: 'WAITING_PR_REVIEW', artifactType: 'merge_report', content: JSON.stringify(report),
      })
      return report
    })
    completeCloseUnmergedMock.mockImplementation((input: { ticketId: string; headBranch?: string; reason?: string | null }) => {
      insertPhaseArtifact(input.ticketId, {
        phase: 'WAITING_PR_REVIEW',
        artifactType: 'merge_report',
        content: JSON.stringify({ disposition: 'closed_unmerged', closeReason: input.reason ?? null }),
      })
      return {
        status: 'passed',
        completedAt: '2026-01-01T00:00:00.000Z',
        disposition: 'closed_unmerged',
        baseBranch: 'main',
        headBranch: input.headBranch ?? 'TEST-1',
        candidateCommitSha: 'abc123def456',
        prNumber: 42,
        prUrl: 'https://github.com/test/repo/pull/42',
        prState: 'draft',
        prHeadSha: 'abc123def456',
        localBaseHead: null,
        remoteBaseHead: null,
        remoteBranchDeleteWarning: null,
        closeReason: input.reason ?? null,
        message: 'Ticket finished without merging the pull request. The pull request and remote branch were left untouched.',
      }
    })
  })

  it('leaves the ticket alone when a GET cannot reach GitHub', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockRejectedValue(new Error('gh: API rate limit exceeded'))
    const app = new Hono()
    app.route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}`)

    expect(response.status).toBe(200)
    // A routine UI poll used to dispatch ERROR here, so a transient GitHub
    // failure moved the ticket to BLOCKED_ERROR: a read request bricked it.
    const after = getTicketByRef(ticket.id)
    expect(after?.status).toBe('WAITING_PR_REVIEW')
    expect(after?.errorMessage).toBeFalsy()
    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
    expect(refreshPullRequestReportMock).not.toHaveBeenCalled()
  })

  it.each(['merge', 'close-unmerged'] as const)('persists a refresh receipt when %s cannot read the pull request', async (action) => {
    const { ticket } = await createWaitingPrReviewTicket()
    const actualPhase = await vi.importActual<typeof import('../../workflow/phases/pullRequestPhase')>('../../workflow/phases/pullRequestPhase')
    recordPullRequestRefreshFailureMock.mockImplementation(actualPhase.recordPullRequestRefreshFailure)
    refreshPullRequestStateMock.mockRejectedValue(new Error('GitHub unavailable'))
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/${action}`, {
      method: 'POST',
      ...(action === 'close-unmerged' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
    })

    expect(response.status).toBe(502)
    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    const receipt = getLatestPhaseArtifact(ticket.id, 'git_recovery_receipt', 'WAITING_PR_REVIEW')
    expect(receipt).toBeDefined()
    expect(JSON.parse(receipt!.content)).toMatchObject({
      step: 'refresh_pull_request',
      error: 'GitHub unavailable',
      prNumber: 42,
      prUrl: null,
      prState: null,
    })
  })

  it('persists a refresh receipt when background waiting-ticket recovery cannot read the pull request', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const actualPhase = await vi.importActual<typeof import('../../workflow/phases/pullRequestPhase')>('../../workflow/phases/pullRequestPhase')
    recordPullRequestRefreshFailureMock.mockImplementation(actualPhase.recordPullRequestRefreshFailure)
    refreshPullRequestStateMock.mockRejectedValue(new Error('GitHub unavailable'))

    await expect(syncWaitingPullRequestTicket(ticket.id)).rejects.toThrow('GitHub unavailable')

    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    const receipt = getLatestPhaseArtifact(ticket.id, 'git_recovery_receipt', 'WAITING_PR_REVIEW')
    expect(receipt).toBeDefined()
    expect(JSON.parse(receipt!.content)).toMatchObject({
      step: 'refresh_pull_request',
      error: 'GitHub unavailable',
      prNumber: 42,
      prUrl: null,
      prState: null,
    })
  })

  it('writes no refresh receipt when a server stop killed the background read', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockImplementation(async () => {
      beginRuntimeShutdown()
      throw new Error('gh was killed')
    })
    try {
      await expect(syncWaitingPullRequestTicket(ticket.id)).rejects.toThrow()
    } finally {
      endRuntimeShutdown()
    }
    expect(refreshPullRequestStateMock).toHaveBeenCalled()
    expect(recordPullRequestRefreshFailureMock).not.toHaveBeenCalled()
  })

  it('keeps overlapping GETs read-only even when GitHub has merged the PR', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue({ state: 'merged' })
    const app = new Hono().route('/api', ticketRouter)
    const responses = await Promise.all([
      app.request(`/api/tickets/${ticket.id}`), app.request(`/api/tickets/${ticket.id}`),
    ])
    expect(responses.map(response => response.status)).toEqual([200, 200])
    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
    expect(refreshPullRequestReportMock).not.toHaveBeenCalled()
  })

  it('finalizes an external merge once without any GET or remote merge request', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue({ state: 'merged', number: 42, headRefOid: 'abc123def456' })
    await Promise.all([syncWaitingPullRequestTicket(ticket.id), syncWaitingPullRequestTicket(ticket.id)])
    expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
    expect(completeMergedPullRequestMock).toHaveBeenCalledWith(expect.objectContaining({ skipRemoteMerge: true }))
    expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV')
    expect(refreshPullRequestReportMock).not.toHaveBeenCalled()
  })

  it('restarts final testing when the poller finds an already-merged different head', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      state: 'merged',
      baseRefName: 'main',
      headRefName: ticket.branchName,
      headRefOid: 'merged-pr-head',
      mergeCommitSha: 'landed123',
    })
    reconcileEarlyMergedPullRequestMock.mockResolvedValueOnce('corrected')

    await syncWaitingPullRequestTicket(ticket.id)

    expect(reconcileEarlyMergedPullRequestMock).toHaveBeenCalledWith(expect.objectContaining({
      ticketId: ticket.id,
      candidateCommitSha: 'abc123def456',
    }))
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'EARLY_MERGE_CORRECTION_READY' })
    expect(getTicketByRef(ticket.id)?.status).toBe('RUNNING_FINAL_TEST')
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
  })

  it('replays a stored corrective candidate through the poller after artifacts were written before a crash', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const correctedCandidate = 'c'.repeat(40)
    const current = getTicketByRef(ticket.id)!
    const originalCandidate = current.runtime.candidateCommitSha
    insertPhaseArtifact(ticket.id, {
      phase: 'INTEGRATING_CHANGES',
      artifactType: 'integration_report',
      content: JSON.stringify({
        status: 'pending_revalidation',
        baseBranch: current.runtime.baseBranch,
        candidateCommitSha: correctedCandidate,
        mergeBase: 'remote-base123',
      }),
    })
    insertPhaseArtifact(ticket.id, {
      phase: 'WAITING_PR_REVIEW',
      artifactType: 'early_merge_recovery',
      content: JSON.stringify({
        status: 'corrected',
        recordedAt: '2026-01-01T00:00:00.000Z',
        reason: 'corrective_delta',
        baseBranch: current.runtime.baseBranch,
        headBranch: current.branchName,
        prNumber: 42,
        prUrl: 'https://github.com/test/repo/pull/42',
        candidateCommitSha: originalCandidate,
        correctedCandidateSha: correctedCandidate,
        candidateTreeSha: 'candidate-tree',
        prHeadSha: 'merged-pr-head',
        prHeadTreeSha: 'merged-tree',
        landedCommitSha: 'landed123',
        remoteBaseHead: 'remote-base123',
        recoveryWorktreePath: null,
        conflictPaths: [],
        message: 'Corrective candidate is ready for revalidation.',
      }),
    })
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      state: 'merged',
      baseRefName: current.runtime.baseBranch,
      headRefName: current.branchName,
      headRefOid: 'merged-pr-head',
      mergeCommitSha: 'landed123',
    })
    reconcileEarlyMergedPullRequestMock.mockResolvedValueOnce('corrected')

    await Promise.all([syncWaitingPullRequestTicket(ticket.id), syncWaitingPullRequestTicket(ticket.id)])

    expect(reconcileEarlyMergedPullRequestMock).toHaveBeenCalledOnce()
    expect(sendTicketEvent).toHaveBeenCalledExactlyOnceWith(ticket.id, { type: 'EARLY_MERGE_CORRECTION_READY' })
    expect(getTicketByRef(ticket.id)?.status).toBe('RUNNING_FINAL_TEST')
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
  })

  it('uses the current candidate authority when the saved PR report describes an older candidate', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const current = getTicketByRef(ticket.id)!
    const candidateCommitSha = 'd'.repeat(40)
    insertPhaseArtifact(ticket.id, {
      phase: 'INTEGRATING_CHANGES',
      artifactType: 'integration_report',
      content: JSON.stringify({
        status: 'passed',
        baseBranch: current.runtime.baseBranch,
        candidateCommitSha,
        mergeBase: 'remote-base123',
      }),
    })
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      state: 'merged',
      headRefOid: 'abc123def456',
      mergeCommitSha: 'landed123',
    })
    reconcileEarlyMergedPullRequestMock.mockResolvedValueOnce('corrected')

    await syncWaitingPullRequestTicket(ticket.id)

    expect(reconcileEarlyMergedPullRequestMock).toHaveBeenCalledWith(expect.objectContaining({ candidateCommitSha }))
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)?.status).toBe('RUNNING_FINAL_TEST')
  })

  it('blocks on recorded manual early-merge recovery and preserves its evidence', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const recovery = {
      status: 'manual_recovery_required',
      reason: 'conflict',
      recoveryWorktreePath: '/tmp/recovery',
      conflictPaths: ['src/example.ts'],
      message: 'The corrective patch conflicted. Resolve it in the recovery checkout, stage your changes, commit once, then retry Verify.',
    }
    const receipt = {
      step: 'early_merged_pull_request_recovery',
      branch: ticket.externalId,
      prNumber: 42,
      error: recovery.message,
    }
    reconcileEarlyMergedPullRequestMock.mockImplementationOnce(async () => {
      insertPhaseArtifact(ticket.id, {
        phase: 'WAITING_PR_REVIEW', artifactType: 'early_merge_recovery', content: JSON.stringify(recovery),
      })
      insertPhaseArtifact(ticket.id, {
        phase: 'WAITING_PR_REVIEW', artifactType: 'git_recovery_receipt', content: JSON.stringify(receipt),
      })
      throw new EarlyMergeRecoveryManualError({
        reason: 'conflict',
        message: recovery.message,
        recoveryWorktreePath: recovery.recoveryWorktreePath,
        conflictPaths: recovery.conflictPaths,
      })
    })
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      state: 'merged',
      headRefOid: 'merged-pr-head',
      mergeCommitSha: 'landed123',
    })

    await syncWaitingPullRequestTicket(ticket.id)

    expect(getTicketByRef(ticket.id)).toMatchObject({
      status: 'BLOCKED_ERROR',
      errorMessage: expect.stringContaining('stage your changes'),
    })
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, expect.objectContaining({
      type: 'ERROR',
      codes: ['EARLY_MERGE_RECOVERY_MANUAL'],
    }))
    expect(JSON.parse(getLatestPhaseArtifact(ticket.id, 'early_merge_recovery')!.content)).toMatchObject(recovery)
    expect(JSON.parse(getLatestPhaseArtifact(ticket.id, 'git_recovery_receipt', 'WAITING_PR_REVIEW')!.content)).toMatchObject(receipt)
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
  })

  it('leaves transient early-merge proof failures retryable', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      state: 'merged',
      headRefOid: 'merged-pr-head',
      mergeCommitSha: 'landed123',
    })
    reconcileEarlyMergedPullRequestMock
      .mockRejectedValueOnce(new Error('GitHub temporarily unavailable'))
      .mockResolvedValueOnce('corrected')

    await expect(syncWaitingPullRequestTicket(ticket.id)).rejects.toThrow('GitHub temporarily unavailable')

    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    expect(sendTicketEvent).not.toHaveBeenCalledWith(ticket.id, expect.objectContaining({ type: 'ERROR' }))
    await syncWaitingPullRequestTicket(ticket.id)
    expect(getTicketByRef(ticket.id)?.status).toBe('RUNNING_FINAL_TEST')
  })

  it('resumes a durable merge after interrupted event dispatch without contacting GitHub', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const current = getTicketByRef(ticket.id)!
    insertPhaseArtifact(ticket.id, {
      phase: 'WAITING_PR_REVIEW', artifactType: 'merge_report',
      content: JSON.stringify({
        status: 'passed', disposition: 'merged', prState: 'merged', prNumber: 42,
        baseBranch: current.runtime.baseBranch, headBranch: current.branchName,
        candidateCommitSha: current.runtime.candidateCommitSha, prHeadSha: current.runtime.candidateCommitSha,
        landedCommitSha: 'landed123',
        prUrl: 'https://github.com/test/repo/pull/42', message: 'Verified merge', remoteBaseHead: 'verified-base',
      }),
    })
    refreshPullRequestStateMock.mockRejectedValue(new Error('GitHub unavailable after restart'))
    await syncWaitingPullRequestTicket(ticket.id)
    expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV')
    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
    expect(refreshPullRequestReportMock).toHaveBeenCalledWith(ticket.id, expect.objectContaining({
      prNumber: 42, prState: 'merged', prHeadSha: current.runtime.candidateCommitSha, message: 'Verified merge',
      mergedAt: null, closedAt: null,
    }))
  })

  it('resumes an equivalent-tree merge checkpoint without contacting GitHub', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const current = getTicketByRef(ticket.id)!
    insertPhaseArtifact(ticket.id, {
      phase: 'WAITING_PR_REVIEW',
      artifactType: 'merge_report',
      content: JSON.stringify({
        status: 'passed', disposition: 'merged', prState: 'merged',
        baseBranch: current.runtime.baseBranch, headBranch: current.branchName,
        candidateCommitSha: current.runtime.candidateCommitSha, prHeadSha: 'equivalent-head',
        candidateTreeSha: 'same-tree', prHeadTreeSha: 'same-tree',
        prNumber: 42, prUrl: 'https://github.com/test/repo/pull/42',
        landedCommitSha: 'landed123', remoteBaseHead: 'verified-base', message: 'Equivalent candidate tree verified.',
      }),
    })
    refreshPullRequestStateMock.mockRejectedValue(new Error('GitHub should not be read during checkpoint recovery'))

    await syncWaitingPullRequestTicket(ticket.id)

    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
    expect(sendTicketEvent).toHaveBeenCalledExactlyOnceWith(ticket.id, { type: 'MERGE_COMPLETE' })
    expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV')
  })

  it('resumes a merge checkpoint when correction lineage is no longer available', async () => {
    const { ticket, repoDir } = await createWaitingPrReviewTicket()
    const correctionBranch = `${ticket.externalId}-correction-1`
    const report = readPullRequestReportMock()
    readPullRequestReportMock.mockReturnValue({ ...report, headBranch: correctionBranch })
    completeMergedPullRequestMock({ ticketId: ticket.id, headBranch: correctionBranch })
    const resolveHeadBranch = resolvePullRequestHeadBranchMock.getMockImplementation()!
    resolvePullRequestHeadBranchMock.mockImplementation(() => {
      throw new Error('Integration report not found')
    })
    try {
      await expect(completeTicketMerge(
        getTicketByRef(ticket.id)!, repoDir, readPullRequestReportMock(),
      )).resolves.toBe('merged')

      expect(resolvePullRequestHeadBranchMock).not.toHaveBeenCalled()
      expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'MERGE_COMPLETE' })
    } finally {
      resolvePullRequestHeadBranchMock.mockReset()
      resolvePullRequestHeadBranchMock.mockImplementation(resolveHeadBranch)
    }
  })

  it('resumes a durable close decision after interrupted event dispatch without contacting GitHub', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    insertClosedUnmergedCheckpoint(ticket.id)
    refreshPullRequestStateMock.mockRejectedValue(new Error('GitHub unavailable after restart'))

    await syncWaitingPullRequestTicket(ticket.id)

    expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV')
    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
    expect(refreshPullRequestReportMock).toHaveBeenCalledWith(ticket.id, expect.objectContaining({
      prNumber: 42,
      prState: 'open',
      prHeadSha: 'abc123def456',
    }))
  })

  it('resumes a close decision after the remote head changes before event dispatch is interrupted', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const actualPhase = await vi.importActual<typeof import('../../workflow/phases/pullRequestPhase')>('../../workflow/phases/pullRequestPhase')
    completeCloseUnmergedMock.mockImplementation(actualPhase.completeCloseUnmerged)
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      state: 'open',
      baseRefName: ticket.runtime.baseBranch,
      headRefName: getTicketByRef(ticket.id)?.branchName?.trim() || ticket.externalId,
      headRefOid: 'new-remote-head',
    })
    const dispatch = vi.mocked(sendTicketEvent).getMockImplementation()!
    vi.mocked(sendTicketEvent).mockImplementation(() => { throw new Error('Interrupted dispatch') })
    const app = new Hono().route('/api', ticketRouter)

    try {
      const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, { method: 'POST' })
      expect(response.status).toBe(500)
      const checkpoint = getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')
      expect(JSON.parse(checkpoint!.content)).toMatchObject({
        disposition: 'closed_unmerged',
        prNumber: 42,
        prHeadSha: 'new-remote-head',
      })
      // The committed close checkpoint is the newer observation; the projection
      // can still be old when the event dispatch is interrupted.
      expect(readPullRequestReportMock()).toMatchObject({ prHeadSha: 'abc123def456' })
    } finally {
      vi.mocked(sendTicketEvent).mockImplementation(dispatch)
    }

    refreshPullRequestStateMock.mockClear()
    await syncWaitingPullRequestTicket(ticket.id)

    expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV')
    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
    expect(refreshPullRequestReportMock).toHaveBeenCalledWith(ticket.id, expect.objectContaining({
      prNumber: 42,
      prHeadSha: 'new-remote-head',
    }))
  })

  it('rejects a closed-unmerged checkpoint that belongs to a different pull request', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const current = getTicketByRef(ticket.id)!
    insertClosedUnmergedCheckpoint(ticket.id, {
      prNumber: 43,
      prUrl: 'https://github.com/test/repo/pull/43',
      prHeadSha: 'stale-other-pr-head',
    })

    expect(hasClosedUnmergedReport(current)).toBe(false)
    await syncWaitingPullRequestTicket(ticket.id)

    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    expect(sendTicketEvent).not.toHaveBeenCalled()
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
  })

  it.each(['corrupt', 'unverified', 'different-candidate', 'missing-candidate', 'different-pr', 'unsafe-pr-number', 'different-head'])('rejects a %s merge checkpoint', async (kind) => {
    const { ticket } = await createWaitingPrReviewTicket()
    const current = getTicketByRef(ticket.id)!
    const report = {
      status: 'passed', disposition: 'merged', prState: 'merged',
      baseBranch: current.runtime.baseBranch, headBranch: current.branchName,
      candidateCommitSha: kind === 'missing-candidate' ? undefined : kind === 'different-candidate' ? 'stale-sha' : current.runtime.candidateCommitSha,
      prNumber: kind === 'different-pr' ? 43 : kind === 'unsafe-pr-number' ? Number.MAX_SAFE_INTEGER + 1 : 42,
      prHeadSha: kind === 'different-head' ? 'other-head' : current.runtime.candidateCommitSha,
      prUrl: 'https://github.com/test/repo/pull/42', message: 'Verified merge',
      landedCommitSha: 'landed123',
      remoteBaseHead: kind === 'unverified' ? null : 'verified-base',
    }
    insertPhaseArtifact(ticket.id, {
      phase: 'WAITING_PR_REVIEW', artifactType: 'merge_report',
      content: kind === 'corrupt' ? '{' : JSON.stringify(report),
    })
    expect(hasVerifiedMergeReport(current)).toBe(false)
  })

  it.each([['same-tree', true], ['different-tree', false]] as const)(
    'requires tree equality when merged and candidate commit IDs differ (%s)',
    async (treeCase, expected) => {
      const { ticket } = await createWaitingPrReviewTicket()
      const current = getTicketByRef(ticket.id)!
      insertPhaseArtifact(ticket.id, {
        phase: 'WAITING_PR_REVIEW', artifactType: 'merge_report',
        content: JSON.stringify({
          status: 'passed', disposition: 'merged', prState: 'merged',
          baseBranch: current.runtime.baseBranch, headBranch: current.branchName,
          candidateCommitSha: current.runtime.candidateCommitSha,
          prHeadSha: 'merged-head-sha',
          candidateTreeSha: 'candidate-tree-sha',
          prHeadTreeSha: treeCase === 'same-tree' ? 'candidate-tree-sha' : 'merged-head-tree-sha',
          prNumber: 42, prUrl: 'https://github.com/test/repo/pull/42',
          landedCommitSha: 'landed123', remoteBaseHead: 'verified-base', message: 'Verified merge',
        }),
      })
      expect(hasVerifiedMergeReport(current)).toBe(expected)
    },
  )

  it('requires independent candidate authority and keeps archived merge checkpoints out of recovery', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    ensureActivePhaseAttempt(ticket.id, 'WAITING_PR_REVIEW')
    completeMergedPullRequestMock({ ticketId: ticket.id })
    const current = getTicketByRef(ticket.id)!
    expect(hasVerifiedMergeReport(current)).toBe(true)
    expect(hasVerifiedMergeReport({ ...current, runtime: { ...current.runtime, candidateCommitSha: null } })).toBe(false)
    expect(hasVerifiedMergeReport({ ...current, runtime: { ...current.runtime, baseBranch: 'unknown' } })).toBe(false)
    archiveActivePhaseAttempts(ticket.id, ['WAITING_PR_REVIEW'], 'new_review')
    createFreshPhaseAttempts(ticket.id, ['WAITING_PR_REVIEW'])
    expect(hasVerifiedMergeReport(getTicketByRef(ticket.id)!)).toBe(false)
  })

  it.each(['cancel', 'close-unmerged'])('preserves a verified merge when %s arrives before event recovery', async (action) => {
    const { ticket } = await createWaitingPrReviewTicket()
    completeMergedPullRequestMock({ ticketId: ticket.id })
    const checkpoint = getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')!
    const app = new Hono().route('/api', ticketRouter)
    const response = await app.request(`/api/tickets/${ticket.id}/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action === 'cancel' ? { deleteTicket: true } : {}),
    })
    expect(response.status).toBe(409)
    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    expect(getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')?.id).toBe(checkpoint.id)
    expect(completeCloseUnmergedMock).not.toHaveBeenCalled()
    expect(sendTicketEvent).not.toHaveBeenCalled()
  })

  it.each(['cancel', 'close-unmerged'])('allows completion during a slow %s body and checks the new state afterwards', async (action) => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue({ state: 'merged', number: 42, headRefOid: 'abc123def456' })
    let bodyStarted!: () => void
    const readingBody = new Promise<void>((resolve) => { bodyStarted = resolve })
    const app = new Hono()
    app.use('*', async (c, next) => {
      const readText = c.req.text.bind(c.req)
      c.req.text = () => { bodyStarted(); return readText() }
      await next()
    })
    app.route('/api', ticketRouter)
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a TCP test server')
    const pending = request({
      hostname: '127.0.0.1', port: address.port,
      path: `/api/tickets/${ticket.id}/${action}`, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
    })
    const response = once(pending, 'response')
    let completion: Promise<void> | undefined
    try {
      pending.flushHeaders()
      await readingBody
      completion = syncWaitingPullRequestTicket(ticket.id)
      await vi.waitFor(() => expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV'))
      pending.end('{}')
      const [result] = await response
      expect(result.statusCode).toBe(409)
      result.resume()
      expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
      expect(completeCloseUnmergedMock).not.toHaveBeenCalled()
      expect(sendTicketEvent).not.toHaveBeenCalledWith(ticket.id, { type: 'CANCEL' })
    } finally {
      if (!pending.writableEnded) pending.end('{}')
      const [result] = await response
      result.resume()
      await completion
      if ('closeAllConnections' in server) server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  it.each(['dispatch', 'post-commit refresh'])('keeps a verified merge retryable after %s fails', async (failure) => {
    const { ticket } = await createWaitingPrReviewTicket()
    if (failure === 'dispatch') {
      vi.mocked(sendTicketEvent).mockImplementationOnce(() => { throw new Error('dispatch unavailable') })
    } else {
      const complete = completeMergedPullRequestMock.getMockImplementation()!
      completeMergedPullRequestMock.mockImplementationOnce((input) => {
        complete(input)
        throw new Error('PR projection unavailable after commit')
      })
    }
    const app = new Hono().route('/api', ticketRouter)
    const failed = await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })
    expect(failed.status).toBe(500)
    expect(await failed.json()).toMatchObject({ error: expect.stringContaining('merge is verified') })
    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    expect(vi.mocked(sendTicketEvent).mock.calls.every(([, event]) => event.type !== 'ERROR')).toBe(true)
    const checkpoint = getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')!
    expect((await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })).status).toBe(200)
    expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV')
    expect(getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')?.id).toBe(checkpoint.id)
    expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
  })

  it('keeps recovery pending when repairing the PR report fails', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    completeMergedPullRequestMock({ ticketId: ticket.id })
    refreshPullRequestReportMock.mockImplementationOnce(() => { throw new Error('PR report is unavailable') })
    await expect(syncWaitingPullRequestTicket(ticket.id)).rejects.toThrow('PR report is unavailable')
    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    expect(sendTicketEvent).not.toHaveBeenCalled()
    await syncWaitingPullRequestTicket(ticket.id)
    expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV')
    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
  })

  it('discards remote observations after the attached project root changes', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    let finishRefresh!: (value: unknown) => void
    refreshPullRequestStateMock.mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve }))
    const background = syncWaitingPullRequestTicket(ticket.id)
    await vi.waitFor(() => expect(refreshPullRequestStateMock).toHaveBeenCalledOnce())
    const getContext = ticketStorage.getTicketContext
    const moved = vi.spyOn(ticketStorage, 'getTicketContext').mockImplementation((ref) => {
      const context = getContext(ref)
      return context ? { ...context, projectRoot: `${context.projectRoot}-moved` } : undefined
    })
    try {
      finishRefresh({ state: 'merged', number: 42 })
      await background
      expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
      expect(refreshPullRequestReportMock).not.toHaveBeenCalled()
    } finally {
      moved.mockRestore()
    }
  })

  it('does not hold Close behind a remote read or complete from its stale result', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    let finishRefresh!: (value: unknown) => void
    refreshPullRequestStateMock.mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve }))
    const background = syncWaitingPullRequestTicket(ticket.id)
    await vi.waitFor(() => expect(refreshPullRequestStateMock).toHaveBeenCalledOnce())
    const app = new Hono().route('/api', ticketRouter)
    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, { method: 'POST' })
    expect(response.status).toBe(200)
    expect(completeCloseUnmergedMock).toHaveBeenCalledOnce()
    finishRefresh({ state: 'merged', number: 42 })
    await background
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
  })

  it('refreshes open PR metadata without initiating a merge', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue({ state: 'open', number: 42, headRefOid: 'new-head' })
    await syncWaitingPullRequestTicket(ticket.id)
    expect(refreshPullRequestReportMock).toHaveBeenCalledWith(ticket.id, expect.objectContaining({ prState: 'open', prHeadSha: 'new-head' }))
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
  })

  it('retries failed background completion without blocking the ticket', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue({ state: 'merged', number: 42, headRefOid: 'abc123def456' })
    completeMergedPullRequestMock.mockRejectedValueOnce(new Error('GitHub temporarily unavailable'))
    await expect(syncWaitingPullRequestTicket(ticket.id)).rejects.toThrow('GitHub temporarily unavailable')
    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    await syncWaitingPullRequestTicket(ticket.id)
    expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV')
  })

  it('serializes a background completion with the Merge action', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    let finishCompletion!: () => void
    const complete = completeMergedPullRequestMock.getMockImplementation()!
    completeMergedPullRequestMock.mockImplementationOnce(async (input) => {
      await new Promise<void>(resolve => { finishCompletion = resolve })
      return complete(input)
    })
    refreshPullRequestStateMock.mockResolvedValue({ state: 'merged', number: 42, headRefOid: 'abc123def456' })
    const background = syncWaitingPullRequestTicket(ticket.id)
    await vi.waitFor(() => expect(completeMergedPullRequestMock).toHaveBeenCalledOnce())
    const app = new Hono().route('/api', ticketRouter)
    const response = app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })
    finishCompletion()
    await background
    expect((await response).status).toBe(200)
    expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
    expect(getTicketByRef(ticket.id)?.status).toBe('CLEANING_ENV')
  })

  it('serializes overlapping Merge actions', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono().route('/api', ticketRouter)
    const responses = await Promise.all([
      app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' }),
      app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' }),
    ])
    expect(responses.map(response => response.status).sort()).toEqual([200, 200])
    expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
  })

  it('merges the pull request and advances to cleanup', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono()
    app.route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })

    expect(response.status).toBe(200)
    const payload = await response.json() as { status?: string; message?: string }
    expect(payload).toMatchObject({
      status: 'CLEANING_ENV',
      message: 'Merge complete',
    })
    expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
  })

  it('reports corrective revalidation when merge completion resumes ticket work', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      state: 'merged',
      headRefOid: 'merged-pr-head',
      mergeCommitSha: 'landed123',
    })
    reconcileEarlyMergedPullRequestMock.mockResolvedValueOnce('corrected')
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      status: 'RUNNING_FINAL_TEST',
      message: 'Final tests will run again for the corrected candidate.',
    })
    expect(reconcileEarlyMergedPullRequestMock).toHaveBeenCalledWith(expect.objectContaining({
      candidateCommitSha: 'abc123def456',
      pr: expect.objectContaining({ headRefOid: 'merged-pr-head' }),
    }))
  })

  it('rechecks a merge proof when the latest candidate is missing', async () => {
    const { ticket, repoDir } = await createWaitingPrReviewTicket()
    const missingCandidate = { ...ticket, runtime: { ...ticket.runtime, candidateCommitSha: null } }

    await expect(completeTicketMerge(missingCandidate, repoDir, readPullRequestReportMock(), false, makeObservedMergedPullRequest(ticket.branchName ?? ticket.externalId)))
      .rejects.toThrow('no candidate commit is recorded')
    expect(reconcileEarlyMergedPullRequestMock).not.toHaveBeenCalled()
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
  })

  it('reports manual merge recovery with the same code and metadata as the poller', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const recovery = {
      reason: 'conflict' as const,
      message: 'The corrective patch conflicted; resolve the recovery checkout manually.',
      recoveryWorktreePath: '/tmp/recovery',
      conflictPaths: ['src/example.ts'],
    }
    refreshPullRequestStateMock.mockResolvedValue(makeObservedMergedPullRequest(ticket.branchName ?? ticket.externalId))
    reconcileEarlyMergedPullRequestMock.mockRejectedValueOnce(new EarlyMergeRecoveryManualError(recovery))
    const log = vi.spyOn(routeUtils, 'emitRoutePhaseLog')
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(getTicketByRef(ticket.id)?.status).toBe('BLOCKED_ERROR')
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, expect.objectContaining({
      type: 'ERROR',
      codes: ['EARLY_MERGE_RECOVERY_MANUAL'],
      message: expect.stringContaining('requires manual recovery'),
    }))
    expect(log).toHaveBeenCalledWith(ticket.id, 'WAITING_PR_REVIEW', 'error', expect.stringContaining(recovery.message), {
      recoveryReason: recovery.reason,
      recoveryWorktreePath: recovery.recoveryWorktreePath,
      conflictPaths: recovery.conflictPaths,
    })
    log.mockRestore()
  })

  it('keeps transient early-merge failures retryable from the Merge action', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue(makeObservedMergedPullRequest(ticket.branchName ?? ticket.externalId))
    reconcileEarlyMergedPullRequestMock
      .mockRejectedValueOnce(new Error('GitHub temporarily unavailable'))
      .mockResolvedValueOnce('corrected')
    const app = new Hono().route('/api', ticketRouter)

    const first = await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })

    expect(first.status).toBe(502)
    expect(await first.json()).toMatchObject({
      error: expect.stringContaining('remains available to retry'),
    })
    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    expect(sendTicketEvent).not.toHaveBeenCalledWith(ticket.id, expect.objectContaining({ type: 'ERROR' }))

    const retry = await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })

    expect(retry.status).toBe(200)
    expect(getTicketByRef(ticket.id)?.status).toBe('RUNNING_FINAL_TEST')
    expect(sendTicketEvent).toHaveBeenCalledWith(ticket.id, { type: 'EARLY_MERGE_CORRECTION_READY' })
  })

  it('continues from a merged PR that no longer describes the current candidate', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue(makeObservedMergedPullRequest(ticket.branchName ?? ticket.externalId))
    reconcileEarlyMergedPullRequestMock.mockResolvedValueOnce('skip')
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      status: 'RUNNING_FINAL_TEST',
      message: expect.stringContaining('before a new pull request is created'),
    })
    expect(reconcileEarlyMergedPullRequestMock).toHaveBeenCalledOnce()
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
  })

  it.each(['CLEANING_ENV', 'COMPLETED'])('returns recorded Merge success from %s without remote work', async (status) => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono().route('/api', ticketRouter)
    expect((await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })).status).toBe(200)
    patchTicket(ticket.id, { status })
    const response = await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status, message: 'Merge complete' })
    expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
  })

  it.each(['CANCELED', 'BLOCKED_ERROR', 'DRAFT'])('rejects a repeated Merge from %s even with a verified report', async (status) => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono().route('/api', ticketRouter)
    await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })
    patchTicket(ticket.id, { status })
    expect((await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })).status).toBe(409)
    expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
  })

  it.each(['CLEANING_ENV', 'COMPLETED'])('rejects Merge from %s without matching verified completion', async (status) => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono().route('/api', ticketRouter)
    patchTicket(ticket.id, { status })
    expect((await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })).status).toBe(409)
    completeMergedPullRequestMock({ ticketId: ticket.id })
    const report = JSON.parse(getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')!.content)
    for (const invalid of [{ ...report, disposition: 'closed_unmerged' }, { ...report, candidateCommitSha: 'other-candidate' }]) {
      insertPhaseArtifact(ticket.id, { phase: 'WAITING_PR_REVIEW', artifactType: 'merge_report', content: JSON.stringify(invalid) })
      expect((await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })).status).toBe(409)
    }
    expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
  })

  it('finishes without merge and advances to cleanup', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono()
    app.route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, { method: 'POST' })

    expect(response.status).toBe(200)
    const payload = await response.json() as { status?: string; message?: string }
    expect(payload).toMatchObject({
      status: 'CLEANING_ENV',
      message: 'Finished without merge',
    })
    expect(completeCloseUnmergedMock).toHaveBeenCalledOnce()
  })

  it('uses the stored corrective head branch for merge completion', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const correctionBranch = 'looptroop/early-merge/pr-41-123456789abc'
    readPullRequestReportMock.mockReturnValue({
      ...readPullRequestReportMock(),
      headBranch: correctionBranch,
    })
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      state: 'open',
      baseRefName: 'main',
      headRefName: correctionBranch,
      headRefOid: 'abc123def456',
      mergeCommitSha: null,
    })

    const response = await new Hono().route('/api', ticketRouter).request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(completeMergedPullRequestMock).toHaveBeenCalledWith(expect.objectContaining({ headBranch: correctionBranch }))
    expect(JSON.parse(getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')!.content).headBranch)
      .toBe(correctionBranch)
  })

  it('records close-without-merge against the stored corrective head branch', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const correctionBranch = 'looptroop/early-merge/pr-41-123456789abc'
    readPullRequestReportMock.mockReturnValue({
      ...readPullRequestReportMock(),
      headBranch: correctionBranch,
    })
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      state: 'open',
      baseRefName: 'main',
      headRefName: correctionBranch,
      headRefOid: 'abc123def456',
      mergeCommitSha: null,
    })

    const response = await new Hono().route('/api', ticketRouter).request(`/api/tickets/${ticket.id}/close-unmerged`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })

    expect(response.status).toBe(200)
    expect(completeCloseUnmergedMock).toHaveBeenCalledWith(expect.objectContaining({ headBranch: correctionBranch }))
  })

  it('rejects close when the active pull request has no matching correction proof', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    resolvePullRequestHeadBranchMock.mockImplementationOnce(() => { throw new Error('invalid correction proof') })
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: 'The active pull request does not match the ticket or its recorded corrective recovery.',
      details: 'invalid correction proof',
    })
    expect(completeCloseUnmergedMock).not.toHaveBeenCalled()
  })

  it('rejects close when the observed pull request head no longer matches its recovery', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValueOnce({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      state: 'open',
      baseRefName: 'main',
      headRefName: 'unexpected-head',
      headRefOid: 'changed-head',
      mergeCommitSha: null,
    })
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'The pull request changed while it was being verified. Reload and try again.',
    })
    expect(completeCloseUnmergedMock).not.toHaveBeenCalled()
  })

  it('rejects malformed close-unmerged JSON before checking the pull request', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Close request body must be valid JSON' })
    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
    expect(completeCloseUnmergedMock).not.toHaveBeenCalled()
  })

  it('refuses to finish without merge when the pull request report is missing', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    readPullRequestReportMock.mockReturnValue(null)
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('Pull request report not found') })
    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
    expect(completeCloseUnmergedMock).not.toHaveBeenCalled()
  })

  it('refuses a close decision when the pull request changes during remote verification', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const report = readPullRequestReportMock()
    refreshPullRequestStateMock.mockImplementationOnce(async () => {
      readPullRequestReportMock.mockReturnValue({ ...report, prNumber: 43 })
      return {
        number: 42,
        url: 'https://github.com/test/repo/pull/42',
        state: 'draft',
      }
    })
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'The pull request changed while it was being verified. Reload and try again.' })
    expect(refreshPullRequestStateMock).toHaveBeenCalledOnce()
    expect(completeCloseUnmergedMock).not.toHaveBeenCalled()
  })

  it('refuses Merge, Close, and Cancel when a closed-unmerged checkpoint is already recorded', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    insertClosedUnmergedCheckpoint(ticket.id)
    const app = new Hono().route('/api', ticketRouter)

    expect((await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })).status).toBe(409)
    expect((await app.request(`/api/tickets/${ticket.id}/close-unmerged`, { method: 'POST' })).status).toBe(409)
    expect((await app.request(`/api/tickets/${ticket.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).status).toBe(409)
    expect(refreshPullRequestStateMock).not.toHaveBeenCalled()
    expect(completeMergedPullRequestMock).not.toHaveBeenCalled()
    expect(completeCloseUnmergedMock).not.toHaveBeenCalled()
  })

  it('refuses Close when the refreshed pull request is already merged', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    refreshPullRequestStateMock.mockResolvedValue({
      number: 42,
      url: 'https://github.com/test/repo/pull/42',
      title: 'TEST-1: PR review',
      body: '## Summary\n- test',
      state: 'merged',
      baseRefName: 'main',
      headRefName: 'TEST-1',
      headRefOid: 'abc123def456',
      mergeCommitSha: 'landed123',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:05:00.000Z',
      mergedAt: '2026-01-01T00:05:00.000Z',
      closedAt: '2026-01-01T00:05:00.000Z',
    })
    const app = new Hono().route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, { method: 'POST' })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('already merged') })
    expect(refreshPullRequestReportMock).toHaveBeenCalledWith(ticket.id, expect.objectContaining({
      prState: 'merged',
      prHeadSha: 'abc123def456',
      mergedAt: '2026-01-01T00:05:00.000Z',
    }))
    expect(completeCloseUnmergedMock).not.toHaveBeenCalled()
    expect(getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')).toBeUndefined()
  })

  it('keeps /verify as an alias for merge during the transition', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono()
    app.route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/verify`, { method: 'POST' })

    expect(response.status).toBe(200)
    const payload = await response.json() as { status?: string; message?: string }
    expect(payload).toMatchObject({
      status: 'CLEANING_ENV',
      message: 'Merge complete',
    })
    expect(completeMergedPullRequestMock).toHaveBeenCalledOnce()
  })

  it('keeps an unclassified merge verification failure retryable', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono()
    app.route('/api', ticketRouter)
    completeMergedPullRequestMock.mockImplementationOnce(() => {
      throw new Error('Remote origin/main does not contain commit abc123def456')
    })

    const response = await app.request(`/api/tickets/${ticket.id}/merge`, { method: 'POST' })

    expect(response.status).toBe(502)
    const payload = await response.json() as { status?: string; message?: string }
    expect(payload).toMatchObject({
      error: expect.stringContaining('remains available to retry'),
    })
    expect(getTicketByRef(ticket.id)?.status).toBe('WAITING_PR_REVIEW')
    expect(getTicketByRef(ticket.id)?.errorMessage).toBeNull()
  })

  it('persists a close-unmerged merge report artifact', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono()
    app.route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, { method: 'POST' })

    expect(response.status).toBe(200)
    const artifact = getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')
    expect(artifact).toBeDefined()
    const report = JSON.parse(artifact!.content) as { disposition?: string }
    expect(report.disposition).toBe('closed_unmerged')
  })

  it('records why the branch was finished without merging', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono()
    app.route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Superseded by a smaller change on another branch.' }),
    })

    expect(response.status).toBe(200)

    const artifact = getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')
    const report = JSON.parse(artifact!.content) as { closeReason?: string | null }
    expect(report.closeReason).toBe('Superseded by a smaller change on another branch.')

    const events = listSkipEvents(ticket.id)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      surface: 'close_unmerged',
      phase: 'WAITING_PR_REVIEW',
      reason: 'Superseded by a smaller change on another branch.',
    })
  })

  it('rejects an unknown field on the close request', async () => {
    const { ticket } = await createWaitingPrReviewTicket()
    const app = new Hono()
    app.route('/api', ticketRouter)

    const response = await app.request(`/api/tickets/${ticket.id}/close-unmerged`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // A close reason is not a retry note and must not be accepted as one.
      body: JSON.stringify({ note: 'Superseded.' }),
    })

    expect(response.status).toBe(400)
  })
})
