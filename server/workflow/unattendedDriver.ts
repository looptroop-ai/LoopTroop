/**
 * Unattended mode: passes the human gates of tickets that locked it at start.
 *
 * Every gate is passed through the route the interface itself calls, in process,
 * so each guard (content hash, execution band, claims, validation) applies to it
 * exactly as to a click. BLOCKED_ERROR is a failure rather than a gate, and is
 * left for a person.
 *
 * A sweep rather than a hook on state entry: it also covers a restart, an edit
 * that sends a ticket back to an approval, and a ticket waiting for another one
 * to release the execution band.
 *
 * Fast Track tickets that are not unattended get one gate passed the same way:
 * the execution setup plan, and only when it passed validation.
 */

import { Hono } from 'hono'
import type { WorkflowPhaseId } from '@shared/workflowMeta'
import { getErrorMessage } from '@shared/typeGuards'
import { readFileNoFollowSync } from '../io/readFile'
import { contentSha256 } from '../lib/contentHash'
import { logSafe } from '../lib/logSafe'
import { readExecutionSetupPlan, readGeneratedExecutionSetupPlanReport } from '../phases/executionSetupPlan/document'
import { readInterviewDocument } from '../phases/interview/finalDocument'
import { INTERVIEW_SESSION_ARTIFACT, parseInterviewSessionSnapshot } from '../phases/interview/sessionState'
import { readPrdDocument } from '../phases/prd/document'
import {
  buildExecutionBandConflictMessage,
  claimPlanningEdit,
  emitRoutePhaseLog,
  releasePlanningEdit,
} from '../routes/ticketHandlers/routeUtils'
import { ticketRouter } from '../routes/tickets'
import {
  findProjectExecutionBandConflict,
  getActivePhaseAttempt,
  getLatestPhaseArtifact,
  getTicketByRef,
  getTicketPaths,
  listUnattendedTicketsAt,
  upsertLatestPhaseArtifact,
} from '../storage/tickets'
import { isTicketCancellationPending } from './phases/state'

const UNATTENDED_GATES = [
  'WAITING_INTERVIEW_ANSWERS',
  'WAITING_INTERVIEW_APPROVAL',
  'WAITING_PRD_APPROVAL',
  'WAITING_BEADS_APPROVAL',
  'WAITING_EXECUTION_SETUP_APPROVAL',
  'WAITING_PR_REVIEW',
] as const

type UnattendedGate = (typeof UNATTENDED_GATES)[number]

const SWEEP_INTERVAL_MS = 2_000
const MAX_RETRY_MS = 300_000
// Both bound a loop that would otherwise spend model calls all night.
const MAX_SETUP_PLAN_REGENERATIONS = 2
const MAX_SETUP_PLAN_APPROVALS = 3
// Kept on the ticket, so a restart cannot hand out the same attempts again. DRAFT
// is never rewound, so no later edit or regeneration archives the count away.
const SETUP_PLAN_ATTEMPTS_ARTIFACT = 'unattended_setup_plan_attempts'

interface SetupPlanAttempts {
  regenerations: number
  approvals: number
}

function readSetupPlanAttempts(ticketId: string): SetupPlanAttempts {
  const content = getLatestPhaseArtifact(ticketId, SETUP_PLAN_ATTEMPTS_ARTIFACT, 'DRAFT')?.content
  return content ? JSON.parse(content) as SetupPlanAttempts : { regenerations: 0, approvals: 0 }
}

function countSetupPlanAttempt(ticketId: string, attempts: SetupPlanAttempts, kind: keyof SetupPlanAttempts): void {
  upsertLatestPhaseArtifact(ticketId, SETUP_PLAN_ATTEMPTS_ARTIFACT, 'DRAFT', JSON.stringify({ ...attempts, [kind]: attempts[kind] + 1 }))
}

type GateActor = 'unattended' | 'fast_track'

/** A failure on the one gate Fast Track passes, so the log does not blame Unattended mode. */
class FastTrackGateError extends Error {}

const inProcess = new Hono<{ Variables: { actor: GateActor }; Bindings: { actor?: GateActor } }>()
inProcess.use('*', async (c, next) => {
  c.set('actor', c.env?.actor ?? 'unattended')
  await next()
})
inProcess.route('/', ticketRouter)

async function post(ticketId: string, action: string, body: unknown, actor: GateActor = 'unattended'): Promise<void> {
  const response = await inProcess.request(`/tickets/${encodeURIComponent(ticketId)}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, { actor })
  if (response.ok) return
  const failure = await response.json().catch(() => null) as { error?: unknown; details?: unknown } | null
  const parts = [failure?.error, failure?.details].filter((part): part is string => typeof part === 'string')
  throw new Error(parts.join(': ') || `${action} returned HTTP ${response.status}`)
}

function readBeads(ticketId: string): string | null {
  const beadsPath = getTicketPaths(ticketId)?.beadsPath
  return beadsPath ? readFileNoFollowSync(beadsPath) : null
}

function approve(ticketId: string, action: string, content: string | null, actor?: GateActor): Promise<void> {
  if (content === null) throw new Error('The document to approve is not available yet.')
  return post(ticketId, action, { expectedContentSha256: contentSha256(content) }, actor)
}

/**
 * Fast Track approves the valid setup plan it generated and nothing else: it never
 * asks for a new one, so a plan that fails validation waits for a person.
 */
async function passFastTrackSetupPlanGate(ticketId: string): Promise<string | null> {
  if (getActivePhaseAttempt(ticketId, 'GENERATING_EXECUTION_SETUP_PLAN') === null) {
    return 'Fast Track stopped here: the execution setup plan was taken back for editing, so approving it is up to you.'
  }
  const report = readGeneratedExecutionSetupPlanReport(ticketId)
  if (!report?.ready) {
    return 'Fast Track stopped here: the execution setup plan did not pass validation. Review it and approve it yourself.'
  }
  const attempts = readSetupPlanAttempts(ticketId)
  if (attempts.approvals >= MAX_SETUP_PLAN_APPROVALS) {
    return 'Fast Track stopped here: the execution setup plan keeps coming back for approval. Review it and approve it yourself.'
  }
  try {
    const current = readExecutionSetupPlan(ticketId)
    // The report vouches for the plan as generated. A saved edit, or host and Git hook
    // evidence the approval refreshed, makes another plan, which is a person's to approve.
    if (current.contentSha256 !== report.publishedContentSha256) {
      return 'Fast Track stopped here: the execution setup plan changed after it was generated. Review it and approve it yourself.'
    }
    await approve(ticketId, 'approve-execution-setup-plan', current.raw, 'fast_track')
  } catch (error) {
    throw new FastTrackGateError(getErrorMessage(error))
  }
  countSetupPlanAttempt(ticketId, attempts, 'approvals')
  return null
}

async function passSetupPlanGate(ticketId: string): Promise<string | null> {
  // Editing the plan during or after runtime setup returns the ticket here with no
  // live generation attempt. A person asked for that, so the approval is theirs.
  if (getActivePhaseAttempt(ticketId, 'GENERATING_EXECUTION_SETUP_PLAN') === null) {
    return 'Unattended mode stopped here: the execution setup plan was taken back for editing, so approving it is up to you.'
  }
  const attempts = readSetupPlanAttempts(ticketId)

  // A failed generation lands in the same state as a good one, and the route
  // accepts either: only a person, or this check, tells them apart.
  const report = readGeneratedExecutionSetupPlanReport(ticketId)
  if (!report?.ready) {
    if (attempts.regenerations >= MAX_SETUP_PLAN_REGENERATIONS) {
      return 'Unattended mode stopped here: the execution setup plan still fails validation. Review it and approve it yourself.'
    }
    await post(ticketId, 'regenerate-execution-setup-plan', {
      commentary: `The previous plan did not pass validation. Fix these problems: ${report?.errors.join('; ') || 'validation failed'}`,
    })
    countSetupPlanAttempt(ticketId, attempts, 'regenerations')
    return null
  }
  if (attempts.approvals >= MAX_SETUP_PLAN_APPROVALS) {
    return 'Unattended mode stopped here: the execution setup plan keeps coming back for approval. Review it and approve it yourself.'
  }
  await approve(ticketId, 'approve-execution-setup-plan', readExecutionSetupPlan(ticketId).raw)
  countSetupPlanAttempt(ticketId, attempts, 'approvals')
  return null
}

/**
 * Returns why it is holding back, or null when it acted or there is nothing to
 * act on yet. Throws when the step was tried and failed.
 */
export async function passUnattendedGate(ticketId: string, status: UnattendedGate): Promise<string | null> {
  const ticket = getTicketByRef(ticketId)
  if (!ticket || ticket.status !== status || isTicketCancellationPending(ticketId)) return null

  if (status === 'WAITING_INTERVIEW_ANSWERS') {
    const batch = parseInterviewSessionSnapshot(getLatestPhaseArtifact(ticketId, INTERVIEW_SESSION_ARTIFACT)?.content)?.currentBatch
    // No batch yet: the model is still writing the first questions.
    if (batch) await post(ticketId, 'skip', { batchNumber: batch.batchNumber, answers: {}, bulkSkipReason: 'Unattended mode is on.' })
    return null
  }

  if (status === 'WAITING_PR_REVIEW') {
    // Never merges: the pull request stays open for a person to look at.
    await post(ticketId, 'close-unmerged', { reason: 'Unattended mode finished the ticket and left the pull request for you to merge.' })
    return null
  }

  if (status === 'WAITING_BEADS_APPROVAL' || status === 'WAITING_EXECUTION_SETUP_APPROVAL') {
    const conflict = findProjectExecutionBandConflict(ticket.projectId, ticket.id)
    if (conflict) return buildExecutionBandConflictMessage(ticket, conflict)
  }

  // The claim every manual edit takes: approving under someone's save would
  // approve the old text and fail their write.
  const claim = claimPlanningEdit(ticketId)
  if (!claim) return null
  try {
    switch (status) {
      case 'WAITING_INTERVIEW_APPROVAL':
        await approve(ticketId, 'approve-interview', readInterviewDocument(ticketId).raw)
        return null
      case 'WAITING_PRD_APPROVAL':
        await approve(ticketId, 'approve-prd', readPrdDocument(ticketId).raw)
        return null
      case 'WAITING_BEADS_APPROVAL':
        await approve(ticketId, 'approve-beads', readBeads(ticketId))
        return null
      case 'WAITING_EXECUTION_SETUP_APPROVAL':
        return ticket.lockedFastTrackEnabled && !ticket.lockedUnattendedEnabled
          ? await passFastTrackSetupPlanGate(ticketId)
          : await passSetupPlanGate(ticketId)
    }
  } finally {
    releasePlanningEdit(ticketId, claim)
  }
}

/** One sweep loop per running daemon; waiting tickets are rediscovered after a restart. */
export function startUnattendedDriver(): () => Promise<void> {
  const holds = new Map<string, { delay: number; retryAt: number; logged?: string }>()
  let stopped = false
  let running: Promise<void> = Promise.resolve()
  let timer: ReturnType<typeof setTimeout>

  async function sweep(): Promise<void> {
    try {
      const waiting = listUnattendedTicketsAt(UNATTENDED_GATES)
      const keys = new Set(waiting.map(ticket => `${ticket.id}:${ticket.status}`))
      for (const key of holds.keys()) {
        if (!keys.has(key)) holds.delete(key)
      }
      for (const { id, status } of waiting) {
        if (stopped) break
        const key = `${id}:${status}`
        const hold = holds.get(key)
        if (hold && hold.retryAt > Date.now()) continue
        let message: string | null
        let delay = 0
        try {
          message = await passUnattendedGate(id, status as UnattendedGate)
        } catch (error) {
          if (stopped) break
          delay = Math.min((hold?.delay || SWEEP_INTERVAL_MS) * 2, MAX_RETRY_MS)
          const who = error instanceof FastTrackGateError ? 'Fast Track' : 'Unattended mode'
          message = `${who} could not pass this step, and will try again: ${getErrorMessage(error)}`
        }
        if (message === null) {
          holds.delete(key)
          continue
        }
        const next = { delay, retryAt: Date.now() + delay, logged: hold?.logged }
        holds.set(key, next)
        if (next.logged === message) continue
        try {
          emitRoutePhaseLog(id, status as WorkflowPhaseId, 'info', message)
          next.logged = message
        } catch (logError) {
          console.warn(`[unattended] Could not log for ${logSafe(id)}: ${logSafe(getErrorMessage(logError))}`)
        }
      }
    } catch (error) {
      console.warn(`[unattended] Could not check waiting tickets: ${logSafe(getErrorMessage(error))}`)
    } finally {
      if (!stopped) schedule(SWEEP_INTERVAL_MS)
    }
  }

  function schedule(delay: number): void {
    timer = setTimeout(() => { running = sweep() }, delay)
    timer.unref()
  }

  schedule(0)
  return async () => {
    stopped = true
    clearTimeout(timer)
    await running
  }
}
