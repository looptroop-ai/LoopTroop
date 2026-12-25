import type { Context } from 'hono'
import { getTicketByRef, getTicketContext, getTicketPaths } from '../../storage/tickets'
import { ArchivedArtifactWriteError, assertCurrentEditablePhaseAttempt } from '../../storage/ticketPhaseAttempts'
import {
  appendExecutionSetupPlanNotes,
  readExecutionSetupPlan,
  readExecutionSetupPlanNotes,
  saveExecutionSetupPlan,
  writeExecutionSetupPlanRegenerationRequest,
} from '../../phases/executionSetupPlan/document'
import {
  EXECUTION_SETUP_PLAN_RESULT_END,
  EXECUTION_SETUP_PLAN_RESULT_MARKER,
  serializeExecutionSetupPlan,
  type ExecutionSetupPlan,
} from '../../phases/executionSetupPlan/types'
import { lockExecutionSetupPlanDetectedHooks } from '../../phases/executionSetupPlan/hookEvidence'
import { normalizeExecutionSetupPlanOutput } from '../../structuredOutput'
import { getErrorMessage } from '@shared/typeGuards'
import { assertExpectedContentSha256, StaleArtifactApprovalError } from '../../lib/artifactApproval'
import { ContainedPathError } from '../../lib/containedPath'
import { writeUserEditReceipt } from '../../workflow/artifactEditReceipts'
import {
  assertPlanningEditClaim,
  buildRouteStatePayload,
  claimPlanningEdit,
  emitRoutePhaseLog,
  getTicketParam,
  PlanningEditClaimLostError,
  prepareExecutionSetupPlanRestart,
  prepareExecutionSetupRuntimeRegeneration,
  prepareExecutionSetupRuntimeRewind,
  rejectDisplayOnlyMockTicket,
  releasePlanningEdit,
  respondWithState,
} from './routeUtils'
import { withTicketMergeLock } from '../../workflow/mergeCompletion'
import { ensureActorForTicket, sendTicketEvent } from '../../machines/persistence'
import {
  rawExecutionSetupPlanSaveSchema,
  regenerateExecutionSetupPlanSchema,
  structuredExecutionSetupPlanSaveSchema,
} from './schemas'
import { validateExecutionSetupWorkspaceInputs } from '../../phases/executionSetup/workspaceInputs'
import { sanitizeErrorForDisplay } from '@shared/errorDisplay'

function countPlanCommands(plan: { steps: Array<{ commands: unknown[] }> } | null): number | null {
  return plan ? plan.steps.reduce((sum, step) => sum + step.commands.length, 0) : null
}

function isEditableExecutionSetupPlanStatus(status: string): boolean {
  return status === 'WAITING_EXECUTION_SETUP_APPROVAL' || status === 'PREPARING_EXECUTION_ENV'
}

function shouldRewindRuntimeSetup(status: string): boolean {
  return status === 'PREPARING_EXECUTION_ENV'
}

function normalizeRawSetupPlanContent(rawContent: string, ticketId: string) {
  const content = rawContent.includes(EXECUTION_SETUP_PLAN_RESULT_MARKER)
    ? rawContent
    : `${EXECUTION_SETUP_PLAN_RESULT_MARKER}\n${rawContent}\n${EXECUTION_SETUP_PLAN_RESULT_END}`
  return normalizeExecutionSetupPlanOutput(content, {
    preserveBackendFields: true,
    authoritativeTicketId: getTicketByRef(ticketId)?.externalId,
  })
}

function validateWorkspaceInputsForTicket(ticketId: string, plan: ExecutionSetupPlan): ExecutionSetupPlan {
  const paths = getTicketPaths(ticketId)
  if (!paths) throw new Error('Ticket workspace could not be resolved')
  plan.workspaceInputs = validateExecutionSetupWorkspaceInputs({
    projectRoot: paths.projectRoot,
    worktreePath: paths.worktreePath,
    workspaceInputs: plan.workspaceInputs,
  })
  return plan
}

function validateRawSetupPlanContent(ticketId: string, rawContent: string): string | null {
  const normalized = normalizeRawSetupPlanContent(rawContent, ticketId)
  return normalized.ok ? null : normalized.error
}

class MissingSetupPlanSavePreconditionError extends Error {}

function assertSetupPlanBaseline(
  baseline: ReturnType<typeof readExecutionSetupPlan>,
  expectedContentSha256: string | undefined,
): void {
  if (!baseline.raw) {
    if (expectedContentSha256) {
      throw new StaleArtifactApprovalError('execution_setup_plan', expectedContentSha256, '')
    }
    return
  }
  if (!expectedContentSha256) {
    throw new MissingSetupPlanSavePreconditionError(
      'Execution setup plan save requires the hash of the loaded plan',
    )
  }
  assertExpectedContentSha256({
    artifactType: 'execution_setup_plan',
    currentContent: baseline.raw,
    expectedContentSha256,
  })
}

export function handleGetExecutionSetupPlan(c: Context) {
  const ticketId = getTicketParam(c)
  if (!getTicketContext(ticketId)) return c.json({ error: 'Ticket not found' }, 404)

  const phaseAttemptParam = c.req.query('phaseAttempt')
  const phaseAttempt = phaseAttemptParam ? parseInt(phaseAttemptParam, 10) : undefined

  try {
    const current = readExecutionSetupPlan(ticketId, phaseAttempt)
    return c.json({
      exists: Boolean(current.plan),
      artifactId: current.artifactId,
      updatedAt: current.updatedAt,
      raw: current.raw,
      contentSha256: current.contentSha256,
      plan: current.plan,
    })
  } catch (err) {
    return c.json({
      error: 'Failed to read execution setup plan',
      details: getErrorMessage(err),
    }, 400)
  }
}

export async function handleEditBlockedExecutionSetupPlan(c: Context) {
  const ticketId = getTicketParam(c)
  const ticket = getTicketByRef(ticketId)
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)
  const mockResponse = rejectDisplayOnlyMockTicket(c, ticket)
  if (mockResponse) return mockResponse
  if (ticket.status !== 'BLOCKED_ERROR' || ticket.previousStatus !== 'PREPARING_EXECUTION_ENV') {
    return c.json({ error: 'Edit setup plan is only available for workspace runtime setup errors' }, 409)
  }

  const planningLock = claimPlanningEdit(ticketId)
  if (!planningLock) {
    return c.json({ error: 'A planning edit is already being processed; try again when it finishes' }, 409)
  }

  try {
    const currentPlan = readExecutionSetupPlan(ticketId).plan
    const previousFailure = sanitizeErrorForDisplay(ticket.errorMessage ?? '')
    await prepareExecutionSetupRuntimeRewind(ticketId, () => assertPlanningEditClaim(ticketId, planningLock))
    if (currentPlan) saveExecutionSetupPlan(ticketId, currentPlan)
    if (previousFailure) {
      appendExecutionSetupPlanNotes(ticketId, [`Previous workspace runtime failure:\n${previousFailure}`])
    }
  } catch (err) {
    if (err instanceof PlanningEditClaimLostError) return c.json({ error: err.message }, 409)
    return c.json({
      error: 'Failed to return to execution setup plan approval',
      details: getErrorMessage(err),
    }, 500)
  } finally {
    releasePlanningEdit(ticketId, planningLock)
  }

  return respondWithState(c, ticketId, 'Workspace runtime setup archived; setup plan is ready to edit')
}

export async function handlePutExecutionSetupPlan(c: Context) {
  const ticketId = getTicketParam(c)
  const ticket = getTicketByRef(ticketId)
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)
  const mockResponse = rejectDisplayOnlyMockTicket(c, ticket)
  if (mockResponse) return mockResponse
  if (!isEditableExecutionSetupPlanStatus(ticket.status)) {
    return c.json({ error: 'Ticket is not waiting for execution setup plan approval or preparing workspace runtime' }, 409)
  }
  const phaseAttemptParam = c.req.query('phaseAttempt')
  const rewindsRuntimeSetup = shouldRewindRuntimeSetup(ticket.status)
  if (rewindsRuntimeSetup && phaseAttemptParam != null) {
    return c.json({ error: 'Cannot write an explicit setup-plan version while rewinding workspace runtime setup' }, 409)
  }
  if (phaseAttemptParam != null) {
    const phaseAttempt = Number(phaseAttemptParam)
    if (!Number.isFinite(phaseAttempt) || phaseAttempt <= 0) {
      return c.json({ error: 'Invalid phaseAttempt parameter: must be a positive number' }, 400)
    }
    try {
      assertCurrentEditablePhaseAttempt({
        ticketId,
        phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
        requestedPhaseAttempt: phaseAttempt,
      })
    } catch (err) {
      if (err instanceof ArchivedArtifactWriteError) {
        return c.json({
          error: 'Archived artifact versions are read-only',
          phase: err.phase,
          requestedPhaseAttempt: err.requestedPhaseAttempt,
          activePhaseAttempt: err.activePhaseAttempt,
        }, 409)
      }
      throw err
    }
  }

  const planningLock = claimPlanningEdit(ticketId)
  if (!planningLock) {
    return c.json({ error: 'A planning edit is already being processed; try again when it finishes' }, 409)
  }

  try {
    let beforeRaw: string | null = null
    let beforeCommandCount: number | null = null
    let beforePlan: ReturnType<typeof readExecutionSetupPlan> | null = null
    let beforePlanReadError: unknown = null
    try {
      beforePlan = readExecutionSetupPlan(ticketId)
      beforeRaw = beforePlan.raw
      beforeCommandCount = countPlanCommands(beforePlan.plan)
    } catch (err) {
      beforePlanReadError = err
      beforeRaw = null
    }
    if (beforePlanReadError) {
      return c.json({
        error: 'Current execution setup plan could not be read; reload before saving',
        details: getErrorMessage(beforePlanReadError),
      }, 409)
    }

    const body = await c.req.json().catch(() => ({}))
    const respondSaveError = (err: unknown) => {
      // Canceled while its sessions were stopping: the router answers 409, not an invalid plan.
      if (err instanceof PlanningEditClaimLostError) throw err
      if (err instanceof MissingSetupPlanSavePreconditionError) {
        return c.json({ error: err.message, artifactType: 'execution_setup_plan' }, 428)
      }
      if (err instanceof StaleArtifactApprovalError) {
        return c.json({
          error: 'Stale approval',
          artifactType: err.artifactType,
          expectedContentSha256: err.expectedContentSha256,
          currentContentSha256: err.currentContentSha256,
        }, 409)
      }
      return c.json({
        error: 'Failed to save execution setup plan',
        details: getErrorMessage(err),
      }, 400)
    }

    const rawParsed = rawExecutionSetupPlanSaveSchema.safeParse(body)
    if (rawParsed.success) {
      const validationError = validateRawSetupPlanContent(ticketId, rawParsed.data.content)
      if (validationError) {
        return c.json({
          error: 'Failed to save execution setup plan',
          details: validationError,
        }, 400)
      }

      try {
        if (beforePlan) assertSetupPlanBaseline(beforePlan, rawParsed.data.expectedContentSha256)
        const normalized = normalizeRawSetupPlanContent(rawParsed.data.content, ticketId)
        if (!normalized.ok) throw new Error(normalized.error)
        validateWorkspaceInputsForTicket(ticketId, normalized.value)
        const restart = rewindsRuntimeSetup
          ? await prepareExecutionSetupRuntimeRewind(ticketId, () => {
              const current = readExecutionSetupPlan(ticketId)
              assertSetupPlanBaseline(current, rawParsed.data.expectedContentSha256)
            })
          : null
        const { raw, contentSha256, plan } = saveExecutionSetupPlan(
          ticketId,
          lockExecutionSetupPlanDetectedHooks(ticketId, normalized.value),
          rewindsRuntimeSetup ? undefined : rawParsed.data.expectedContentSha256,
        )
        writeUserEditReceipt({
          ticketId,
          artifactType: 'execution_setup_plan',
          phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
          action: rewindsRuntimeSetup ? 'save_and_rewind' : 'save',
          editSurface: 'raw',
          statusBeforeEdit: ticket.status,
          statusAfterEdit: getTicketByRef(ticketId)?.status ?? null,
          beforeRaw,
          afterRaw: raw,
          beforeItemCount: beforeCommandCount,
          afterItemCount: countPlanCommands(plan),
          restart,
        })
        return c.json({ success: true, raw, contentSha256, plan, ...buildRouteStatePayload(ticketId) })
      } catch (err) {
        return respondSaveError(err)
      }
    }

    const structuredParsed = structuredExecutionSetupPlanSaveSchema.safeParse(body)
    if (!structuredParsed.success) {
      return c.json({ error: 'Invalid execution setup plan payload', details: structuredParsed.error.flatten() }, 400)
    }

    const validationError = validateRawSetupPlanContent(ticketId, serializeExecutionSetupPlan(structuredParsed.data.plan))
    if (validationError) {
      return c.json({
        error: 'Failed to save execution setup plan',
        details: validationError,
      }, 400)
    }

    try {
      if (beforePlan) assertSetupPlanBaseline(beforePlan, structuredParsed.data.expectedContentSha256)
      validateWorkspaceInputsForTicket(ticketId, structuredParsed.data.plan)
      const restart = rewindsRuntimeSetup
        ? await prepareExecutionSetupRuntimeRewind(ticketId, () => {
            const current = readExecutionSetupPlan(ticketId)
            assertSetupPlanBaseline(current, structuredParsed.data.expectedContentSha256)
          })
        : null
      const { raw, contentSha256, plan } = saveExecutionSetupPlan(
        ticketId,
        lockExecutionSetupPlanDetectedHooks(ticketId, structuredParsed.data.plan),
        rewindsRuntimeSetup ? undefined : structuredParsed.data.expectedContentSha256,
      )
      writeUserEditReceipt({
        ticketId,
        artifactType: 'execution_setup_plan',
        phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
        action: rewindsRuntimeSetup ? 'save_and_rewind' : 'save',
        editSurface: 'structured',
        statusBeforeEdit: ticket.status,
        statusAfterEdit: getTicketByRef(ticketId)?.status ?? null,
        beforeRaw,
        afterRaw: raw,
        beforeItemCount: beforeCommandCount,
        afterItemCount: countPlanCommands(plan),
        restart,
      })
      return c.json({ success: true, raw, contentSha256, plan, ...buildRouteStatePayload(ticketId) })
    } catch (err) {
      return respondSaveError(err)
    }
  } finally {
    releasePlanningEdit(ticketId, planningLock)
  }
}

export async function handleRegenerateExecutionSetupPlan(c: Context) {
  const ticketId = getTicketParam(c)
  const body = await c.req.json().catch(() => ({}))
  const parsed = regenerateExecutionSetupPlanSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Invalid regenerate payload', details: parsed.error.flatten() }, 400)
  }

  return withTicketMergeLock(ticketId, () => handleRegenerateExecutionSetupPlanLocked(c, parsed.data))
}

async function handleRegenerateExecutionSetupPlanLocked(
  c: Context,
  options: { commentary: string; plan?: ExecutionSetupPlan | null; rawContent?: string | null },
) {
  const ticketId = getTicketParam(c)
  const ticket = getTicketByRef(ticketId)
  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)
  const mockResponse = rejectDisplayOnlyMockTicket(c, ticket)
  if (mockResponse) return mockResponse
  if (!isEditableExecutionSetupPlanStatus(ticket.status)) {
    return c.json({ error: 'Ticket is not waiting for execution setup plan approval or preparing workspace runtime' }, 409)
  }
  // Re-read the status under the per-ticket lock immediately before any
  // restart, artifact write, or workflow event. A concurrent save/cancel may
  // have changed the ticket while the request body was being parsed.
  const rewindsRuntimeSetup = shouldRewindRuntimeSetup(ticket.status)

  // Read current plan before archiving (for context in background generation)
  let currentPlan = options.plan ?? null
  if (!currentPlan && options.rawContent) {
    const normalized = normalizeRawSetupPlanContent(options.rawContent, ticketId)
    if (!normalized.ok) {
      return c.json({ error: 'Invalid raw setup plan draft', details: normalized.error }, 400)
    }
    currentPlan = normalized.value
  }
  if (!currentPlan) {
    currentPlan = readExecutionSetupPlan(ticketId).plan
  }

  const existingNotes = readExecutionSetupPlanNotes(ticketId)

  // Archive old attempts and create fresh generation/approval versions.
  try {
    if (rewindsRuntimeSetup) {
      await prepareExecutionSetupRuntimeRegeneration(ticketId)
    } else {
      await prepareExecutionSetupPlanRestart(ticketId)
    }
  } catch (err) {
    // The router answers these two with their own status.
    if (err instanceof PlanningEditClaimLostError || err instanceof ContainedPathError) throw err
    return c.json({
      error: 'Failed to start execution setup plan regeneration',
      details: getErrorMessage(err),
    }, 500)
  }

  let requestArtifactId: number
  try {
    requestArtifactId = writeExecutionSetupPlanRegenerationRequest(ticketId, {
      commentary: options.commentary,
      currentPlan,
      notes: [...existingNotes, options.commentary],
    })
    ensureActorForTicket(ticketId)
    sendTicketEvent(ticketId, {
      type: 'REGENERATE_EXECUTION_SETUP_PLAN',
      requestArtifactId,
    })
  } catch (err) {
    const errMsg = getErrorMessage(err)
    emitRoutePhaseLog(
      ticketId,
      'GENERATING_EXECUTION_SETUP_PLAN',
      'error',
      `Failed to start background regeneration: ${errMsg}`,
    )
    return c.json({
      error: 'Failed to start execution setup plan regeneration',
      details: errMsg,
    }, 500)
  }

  return c.json({ success: true, ...buildRouteStatePayload(ticketId) })
}
