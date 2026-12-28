import type { Context } from 'hono'
import { ContainedPathError } from '../../lib/containedPath'
import { logSafe } from '../../lib/logSafe'
import { ensureActorForTicket, sendTicketEvent } from '../../machines/persistence'
import {
  findProjectExecutionBandConflict,
  getLatestPhaseArtifact,
  getTicketByRef,
  getTicketPaths,
  upsertLatestPhaseArtifact,
} from '../../storage/tickets'
import { approveInterviewDocument } from '../../phases/interview/finalDocument'
import {
  approvePrdDocument,
  buildDraftPrdDocumentFromRawContent,
  buildDraftPrdDocumentFromStructuredContent,
  readPrdDocument,
  saveApprovedPrdDocument,
  savePrdDocument,
} from '../../phases/prd/document'
import { approveBeadsDocument, BeadPlanValidationError } from '../../phases/beads/document'
import {
  approveExecutionSetupPlan,
  readExecutionSetupPlan,
  saveExecutionSetupPlan,
} from '../../phases/executionSetupPlan/document'
import { lockExecutionSetupPlanDetectedHooks } from '../../phases/executionSetupPlan/hookEvidence'
import type { ExecutionSetupPlan } from '../../phases/executionSetupPlan/types'
import type { PrdDocument } from '../../structuredOutput/types'
import { isBeforeExecution, isStatusAtOrPast } from '@shared/workflowMeta'
import { getErrorMessage, isRecord } from '@shared/typeGuards'
import { assertExpectedContentSha256, StaleArtifactApprovalError } from '../../lib/artifactApproval'
import { contentSha256 } from '../../lib/contentHash'
import { writeUserEditReceipt } from '../../workflow/artifactEditReceipts'
import { deriveSkipActionId, formatSkipReceiptLogLines, writeSkipReceipts } from '../../workflow/skipReceipts'
import { normalizeSkipReason } from '@shared/skipReceipt'
import {
  buildExecutionBandConflictMessage,
  assertPlanningEditClaim,
  buildRouteStatePayload,
  claimPlanningEdit,
  emitRoutePhaseLog,
  getTicketParam,
  logTicketOperationError,
  PlanningEditClaimLostError,
  preparePlanningRestart,
  releasePlanningEdit,
  rejectDisplayOnlyMockTicket,
  requestActor,
  respondWithState,
} from './routeUtils'
import { approvalRequestSchema, rawPrdSaveSchema, structuredPrdSaveSchema } from './schemas'
import { isCoverageFixInProgress } from './coverageFixHandlers'
import { validateExecutionSetupWorkspaceInputs } from '../../phases/executionSetup/workspaceInputs'
import type { WorkflowPhaseId } from '@shared/workflowMeta'

function countPrdItems(document: PrdDocument): number {
  return document.epics.reduce((count, epic) => count + 1 + epic.user_stories.length, 0)
}

async function parseApprovalRequest(c: Context) {
  const body = await c.req.json().catch(() => ({}))
  return approvalRequestSchema.safeParse(body)
}

function staleApprovalResponse(c: Context, err: StaleArtifactApprovalError) {
  return c.json({
    error: 'Stale approval',
    artifactType: err.artifactType,
    expectedContentSha256: err.expectedContentSha256,
    currentContentSha256: err.currentContentSha256,
  }, 409)
}

const APPROVER_LABELS = { user: 'user', unattended: 'unattended mode', fast_track: 'Fast Track' } as const

class MissingArtifactSavePreconditionError extends Error {}

function readPrdSaveBaseline(ticketId: string, expectedContentSha256: string | undefined) {
  if (!expectedContentSha256) {
    throw new MissingArtifactSavePreconditionError('PRD save requires the hash of the loaded document')
  }
  const current = readPrdDocument(ticketId)
  assertExpectedContentSha256({
    artifactType: 'prd',
    currentContent: current.raw,
    expectedContentSha256,
  })
  return current
}

export async function handleApproveTicket(c: Context) {
  const ticketId = getTicketParam(c)
  const ticket = getTicketByRef(ticketId)
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)
  const mockResponse = rejectDisplayOnlyMockTicket(c, ticket)
  if (mockResponse) return mockResponse

  const approvalStates = ['WAITING_INTERVIEW_APPROVAL', 'WAITING_PRD_APPROVAL', 'WAITING_BEADS_APPROVAL', 'WAITING_EXECUTION_SETUP_APPROVAL']
  if (!approvalStates.includes(ticket.status)) {
    return c.json({ error: 'Ticket is not in an approval state' }, 409)
  }

  const parsed = await parseApprovalRequest(c)
  if (!parsed.success) {
    return c.json({ error: 'Invalid approval payload', details: parsed.error.flatten() }, 400)
  }
  const expectedContentSha256 = parsed.data.expectedContentSha256
  const gapAcknowledgementReason = parsed.data.gapAcknowledgementReason

  if (ticket.status === 'WAITING_INTERVIEW_APPROVAL') {
    return approveInterviewForRoute(c, ticketId, expectedContentSha256, gapAcknowledgementReason)
  }
  if (ticket.status === 'WAITING_PRD_APPROVAL') {
    return approvePrdForRoute(c, ticketId, expectedContentSha256, gapAcknowledgementReason)
  }
  if (ticket.status === 'WAITING_BEADS_APPROVAL') {
    return approveBeadsForRoute(c, ticketId, expectedContentSha256, gapAcknowledgementReason)
  }
  if (ticket.status === 'WAITING_EXECUTION_SETUP_APPROVAL') {
    return approveExecutionSetupPlanForRoute(c, ticketId, expectedContentSha256)
  }

  // Unreachable today: the four branches above cover exactly `approvalStates`,
  // which the guard at the top of this handler already enforces. It used to
  // fall through to a bare APPROVE — an event the machine only handles on three
  // of those states and ignores everywhere else — and answer "Approve action
  // accepted" for an action that did nothing. Answering the same way the guard
  // does means the two lists drifting apart cannot resurrect that.
  return c.json({ error: 'Ticket is not in an approval state' }, 409)
}

export async function handlePutPrd(c: Context) {
  const ticketId = getTicketParam(c)
  const ticket = getTicketByRef(ticketId)
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)
  const mockResponse = rejectDisplayOnlyMockTicket(c, ticket)
  if (mockResponse) return mockResponse
  // Fast Track has no PRD review to restart from.
  if (ticket.lockedFastTrackEnabled) return c.json({ error: 'Fast Track tickets have no PRD approval to edit' }, 409)
  if (!isStatusAtOrPast(ticket.status, 'WAITING_PRD_APPROVAL') || !isBeforeExecution(ticket.status, ticket.previousStatus)) {
    return c.json({ error: 'Ticket is not in a state where PRD can be edited' }, 409)
  }

  const body = await c.req.json().catch(() => ({}))
  // After the last await, so a fix that began while the body was arriving is seen; it would overwrite this save.
  if (isCoverageFixInProgress(ticketId, 'prd')) {
    return c.json({ error: 'Coverage gap fix is in progress' }, 409)
  }
  const rawParsed = rawPrdSaveSchema.safeParse(body)
  if (rawParsed.success) {
    const planningLock = claimPlanningEdit(ticketId)
    if (!planningLock) {
      return c.json({ error: 'A planning edit is already being processed; try again when it finishes' }, 409)
    }

    try {
      let before: ReturnType<typeof readPrdDocument>
      try {
        before = readPrdSaveBaseline(ticketId, rawParsed.data.expectedContentSha256)
      } catch (err) {
        if (err instanceof MissingArtifactSavePreconditionError) {
          return c.json({ error: err.message, artifactType: 'prd' }, 428)
        }
        if (err instanceof StaleArtifactApprovalError) return staleApprovalResponse(c, err)
        return c.json({ error: 'Failed to read PRD document', details: getErrorMessage(err) }, 400)
      }
      const beforeRaw = before.raw
      const beforeItemCount = countPrdItems(before.document)

      let document: PrdDocument
      try {
        document = buildDraftPrdDocumentFromRawContent(ticketId, rawParsed.data.content)
      } catch (err) {
        return c.json({
          error: 'Failed to save PRD document',
          details: getErrorMessage(err),
        }, 400)
      }

      try {
        const shouldRestart = ticket.status !== 'WAITING_PRD_APPROVAL'
        let restart: Awaited<ReturnType<typeof preparePlanningRestart>> | null = null
        let result: ReturnType<typeof savePrdDocument>
        if (ticket.status !== 'WAITING_PRD_APPROVAL') {
          restart = await preparePlanningRestart(ticketId, 'WAITING_PRD_APPROVAL', planningLock, () => {
            const current = readPrdDocument(ticketId)
            assertExpectedContentSha256({
              artifactType: 'prd',
              currentContent: current.raw,
              expectedContentSha256: rawParsed.data.expectedContentSha256!,
            })
          })
          assertPlanningEditClaim(ticketId, planningLock)
          // The baseline hash was checked before the stop. The durable content
          // CAS happens only after the restart has confirmed that remote work
          // stopped, so a failed stop never mutates the reviewed document.
          result = saveApprovedPrdDocument(ticketId, document, rawParsed.data.expectedContentSha256!)
          emitRoutePhaseLog(ticketId, 'WAITING_PRD_APPROVAL', 'info', 'PRD edit saved and approved. Restarting Beads planning from the edited PRD.')
          sendTicketEvent(ticketId, { type: 'APPROVE' })
          writeUserEditReceipt({
            ticketId,
            artifactType: 'prd',
            phase: 'WAITING_PRD_APPROVAL',
            action: shouldRestart ? 'save_and_restart' : 'save',
            editSurface: 'raw',
            statusBeforeEdit: ticket.status,
            statusAfterEdit: getTicketByRef(ticketId)?.status ?? null,
            beforeRaw,
            afterRaw: result.raw,
            beforeItemCount,
            afterItemCount: countPrdItems(result.document),
            restart,
            invalidation: result.invalidation,
          })
          return c.json({
            success: true,
            content: result.raw,
            contentSha256: contentSha256(result.raw),
            ...buildRouteStatePayload(ticketId),
          })
        }
        result = savePrdDocument(ticketId, document, rawParsed.data.expectedContentSha256!)
        writeUserEditReceipt({
          ticketId,
          artifactType: 'prd',
          phase: 'WAITING_PRD_APPROVAL',
          action: shouldRestart ? 'save_and_restart' : 'save',
          editSurface: 'raw',
          statusBeforeEdit: ticket.status,
          statusAfterEdit: getTicketByRef(ticketId)?.status ?? null,
          beforeRaw,
          afterRaw: result.raw,
          beforeItemCount,
          afterItemCount: countPrdItems(result.document),
          restart,
          invalidation: result.invalidation,
        })
        return c.json({
          success: true,
          content: result.raw,
          contentSha256: contentSha256(result.raw),
          ...buildRouteStatePayload(ticketId),
        })
      } catch (err) {
        if (err instanceof PlanningEditClaimLostError) return c.json({ error: err.message }, 409)
        if (err instanceof StaleArtifactApprovalError) return staleApprovalResponse(c, err)
        return c.json({
          error: 'Failed to save PRD document',
          details: getErrorMessage(err),
        }, 400)
      }
    } finally {
      releasePlanningEdit(ticketId, planningLock)
    }
  }

  const structuredParsed = structuredPrdSaveSchema.safeParse(body)
  if (!structuredParsed.success) {
    return c.json({ error: 'Invalid PRD document payload', details: structuredParsed.error.flatten() }, 400)
  }

  const planningLock = claimPlanningEdit(ticketId)
  if (!planningLock) {
    return c.json({ error: 'A planning edit is already being processed; try again when it finishes' }, 409)
  }

  try {
    let before: ReturnType<typeof readPrdDocument>
    try {
      before = readPrdSaveBaseline(ticketId, structuredParsed.data.expectedContentSha256)
    } catch (err) {
      if (err instanceof MissingArtifactSavePreconditionError) {
        return c.json({ error: err.message, artifactType: 'prd' }, 428)
      }
      if (err instanceof StaleArtifactApprovalError) return staleApprovalResponse(c, err)
      return c.json({ error: 'Failed to read PRD document', details: getErrorMessage(err) }, 400)
    }
    const beforeRaw = before.raw
    const beforeItemCount = countPrdItems(before.document)

    let document: PrdDocument
    try {
      document = buildDraftPrdDocumentFromStructuredContent(ticketId, structuredParsed.data.document)
    } catch (err) {
      return c.json({
        error: 'Failed to save PRD document',
        details: getErrorMessage(err),
      }, 400)
    }

    try {
      const shouldRestart = ticket.status !== 'WAITING_PRD_APPROVAL'
        let restart: Awaited<ReturnType<typeof preparePlanningRestart>> | null = null
        let result: ReturnType<typeof savePrdDocument>
        if (ticket.status !== 'WAITING_PRD_APPROVAL') {
        restart = await preparePlanningRestart(ticketId, 'WAITING_PRD_APPROVAL', planningLock, () => {
          const current = readPrdDocument(ticketId)
          assertExpectedContentSha256({
            artifactType: 'prd',
            currentContent: current.raw,
            expectedContentSha256: structuredParsed.data.expectedContentSha256!,
          })
        })
        assertPlanningEditClaim(ticketId, planningLock)
        result = saveApprovedPrdDocument(ticketId, document, structuredParsed.data.expectedContentSha256!)
        emitRoutePhaseLog(ticketId, 'WAITING_PRD_APPROVAL', 'info', 'PRD edit saved and approved. Restarting Beads planning from the edited PRD.')
        sendTicketEvent(ticketId, { type: 'APPROVE' })
        writeUserEditReceipt({
          ticketId,
          artifactType: 'prd',
          phase: 'WAITING_PRD_APPROVAL',
          action: shouldRestart ? 'save_and_restart' : 'save',
          editSurface: 'structured',
          statusBeforeEdit: ticket.status,
          statusAfterEdit: getTicketByRef(ticketId)?.status ?? null,
          beforeRaw,
          afterRaw: result.raw,
          beforeItemCount,
          afterItemCount: countPrdItems(result.document),
          restart,
          invalidation: result.invalidation,
        })
        return c.json({
          success: true,
          content: result.raw,
          contentSha256: contentSha256(result.raw),
          ...buildRouteStatePayload(ticketId),
        })
      }
      result = savePrdDocument(ticketId, document, structuredParsed.data.expectedContentSha256!)
      writeUserEditReceipt({
        ticketId,
        artifactType: 'prd',
        phase: 'WAITING_PRD_APPROVAL',
        action: shouldRestart ? 'save_and_restart' : 'save',
        editSurface: 'structured',
        statusBeforeEdit: ticket.status,
        statusAfterEdit: getTicketByRef(ticketId)?.status ?? null,
        beforeRaw,
        afterRaw: result.raw,
        beforeItemCount,
        afterItemCount: countPrdItems(result.document),
        restart,
        invalidation: result.invalidation,
      })
      return c.json({
        success: true,
        content: result.raw,
        contentSha256: contentSha256(result.raw),
        ...buildRouteStatePayload(ticketId),
      })
    } catch (err) {
      if (err instanceof PlanningEditClaimLostError) return c.json({ error: err.message }, 409)
      if (err instanceof StaleArtifactApprovalError) return staleApprovalResponse(c, err)
      return c.json({
        error: 'Failed to save PRD document',
        details: getErrorMessage(err),
      }, 400)
    }
  } finally {
    releasePlanningEdit(ticketId, planningLock)
  }
}

/**
 * Records why the operator approved despite known coverage gaps.
 *
 * The reason goes onto the existing `approval_receipt` — which is the domain
 * record of the approval, and where anyone reading the approval will look — and
 * into the append-only skip trail. Read-modify-write on the receipt rather than
 * a new parameter through four document modules: `upsertLatestPhaseArtifact`
 * updates the row the approval just wrote, so there is exactly one receipt
 * either way.
 */
function recordGapAcknowledgement(input: {
  ticketId: string
  phase: WorkflowPhaseId
  ticketStatusBefore: string
  artifactType: 'interview' | 'prd' | 'beads' | 'execution_setup_plan'
  reason: string | undefined
}): void {
  const reason = normalizeSkipReason(input.reason)
  if (!reason) return

  const receipt = getLatestPhaseArtifact(input.ticketId, 'approval_receipt', input.phase)
  if (receipt) {
    try {
      // Validated rather than asserted: an array or a primitive spread into an
      // object silently produces a receipt with numeric keys, or none at all.
      const parsed: unknown = JSON.parse(receipt.content)
      if (!isRecord(parsed)) {
        console.warn(`[approvals] Approval receipt for ${logSafe(input.ticketId)} is not an object; leaving it unchanged.`)
        return
      }
      upsertLatestPhaseArtifact(input.ticketId, 'approval_receipt', input.phase, JSON.stringify({
        ...parsed,
        gap_acknowledgement: { reason },
      }))
    } catch {
      // A receipt this build cannot parse is not worth failing an approval over;
      // the skip trail below still records the reason.
    }
  }

  // The approval is already persisted by the time this runs, and the APPROVE
  // event has not been sent yet. Letting a receipt write throw would return 500
  // and strand the ticket: approved on disk, still sitting in the approval
  // state. Recording why something happened must never undo it.
  try {
    const receipts = writeSkipReceipts({
      ticketId: input.ticketId,
      surface: 'approval_with_gaps',
      itemType: 'approval',
      phase: input.phase,
      ticketStatusBefore: input.ticketStatusBefore,
      actionId: deriveSkipActionId('approval_with_gaps', [input.ticketId, input.phase, input.artifactType, reason]),
      items: [{ itemId: input.artifactType, reason }],
    })
    for (const line of formatSkipReceiptLogLines(receipts)) {
      emitRoutePhaseLog(input.ticketId, input.phase, 'info', line)
    }
  } catch (err) {
    logTicketOperationError(input.ticketId, 'Failed to record the gap acknowledgement for', err)
  }
}

export async function handleApproveInterview(c: Context) {
  const ticketId = getTicketParam(c)
  const parsed = await parseApprovalRequest(c)
  if (!parsed.success) {
    return c.json({ error: 'Invalid approval payload', details: parsed.error.flatten() }, 400)
  }
  return approveInterviewForRoute(c, ticketId, parsed.data.expectedContentSha256, parsed.data.gapAcknowledgementReason)
}

function approveInterviewForRoute(c: Context, ticketId: string, expectedContentSha256: string, gapAcknowledgementReason?: string) {
  const ticket = getTicketByRef(ticketId)
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)
  const mockResponse = rejectDisplayOnlyMockTicket(c, ticket)
  if (mockResponse) return mockResponse
  if (ticket.status !== 'WAITING_INTERVIEW_APPROVAL') {
    return c.json({ error: 'Ticket is not waiting for interview approval' }, 409)
  }

  try {
    approveInterviewDocument(ticketId, expectedContentSha256, requestActor(c))
    ensureActorForTicket(ticketId)

    const phase = 'WAITING_INTERVIEW_APPROVAL'
    emitRoutePhaseLog(ticketId, phase, 'info', `Interview approved by ${APPROVER_LABELS[requestActor(c)]}.`)
    recordGapAcknowledgement({
      ticketId,
      phase,
      ticketStatusBefore: ticket.status,
      artifactType: 'interview',
      reason: gapAcknowledgementReason,
    })

    sendTicketEvent(ticketId, { type: 'APPROVE' })
  } catch (err) {
    if (err instanceof StaleArtifactApprovalError) return staleApprovalResponse(c, err)
    if (err instanceof ContainedPathError) throw err
    logTicketOperationError(ticketId, 'Failed to approve interview for', err)
    return c.json({
      error: 'Failed to approve interview',
      details: getErrorMessage(err),
    }, 500)
  }

  return respondWithState(c, ticketId, 'Interview approved')
}

export async function handleApprovePrd(c: Context) {
  const ticketId = getTicketParam(c)
  const parsed = await parseApprovalRequest(c)
  if (!parsed.success) {
    return c.json({ error: 'Invalid approval payload', details: parsed.error.flatten() }, 400)
  }
  return approvePrdForRoute(c, ticketId, parsed.data.expectedContentSha256, parsed.data.gapAcknowledgementReason)
}

function approvePrdForRoute(c: Context, ticketId: string, expectedContentSha256: string, gapAcknowledgementReason?: string) {
  const ticket = getTicketByRef(ticketId)
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)
  const mockResponse = rejectDisplayOnlyMockTicket(c, ticket)
  if (mockResponse) return mockResponse
  if (ticket.status !== 'WAITING_PRD_APPROVAL') {
    return c.json({ error: 'Ticket is not waiting for PRD approval' }, 409)
  }
  if (isCoverageFixInProgress(ticketId, 'prd')) {
    return c.json({ error: 'Coverage gap fix is in progress' }, 409)
  }

  try {
    approvePrdDocument(ticketId, expectedContentSha256, requestActor(c))
    ensureActorForTicket(ticketId)

    const phase = 'WAITING_PRD_APPROVAL'
    emitRoutePhaseLog(ticketId, phase, 'info', `PRD approved by ${APPROVER_LABELS[requestActor(c)]}.`)
    recordGapAcknowledgement({
      ticketId,
      phase,
      ticketStatusBefore: ticket.status,
      artifactType: 'prd',
      reason: gapAcknowledgementReason,
    })

    sendTicketEvent(ticketId, { type: 'APPROVE' })
  } catch (err) {
    if (err instanceof StaleArtifactApprovalError) return staleApprovalResponse(c, err)
    if (err instanceof ContainedPathError) throw err
    logTicketOperationError(ticketId, 'Failed to approve PRD for', err)
    return c.json({
      error: 'Failed to approve PRD',
      details: getErrorMessage(err),
    }, 500)
  }

  return respondWithState(c, ticketId, 'PRD approved')
}

export async function handleApproveBeads(c: Context) {
  const ticketId = getTicketParam(c)
  const parsed = await parseApprovalRequest(c)
  if (!parsed.success) {
    return c.json({ error: 'Invalid approval payload', details: parsed.error.flatten() }, 400)
  }
  return approveBeadsForRoute(c, ticketId, parsed.data.expectedContentSha256, parsed.data.gapAcknowledgementReason)
}

function approveBeadsForRoute(c: Context, ticketId: string, expectedContentSha256: string, gapAcknowledgementReason?: string) {
  const ticket = getTicketByRef(ticketId)
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)
  const mockResponse = rejectDisplayOnlyMockTicket(c, ticket)
  if (mockResponse) return mockResponse
  if (ticket.status !== 'WAITING_BEADS_APPROVAL') {
    return c.json({ error: 'Ticket is not waiting for beads approval' }, 409)
  }
  if (isCoverageFixInProgress(ticketId, 'beads')) {
    return c.json({ error: 'Coverage gap fix is in progress' }, 409)
  }

  const executionConflict = findProjectExecutionBandConflict(ticket.projectId, ticket.id)
  if (executionConflict) {
    return c.json({ error: buildExecutionBandConflictMessage(ticket, executionConflict) }, 409)
  }

  try {
    approveBeadsDocument(ticketId, expectedContentSha256, requestActor(c))
    ensureActorForTicket(ticketId)

    const phase = 'WAITING_BEADS_APPROVAL'
    emitRoutePhaseLog(ticketId, phase, 'info', `Beads approved by ${APPROVER_LABELS[requestActor(c)]}.`)
    recordGapAcknowledgement({
      ticketId,
      phase,
      ticketStatusBefore: ticket.status,
      artifactType: 'beads',
      reason: gapAcknowledgementReason,
    })

    sendTicketEvent(ticketId, { type: 'APPROVE' })
  } catch (err) {
    if (err instanceof StaleArtifactApprovalError) return staleApprovalResponse(c, err)
    if (err instanceof ContainedPathError) throw err
    // "Your plan needs editing" is not a server fault, and answering 500 sent
    // an operator to the logs for something the screen could have told them.
    // The reachable one is a bead with no test commands and no reason for it:
    // the save route does not require either, so the screen offers Approve and
    // the file is refused here.
    if (err instanceof BeadPlanValidationError) {
      return c.json({
        error: 'Bead plan cannot be approved as written',
        details: getErrorMessage(err),
      }, 422)
    }
    logTicketOperationError(ticketId, 'Failed to approve beads for', err)
    return c.json({
      error: 'Failed to approve beads',
      details: getErrorMessage(err),
    }, 500)
  }

  return respondWithState(c, ticketId, 'Beads approved')
}

export async function handleApproveExecutionSetupPlan(c: Context) {
  const ticketId = getTicketParam(c)
  const parsed = await parseApprovalRequest(c)
  if (!parsed.success) {
    return c.json({ error: 'Invalid approval payload', details: parsed.error.flatten() }, 400)
  }
  return approveExecutionSetupPlanForRoute(c, ticketId, parsed.data.expectedContentSha256)
}

function approveExecutionSetupPlanForRoute(c: Context, ticketId: string, expectedContentSha256: string) {
  const ticket = getTicketByRef(ticketId)
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)
  const mockResponse = rejectDisplayOnlyMockTicket(c, ticket)
  if (mockResponse) return mockResponse
  if (ticket.status !== 'WAITING_EXECUTION_SETUP_APPROVAL') {
    return c.json({ error: 'Ticket is not waiting for execution setup plan approval' }, 409)
  }

  const executionConflict = findProjectExecutionBandConflict(ticket.projectId, ticket.id)
  if (executionConflict) {
    return c.json({ error: buildExecutionBandConflictMessage(ticket, executionConflict) }, 409)
  }

  let plan: ExecutionSetupPlan | null = null
  try {
    const current = readExecutionSetupPlan(ticketId)
    plan = current.plan
    if (!plan) {
      return c.json({ error: 'Execution setup plan is not ready yet' }, 409)
    }
    if (!current.raw) {
      return c.json({ error: 'Execution setup plan is not ready yet' }, 409)
    }
    assertExpectedContentSha256({
      artifactType: 'execution_setup_plan',
      currentContent: current.raw,
      expectedContentSha256,
    })

    const refreshedPlan = lockExecutionSetupPlanDetectedHooks(ticketId, plan)
    const evidenceChanged = JSON.stringify({
      hostContext: refreshedPlan.hostContext,
      policy: refreshedPlan.gitHooks.policy,
      detected: refreshedPlan.gitHooks.detected,
    }) !== JSON.stringify({
      hostContext: plan.hostContext,
      policy: plan.gitHooks.policy,
      detected: plan.gitHooks.detected,
    })
    if (evidenceChanged) {
      const refreshed = saveExecutionSetupPlan(ticketId, refreshedPlan, expectedContentSha256)
      emitRoutePhaseLog(
        ticketId,
        'WAITING_EXECUTION_SETUP_APPROVAL',
        'info',
        'Current host or Git-hook evidence changed before approval; review the refreshed plan.',
      )
      return c.json({
        error: 'Workspace evidence changed before approval. Review the refreshed plan and approve its new hash.',
        contentSha256: refreshed.contentSha256,
        plan: refreshed.plan,
      }, 409)
    }

    const paths = getTicketPaths(ticketId)
    if (!paths) return c.json({ error: 'Ticket workspace could not be resolved' }, 409)
    plan.workspaceInputs = validateExecutionSetupWorkspaceInputs({
      projectRoot: paths.projectRoot,
      worktreePath: paths.worktreePath,
      workspaceInputs: plan.workspaceInputs,
    })
    approveExecutionSetupPlan(ticketId, plan, current.raw, expectedContentSha256, requestActor(c))
    ensureActorForTicket(ticketId)

    const phase = 'WAITING_EXECUTION_SETUP_APPROVAL'
    emitRoutePhaseLog(ticketId, phase, 'info', `Execution setup plan approved by ${APPROVER_LABELS[requestActor(c)]}.`)

    sendTicketEvent(ticketId, { type: 'APPROVE_EXECUTION_SETUP_PLAN' })
  } catch (err) {
    if (err instanceof StaleArtifactApprovalError) return staleApprovalResponse(c, err)
    if (err instanceof ContainedPathError) throw err
    logTicketOperationError(ticketId, 'Failed to approve execution setup plan for', err)
    return c.json({
      error: 'Failed to approve execution setup plan',
      details: getErrorMessage(err),
    }, 500)
  }

  return respondWithState(c, ticketId, 'Execution setup plan approved')
}
