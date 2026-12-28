import { TicketWorkspaceNotInitializedError } from '../../lib/workflowErrors'
import { eq } from 'drizzle-orm'
import { existsSync, rmSync } from 'node:fs'
import { readFileNoFollowSync } from '../../io/readFile'
import type { PrdDocument } from '../../structuredOutput/types'
import { phaseArtifacts } from '../../db/schema'
import { clearContextCache } from '../../opencode/contextBuilder'
import { clearExecutionSetupState } from '../executionSetup/storage'
import { broadcaster } from '../../sse/broadcaster'
import { getActivePhaseAttempt, getTicketByRef, getTicketContext, getTicketPaths, resolveTicketContainedPath, writeTicketFile } from '../../storage/tickets'
import { upsertLatestPhaseArtifact } from '../../storage/ticketArtifacts'
import { assertExpectedContentSha256 } from '../../lib/artifactApproval'
import { contentSha256 } from '../../lib/contentHash'
import { normalizePrdYamlOutput } from '../../structuredOutput'
import { buildYamlDocument } from '../../structuredOutput/yamlUtils'
import { phaseIntermediate } from '../../workflow/phases/state'
import { nowIso } from '../../lib/dateUtils'

const BEADS_DOWNSTREAM_PHASES = new Set([
  'DRAFTING_BEADS',
  'COUNCIL_VOTING_BEADS',
  'REFINING_BEADS',
  'VERIFYING_BEADS_COVERAGE',
  'EXPANDING_BEADS',
  'WAITING_BEADS_APPROVAL',
])

const BEADS_DOWNSTREAM_ARTIFACT_TYPES = new Set([
  'ui_state:approval_beads',
])

const PRD_APPROVAL_SNAPSHOT_ARTIFACT = 'approval_snapshot:prd'

function getPrdPath(ticketId: string): string {
  const path = resolveTicketContainedPath(ticketId, 'prd.yaml')
  if (!path) {
    throw new TicketWorkspaceNotInitializedError('Ticket workspace not initialized')
  }
  return path
}

function readPrdYaml(ticketId: string): string {
  const prdPath = getPrdPath(ticketId)
  if (!existsSync(prdPath)) {
    throw new Error('PRD artifact not found')
  }
  return readFileNoFollowSync(prdPath)
}

function readInterviewContent(ticketId: string): string {
  const interviewPath = resolveTicketContainedPath(ticketId, 'interview.yaml')
  if (!interviewPath) throw new TicketWorkspaceNotInitializedError('Ticket workspace not initialized')
  if (!existsSync(interviewPath)) throw new Error('Interview artifact not found')
  return readFileNoFollowSync(interviewPath)
}

function normalizePrdDocumentForTicket(ticketId: string, rawContent: string): PrdDocument {
  const ticket = getTicketByRef(ticketId)
  if (!ticket) {
    throw new Error('Ticket not found')
  }

  const interviewContent = readInterviewContent(ticketId)

  const result = normalizePrdYamlOutput(rawContent, {
    ticketId: ticket.externalId,
    interviewContent,
  })
  if (!result.ok) {
    throw new Error(result.error)
  }

  return {
    ...result.value,
    ticket_id: ticket.externalId,
    artifact: 'prd',
  }
}

export function writePrdDocument(
  ticketId: string,
  document: PrdDocument,
  options?: {
    approvalSnapshotRaw?: string
    expectedContentSha256?: string
  },
): string {
  if (options?.expectedContentSha256 !== undefined) {
    assertExpectedContentSha256({
      artifactType: 'prd',
      currentContent: readPrdYaml(ticketId),
      expectedContentSha256: options.expectedContentSha256,
    })
  }
  const nextRaw = buildYamlDocument(document)
  writeTicketFile(ticketId, 'prd.yaml', nextRaw)
  const snapshotRaw = options?.approvalSnapshotRaw ?? nextRaw
  upsertLatestPhaseArtifact(
    ticketId,
    PRD_APPROVAL_SNAPSHOT_ARTIFACT,
    'WAITING_PRD_APPROVAL',
    JSON.stringify({
      raw: snapshotRaw,
      content_sha256: contentSha256(snapshotRaw),
    }),
  )
  return nextRaw
}

export function buildDraftPrdDocumentFromRawContent(
  ticketId: string,
  rawContent: string,
): PrdDocument {
  return toDraftPrdDocument(normalizePrdDocumentForTicket(ticketId, rawContent))
}

export function buildDraftPrdDocumentFromStructuredContent(
  ticketId: string,
  document: PrdDocument,
): PrdDocument {
  return buildDraftPrdDocumentFromRawContent(ticketId, buildYamlDocument(document))
}

export function readPrdDocument(ticketId: string): {
  raw: string
  document: PrdDocument
} {
  const raw = readPrdYaml(ticketId)
  return {
    raw,
    document: normalizePrdDocumentForTicket(ticketId, raw),
  }
}

export function buildApprovedPrdDocument(document: PrdDocument, approvedAt: string, approvedBy = 'user'): PrdDocument {
  return {
    ...document,
    status: 'approved',
    approval: {
      ...document.approval,
      approved_by: approvedBy,
      approved_at: approvedAt,
    },
  }
}

export function toDraftPrdDocument(document: PrdDocument): PrdDocument {
  return {
    ...document,
    status: 'draft',
    approval: {
      ...document.approval,
      approved_by: '',
      approved_at: '',
    },
  }
}

export function approvePrdDocument(ticketId: string, expectedContentSha256: string, approvedBy = 'user'): {
  raw: string
  document: PrdDocument
  contentSha256: string
  storedContentSha256: string
} {
  const current = readPrdDocument(ticketId)
  const reviewedContentSha256 = assertExpectedContentSha256({
    artifactType: 'prd',
    currentContent: current.raw,
    expectedContentSha256,
  })
  const approvedAt = nowIso()
  const document = buildApprovedPrdDocument(current.document, approvedAt, approvedBy)
  const raw = writePrdDocument(ticketId, document, {
    approvalSnapshotRaw: current.raw,
    expectedContentSha256,
  })
  const storedContentSha256 = contentSha256(raw)
  upsertLatestPhaseArtifact(
    ticketId,
    'approval_receipt',
    'WAITING_PRD_APPROVAL',
    JSON.stringify({
      approved_by: approvedBy,
      approved_at: approvedAt,
      artifact_type: 'prd',
      phase: 'WAITING_PRD_APPROVAL',
      content_sha256: reviewedContentSha256,
      stored_content_sha256: storedContentSha256,
    }),
  )
  return {
    raw,
    document,
    contentSha256: reviewedContentSha256,
    storedContentSha256,
  }
}

export function invalidateDownstreamBeadsArtifacts(ticketId: string): {
  removedArtifacts: number
  removedFiles: string[]
  invalidatedPhases: string[]
} {
  const ticketContext = getTicketContext(ticketId)
  if (!ticketContext) {
    throw new Error('Ticket not found')
  }

  const removedFiles: string[] = []
  const ticketPaths = getTicketPaths(ticketId)
  if (ticketPaths) {
    const beadsDir = resolveTicketContainedPath(ticketId, 'beads', 'remove')!
    if (existsSync(beadsDir)) {
      rmSync(beadsDir, { recursive: true, force: true })
      removedFiles.push(beadsDir)
    }
  }

  const executionSetupInvalidation = clearExecutionSetupState(ticketId)
  removedFiles.push(...executionSetupInvalidation.removedFiles)

  const artifacts = ticketContext.projectDb
    .select()
    .from(phaseArtifacts)
    .where(eq(phaseArtifacts.ticketId, ticketContext.localTicketId))
    .all()

  let removedArtifacts = 0
  for (const artifact of artifacts) {
    const artifactType = artifact.artifactType ?? ''
    if (!BEADS_DOWNSTREAM_PHASES.has(artifact.phase) && !BEADS_DOWNSTREAM_ARTIFACT_TYPES.has(artifactType)) {
      continue
    }
    if (BEADS_DOWNSTREAM_PHASES.has(artifact.phase)) {
      const activeAttempt = getActivePhaseAttempt(ticketId, artifact.phase)
      if (activeAttempt != null && artifact.phaseAttempt !== activeAttempt) {
        continue
      }
    }
    ticketContext.projectDb
      .delete(phaseArtifacts)
      .where(eq(phaseArtifacts.id, artifact.id))
      .run()
    removedArtifacts += 1
  }

  phaseIntermediate.delete(`${ticketId}:beads`)
  clearContextCache(ticketId)

  removedArtifacts += executionSetupInvalidation.removedArtifacts

  if (removedArtifacts > 0 || removedFiles.length > 0) {
    broadcaster.broadcast(ticketId, 'artifact_change', {
      ticketId,
      invalidated: true,
      reason: 'prd_edit',
      removedArtifacts,
      removedFiles,
    })
  }

  return {
    removedArtifacts,
    removedFiles,
    invalidatedPhases: [...BEADS_DOWNSTREAM_PHASES],
  }
}

export function savePrdDocument(
  ticketId: string,
  document: PrdDocument,
  expectedContentSha256: string,
  options: { skipInvalidation?: boolean } = {},
): {
  raw: string
  document: PrdDocument
  invalidation: { removedArtifacts: number; removedFiles: string[]; invalidatedPhases: string[] }
} {
  const raw = writePrdDocument(ticketId, document, { expectedContentSha256 })
  const invalidation = options.skipInvalidation
    ? { removedArtifacts: 0, removedFiles: [], invalidatedPhases: [] }
    : invalidateDownstreamBeadsArtifacts(ticketId)
  return { raw, document, invalidation }
}

export function saveApprovedPrdDocument(
  ticketId: string,
  document: PrdDocument,
  expectedContentSha256: string,
  options: { skipInvalidation?: boolean } = {},
): {
  raw: string
  document: PrdDocument
  invalidation: { removedArtifacts: number; removedFiles: string[]; invalidatedPhases: string[] }
} {
  return savePrdDocument(ticketId, buildApprovedPrdDocument(document, nowIso()), expectedContentSha256, options)
}
