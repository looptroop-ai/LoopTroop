import { rmSync } from 'node:fs'
import * as yaml from 'js-yaml'
import { isTerminalWorkflowStatus } from '@shared/workflowMeta'
import { getTicketByRef, readTicketFile, resolveTicketContainedPath, writeTicketFile, listTickets, type PublicTicket } from './ticketQueries'
import { getErrorMessage } from '@shared/typeGuards'

function buildRuntimeProjection(ticket: PublicTicket) {
  return {
    ticket: {
      id: ticket.id,
      externalId: ticket.externalId,
      title: ticket.title,
      status: ticket.status,
      completionDisposition: ticket.completionDisposition,
      previousStatus: ticket.previousStatus ?? null,
      errorMessage: ticket.errorMessage ?? null,
      updatedAt: ticket.updatedAt,
    },
    runtime: {
      baseBranch: ticket.runtime.baseBranch,
      currentBead: ticket.runtime.currentBead,
      completedBeads: ticket.runtime.completedBeads,
      totalBeads: ticket.runtime.totalBeads,
      percentComplete: ticket.runtime.percentComplete,
      maxIterationsPerBead: ticket.runtime.maxIterationsPerBead,
      activeBeadId: ticket.runtime.activeBeadId,
      activeBeadIteration: ticket.runtime.activeBeadIteration,
      lastFailedBeadId: ticket.runtime.lastFailedBeadId,
      beadsDiagnostics: ticket.runtime.beadsDiagnostics,
      candidateCommitSha: ticket.runtime.candidateCommitSha,
      preSquashHead: ticket.runtime.preSquashHead,
      finalTestStatus: ticket.runtime.finalTestStatus,
      prNumber: ticket.runtime.prNumber,
      prUrl: ticket.runtime.prUrl,
      prState: ticket.runtime.prState,
      prHeadSha: ticket.runtime.prHeadSha,
      eta: ticket.runtime.eta,
    },
    availableActions: ticket.availableActions,
    beads: (ticket.runtime.beads ?? []).map((bead) => ({
      id: bead.id,
      title: bead.title,
      status: bead.status,
      iteration: bead.iteration,
      failedIterationNotes: bead.failedIterationNotes ?? [],
      userRetryNotes: bead.userRetryNotes ?? [],
      finalizationFailureNotes: bead.finalizationFailureNotes ?? [],
      startedAt: bead.startedAt ?? null,
      updatedAt: bead.updatedAt ?? null,
    })),
  }
}

export function syncTicketRuntimeProjection(ticketOrRef: PublicTicket | string): void {
  const ticket = typeof ticketOrRef === 'string' ? getTicketByRef(ticketOrRef) : ticketOrRef
  if (!ticket) return

  const statePath = resolveTicketContainedPath(ticket.id, 'runtime/state.yaml', isTerminalWorkflowStatus(ticket.status) ? 'remove' : 'read')
  if (!statePath) return

  if (isTerminalWorkflowStatus(ticket.status)) {
    rmSync(statePath, { force: true })
    return
  }

  const projection = yaml.dump(buildRuntimeProjection(ticket), {
    noRefs: true,
    lineWidth: 120,
    sortKeys: false,
  })
  // Startup rebuilds every open ticket and most have not changed; each durable write costs several fsyncs.
  if (isProjectionCurrent(ticket.id, projection)) return
  writeTicketFile(ticket.id, 'runtime/state.yaml', projection)
}

function isProjectionCurrent(ticketRef: string, projection: string): boolean {
  try {
    return readTicketFile(ticketRef, 'runtime/state.yaml') === projection
  } catch {
    // Unreadable: writing replaces it, or reports why it cannot.
    return false
  }
}

export function rebuildTicketRuntimeProjections(): number {
  const tickets = listTickets()
  let rebuilt = 0
  for (const ticket of tickets) {
    try {
      syncTicketRuntimeProjection(ticket)
      rebuilt++
    } catch (error) {
      console.warn(`[startup] Skipped runtime projection for ${ticket.id}: ${getErrorMessage(error)}`)
    }
  }
  return rebuilt
}
