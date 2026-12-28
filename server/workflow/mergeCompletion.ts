import { isRecord } from '@shared/typeGuards'
import { ensureActorForTicket, sendTicketEvent } from '../machines/persistence'
import { withCommandLoggingAsync } from '../log/commandLogger'
import { throwIfRuntimeStopping } from './phases/state'
import { emitRoutePhaseLog } from '../routes/ticketHandlers/routeUtils'
import { getLatestPhaseArtifact, getTicketByRef, getTicketContext, getTicketPaths, isDisplayOnlyMockTicket, type PublicTicket } from '../storage/tickets'
import {
  buildObservedPullRequestReport,
  completeMergedPullRequest,
  recordPullRequestRefreshFailure,
  readPullRequestReport,
  reconcileEarlyMergedPullRequest,
  refreshPullRequestReport,
  refreshPullRequestState,
  resolvePullRequestHeadBranch,
  type PullRequestReport,
} from './phases/pullRequestPhase'
import type { PullRequestInfo, PullRequestState } from '../git/github'
import { EarlyMergeRecoveryManualError } from '../git/earlyMergedPullRequestRecovery'
import { deriveSkipActionId, formatSkipReceiptLogLines, writeSkipReceipts } from './skipReceipts'

const pending = new Map<string, Promise<unknown>>()

/** Non-reentrant, process-local lock for one daemon; callers must not acquire it twice. */
export async function withTicketMergeLock<T>(ticketId: string, operation: () => Promise<T>): Promise<T> {
  const key = getTicketByRef(ticketId)?.id ?? ticketId
  const previous = pending.get(key)
  const current = (previous ?? Promise.resolve()).catch(() => undefined).then(operation)
  pending.set(key, current)
  try {
    return await current
  } finally {
    if (pending.get(key) === current) pending.delete(key)
  }
}

/** A successful report for the current attempt is the checkpoint before the workflow event. */
function readVerifiedMergeReport(ticket: PublicTicket) {
  const artifact = getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')
  const prReport = readPullRequestReport(ticket.id)
  if (!artifact || !prReport) return null
  try {
    const report: unknown = JSON.parse(artifact.content)
    const baseTreeProof = isRecord(report)
      && (report.proofKind === 'already_landed' || report.proofKind === 'manual_resolution_no_change')
    if (!isRecord(report)
      || report.status !== 'passed' || report.disposition !== 'merged' || report.prState !== 'merged'
      || typeof report.baseBranch !== 'string' || report.baseBranch.length === 0
      || report.baseBranch !== ticket.runtime.baseBranch
      || typeof report.headBranch !== 'string' || report.headBranch.length === 0
      || report.headBranch !== prReport.headBranch
      || typeof report.candidateCommitSha !== 'string' || report.candidateCommitSha.length === 0
      || report.candidateCommitSha !== ticket.runtime.candidateCommitSha
      || typeof report.prHeadSha !== 'string' || report.prHeadSha.length === 0
      || (report.prHeadSha !== report.candidateCommitSha
        && (baseTreeProof
          ? typeof report.candidateTreeSha !== 'string' || report.candidateTreeSha.length === 0
            || typeof report.prHeadTreeSha !== 'string' || report.prHeadTreeSha.length === 0
            || report.candidateTreeSha === report.prHeadTreeSha
            || typeof report.remoteBaseHead !== 'string' || report.remoteBaseHead.length === 0
            || typeof report.remoteBaseTreeSha !== 'string' || report.remoteBaseTreeSha.length === 0
          : (report.proofKind !== undefined && report.proofKind !== 'tree_equivalent')
            || typeof report.candidateTreeSha !== 'string' || report.candidateTreeSha.length === 0
            || report.candidateTreeSha !== report.prHeadTreeSha))
      || (baseTreeProof && report.prHeadSha === report.candidateCommitSha)
      || typeof report.prNumber !== 'number' || !Number.isSafeInteger(report.prNumber) || report.prNumber <= 0
      || report.prNumber !== prReport.prNumber
      || (report.prUrl !== null && typeof report.prUrl !== 'string')
      || typeof report.message !== 'string'
      || typeof report.landedCommitSha !== 'string' || report.landedCommitSha.length === 0
      || typeof report.remoteBaseHead !== 'string' || report.remoteBaseHead.length === 0) return null
    return {
      prNumber: report.prNumber, prUrl: report.prUrl, prState: 'merged' as const,
      candidateCommitSha: report.candidateCommitSha, prHeadSha: report.prHeadSha,
      message: report.message, remoteBaseHead: report.remoteBaseHead,
    }
  } catch {
    return null
  }
}

/** A committed close decision for the current pull request is a recovery checkpoint. */
function readClosedUnmergedReport(ticket: PublicTicket) {
  const artifact = getLatestPhaseArtifact(ticket.id, 'merge_report', 'WAITING_PR_REVIEW')
  const prReport = readPullRequestReport(ticket.id)
  if (!artifact || !prReport) return null
  try {
    const report: unknown = JSON.parse(artifact.content)
    const prState = isRecord(report) && (report.prState === null
      || report.prState === 'draft'
      || report.prState === 'open'
      || report.prState === 'closed'
      || report.prState === 'merged')
      ? report.prState as PullRequestState | null
      : undefined
    const prHeadSha = isRecord(report) && (report.prHeadSha === null || typeof report.prHeadSha === 'string')
      ? report.prHeadSha as string | null
      : undefined
    const closeReason = isRecord(report) && (report.closeReason === null || typeof report.closeReason === 'string')
      ? report.closeReason as string | null
      : null
    const prUrl = isRecord(report) && (report.prUrl === null || typeof report.prUrl === 'string')
      ? report.prUrl as string | null
      : undefined
    if (!isRecord(report)
      || report.status !== 'passed' || report.disposition !== 'closed_unmerged'
      || report.prState === 'merged'
      || prState === undefined
      || prHeadSha === undefined
      || typeof report.baseBranch !== 'string' || report.baseBranch !== ticket.runtime.baseBranch
      || typeof report.headBranch !== 'string' || report.headBranch.length === 0
      || report.headBranch !== prReport.headBranch
      || typeof report.candidateCommitSha !== 'string' || report.candidateCommitSha.length === 0
      || report.candidateCommitSha !== ticket.runtime.candidateCommitSha
      || typeof report.prNumber !== 'number' || !Number.isSafeInteger(report.prNumber) || report.prNumber <= 0
      || report.prNumber !== prReport.prNumber
      || prUrl === undefined
      || (prReport.prUrl !== null && prUrl !== prReport.prUrl)
      || typeof report.message !== 'string') return null
    return {
      prNumber: report.prNumber,
      prUrl,
      prState,
      prHeadSha,
      message: report.message,
      closeReason,
      closedBy: report.closedBy === 'system' ? 'system' as const : 'user' as const,
    }
  } catch {
    return null
  }
}

export function hasVerifiedMergeReport(ticket: PublicTicket): boolean {
  return readVerifiedMergeReport(ticket) !== null
}

export function hasClosedUnmergedReport(ticket: PublicTicket): boolean {
  return readClosedUnmergedReport(ticket) !== null
}

function resumeVerifiedMerge(ticket: PublicTicket): boolean {
  const report = readVerifiedMergeReport(ticket)
  if (!report) return false
  const prReport = readPullRequestReport(ticket.id)!
  // A crash can leave the PR projection behind the committed verification report.
  // Keep its timestamps: the checkpoint records verification, not GitHub's merge time.
  refreshPullRequestReport(ticket.id, {
    ...prReport,
    prNumber: report.prNumber, prUrl: report.prUrl, prState: report.prState,
    prHeadSha: report.prHeadSha, message: report.message,
  })
  ensureActorForTicket(ticket.id)
  emitRoutePhaseLog(ticket.id, 'WAITING_PR_REVIEW', 'info', 'Resuming completion of the verified pull request merge.', {
    prNumber: report.prNumber, prUrl: report.prUrl, prState: report.prState, remoteBaseHead: report.remoteBaseHead,
  })
  sendTicketEvent(ticket.id, { type: 'MERGE_COMPLETE' })
  return true
}

function resumeClosedUnmerged(ticket: PublicTicket): boolean {
  const report = readClosedUnmergedReport(ticket)
  if (!report) return false
  const prReport = readPullRequestReport(ticket.id)!
  refreshPullRequestReport(ticket.id, {
    ...prReport,
    prNumber: report.prNumber,
    prUrl: report.prUrl,
    prState: report.prState,
    prHeadSha: report.prHeadSha,
    message: report.message,
  })
  const closeReceipts = writeSkipReceipts({
    ticketId: ticket.id,
    surface: 'close_unmerged',
    itemType: 'ticket',
    skippedBy: report.closedBy,
    phase: 'WAITING_PR_REVIEW',
    ticketStatusBefore: 'WAITING_PR_REVIEW',
    actionId: deriveSkipActionId('close_unmerged', [ticket.id, report.closeReason ?? null]),
    items: [{ itemId: null, reason: report.closeReason ?? null }],
  })
  for (const line of formatSkipReceiptLogLines(closeReceipts)) {
    emitRoutePhaseLog(ticket.id, 'WAITING_PR_REVIEW', 'info', line)
  }
  ensureActorForTicket(ticket.id)
  emitRoutePhaseLog(ticket.id, 'WAITING_PR_REVIEW', 'info', 'Resuming completion of the recorded pull request close decision.', {
    disposition: 'closed_unmerged',
    prNumber: report.prNumber,
    prUrl: report.prUrl,
    prState: report.prState,
  })
  sendTicketEvent(ticket.id, { type: 'CLOSE_UNMERGED_COMPLETE' })
  return true
}

/** Called under the ticket lock by both the Merge action and background detection. */
export async function completeTicketMerge(
  ticket: PublicTicket,
  projectRoot: string,
  prReport: PullRequestReport,
  skipRemoteMerge = false,
  observedPullRequest?: PullRequestInfo,
): Promise<'merged' | 'already_landed' | 'corrected' | 'skipped'> {
  const ticketId = ticket.id
  const phase = 'WAITING_PR_REVIEW'
  const ticketBranch = ticket.branchName?.trim() || ticket.externalId
  if (resumeVerifiedMerge(ticket)) return 'merged'
  if (hasClosedUnmergedReport(ticket)) {
    throw new Error('A close-without-merge decision is already recorded for this pull request.')
  }
  const activeHeadBranch = resolvePullRequestHeadBranch(ticketId, ticketBranch, prReport)
  if (observedPullRequest?.state === 'merged' && !ticket.runtime.candidateCommitSha) {
    throw new Error(`Cannot verify merged pull request #${observedPullRequest.number} because no candidate commit is recorded.`)
  }
  if (observedPullRequest?.state === 'merged'
    && (!ticket.runtime.candidateCommitSha || observedPullRequest.headRefOid !== ticket.runtime.candidateCommitSha)) {
    const candidateCommitSha = ticket.runtime.candidateCommitSha ?? ''
    const ticketPaths = getTicketPaths(ticketId)
    if (!ticketPaths) throw new Error('Waiting pull request ticket is missing its workspace paths.')
    const result = await reconcileEarlyMergedPullRequest({
      ticketId,
      phase,
      projectPath: projectRoot,
      worktreePath: ticketPaths.worktreePath,
      externalId: ticket.externalId,
      baseBranch: ticket.runtime.baseBranch,
      headBranch: activeHeadBranch,
      ticketBranch,
      candidateCommitSha,
      pr: observedPullRequest,
    })
    if (result === 'equivalent' || result === 'already_landed') {
      ensureActorForTicket(ticketId)
      sendTicketEvent(ticketId, { type: 'MERGE_COMPLETE' })
      return result === 'already_landed' ? 'already_landed' : 'merged'
    }
    if (result === 'corrected') {
      ensureActorForTicket(ticketId)
      sendTicketEvent(ticketId, { type: 'EARLY_MERGE_CORRECTION_READY' })
      return 'corrected'
    }
    if (result === 'skip') {
      ensureActorForTicket(ticketId)
      sendTicketEvent(ticketId, { type: 'EARLY_MERGE_CORRECTION_READY' })
      return 'skipped'
    }
  }
  const mergeReport = await withCommandLoggingAsync(
    ticketId,
    ticket.externalId,
    phase,
    () => completeMergedPullRequest({
      ticketId,
      externalId: ticket.externalId,
      projectPath: projectRoot,
      baseBranch: ticket.runtime.baseBranch,
      headBranch: activeHeadBranch,
      candidateCommitSha: ticket.runtime.candidateCommitSha,
      prReport,
      skipRemoteMerge,
      observedPullRequest,
    }),
    (cmdPhase, type, content) => emitRoutePhaseLog(ticketId, cmdPhase, type, content),
  )
  const current = getTicketByRef(ticketId)
  if (!current) return 'merged'
  if (current.status !== phase) {
    emitRoutePhaseLog(ticketId, phase, 'info', `Pull request merge verified; ticket already moved to ${current.status}.`)
    return 'merged'
  }
  ensureActorForTicket(ticketId)
  emitRoutePhaseLog(ticketId, phase, 'info', mergeReport.message, {
    prNumber: mergeReport.prNumber,
    prUrl: mergeReport.prUrl,
    prState: mergeReport.prState,
    localBaseHead: mergeReport.localBaseHead,
    remoteBaseHead: mergeReport.remoteBaseHead,
  })
  sendTicketEvent(ticketId, { type: 'MERGE_COMPLETE' })
  return 'merged'
}

export async function syncWaitingPullRequestTicket(ticketId: string): Promise<void> {
  // Recover a committed result before contacting GitHub, including while it is unavailable.
  const input = await withTicketMergeLock(ticketId, async () => {
    const ticket = getTicketByRef(ticketId)
    if (!ticket || ticket.status !== 'WAITING_PR_REVIEW' || isDisplayOnlyMockTicket(ticket)) return null
    if (resumeVerifiedMerge(ticket)) return null
    if (resumeClosedUnmerged(ticket)) return null
    const context = getTicketContext(ticketId)
    const report = readPullRequestReport(ticketId)
    if (!context || !report) throw new Error('Waiting pull request ticket is missing its workspace or pull request report.')
    return { ticket, report, projectRoot: context.projectRoot }
  })
  if (!input) return
  // Remote reads do not hold up Cancel or Close. Revalidate before any write.
  let pr
  try {
    pr = await refreshPullRequestState(
      input.projectRoot,
      input.report.prNumber,
    )
  } catch (error) {
    throwIfRuntimeStopping(ticketId)
    recordPullRequestRefreshFailure({
      ticketId,
      projectPath: input.projectRoot,
      baseBranch: input.ticket.runtime.baseBranch,
      headBranch: input.report.headBranch,
      candidateCommitSha: input.ticket.runtime.candidateCommitSha,
      prNumber: input.report.prNumber,
      error,
    })
    throw error
  }
  await withTicketMergeLock(ticketId, async () => {
    const ticket = getTicketByRef(ticketId)
    if (!ticket || ticket.status !== 'WAITING_PR_REVIEW' || isDisplayOnlyMockTicket(ticket)) return
    if (resumeVerifiedMerge(ticket)) return
    if (resumeClosedUnmerged(ticket)) return
    const context = getTicketContext(ticketId)
    const report = readPullRequestReport(ticketId)
    if (!context || context.projectRoot !== input.projectRoot
      || !report || report.prNumber !== input.report.prNumber
      || ticket.branchName !== input.ticket.branchName
      || ticket.runtime.baseBranch !== input.ticket.runtime.baseBranch
      || ticket.runtime.candidateCommitSha !== input.ticket.runtime.candidateCommitSha) return
    const updatedReport = buildObservedPullRequestReport(report, pr)
    if (pr.state !== 'merged' && (pr.state !== report.prState || pr.headRefOid !== report.prHeadSha)) {
      refreshPullRequestReport(ticketId, updatedReport)
    }
    if (pr.state === 'merged') {
      try {
        await completeTicketMerge(ticket, context.projectRoot, updatedReport, true, pr)
      } catch (error) {
        if (!(error instanceof EarlyMergeRecoveryManualError)) throw error
        const message = `Pull request #${pr.number} requires manual recovery: ${error.message}`
        ensureActorForTicket(ticketId)
        sendTicketEvent(ticketId, { type: 'ERROR', message, codes: ['EARLY_MERGE_RECOVERY_MANUAL'] })
        emitRoutePhaseLog(ticketId, 'WAITING_PR_REVIEW', 'error', message, {
          recoveryReason: error.recovery.reason,
          recoveryWorktreePath: error.recovery.recoveryWorktreePath,
          conflictPaths: error.recovery.conflictPaths,
        })
      }
    }
  })
}
