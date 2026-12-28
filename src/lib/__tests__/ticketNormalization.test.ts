import { describe, expect, it, vi } from 'vitest'
import {
  normalizeTicketListResponse,
  normalizeTicketPatch,
  normalizeTicketResponse,
} from '../ticketNormalization'

function wirePayload(overrides: Record<string, unknown> = {}) {
  return {
    id: '1:NORM-1',
    externalId: 'NORM-1',
    projectId: 1,
    title: 'Normalise at the boundary',
    status: 'CODING',
    createdAt: '2026-09-01T10:00:00.000Z',
    updatedAt: '2026-09-01T10:05:00.000Z',
    ...overrides,
  }
}

describe('normalizeTicketResponse', () => {
  it('refuses a payload that is not a ticket', () => {
    // A cast cannot catch API drift, which is the whole reason the raw shape is
    // written down separately from the view model.
    expect(() => normalizeTicketResponse(null)).toThrow('was not an object')
    expect(() => normalizeTicketResponse([])).toThrow('was not an object')
    expect(() => normalizeTicketResponse({ status: 'CODING' })).toThrow('carried no id')
    expect(() => normalizeTicketResponse({ id: '1:X-1' })).toThrow('carried no status')
    expect(() => normalizeTicketResponse({ id: '1:X-1', status: '' })).toThrow('carried no status')
  })

  it('keeps valid runtime ETA shapes and drops malformed ones', () => {
    for (const basis of ['history', 'current', 'default'] as const) {
      const eta = { bestMs: 1, likelyMs: 2, worstMs: 3, basis }
      expect(normalizeTicketResponse(wirePayload({ runtime: { eta } })).runtime.eta).toEqual(eta)
    }

    const invalidEtas = [
      null,
      'not-an-eta',
      [],
      { bestMs: Number.NaN, likelyMs: 2, worstMs: 3, basis: 'history' },
      { bestMs: 1, likelyMs: Number.POSITIVE_INFINITY, worstMs: 3, basis: 'history' },
      { bestMs: 1, likelyMs: 2, worstMs: '3', basis: 'history' },
      { bestMs: 1, likelyMs: 2, worstMs: 3, basis: 'planned' },
    ]

    for (const eta of invalidEtas) {
      expect(normalizeTicketResponse(wirePayload({ runtime: { eta } })).runtime.eta).toBeNull()
    }
  })

  it('preserves known final-test and PR states and falls back for unknown values', () => {
    for (const finalTestStatus of ['passed', 'failed'] as const) {
      expect(normalizeTicketResponse(wirePayload({ runtime: { finalTestStatus } })).runtime.finalTestStatus)
        .toBe(finalTestStatus)
    }
    for (const prState of ['draft', 'open', 'merged', 'closed'] as const) {
      expect(normalizeTicketResponse(wirePayload({ runtime: { prState } })).runtime.prState).toBe(prState)
    }

    const ticket = normalizeTicketResponse(wirePayload({
      status: 'CODING',
      runtime: { finalTestStatus: 'running', prState: 'queued' },
    }))

    expect(ticket.status).toBe('CODING')
    expect(ticket.runtime.finalTestStatus).toBe('pending')
    expect(ticket.runtime.prState).toBeNull()
  })

  it('fills a missing runtime from the ticket\'s own bead columns', () => {
    const ticket = normalizeTicketResponse(wirePayload({
      currentBead: 2,
      totalBeads: 5,
      percentComplete: 40,
    }))

    expect(ticket.runtime.currentBead).toBe(2)
    expect(ticket.runtime.totalBeads).toBe(5)
    expect(ticket.runtime.percentComplete).toBe(40)
    expect(ticket.runtime.beads).toEqual([])
    expect(ticket.availableActions).toEqual([])
    expect(ticket.lockedCouncilMembers).toEqual([])
    expect(ticket.cleanup).toEqual({ status: null, errorCount: 0, latestReportArtifactId: null, errors: [] })
  })

  it('keeps a bead\'s completedAt and Manual QA origin', () => {
    // Both existed on the payload and on the type, and both were dropped by the
    // mapper — so a QA-fix bead rendered as an ordinary one and log grouping
    // never showed its origin badge.
    const ticket = normalizeTicketResponse(wirePayload({
      runtime: {
        beads: [{
          id: 'bead-1',
          title: 'Fix the importer',
          targetFiles: ['/outside/settings.json', 'src/local.json', null, 42, 'bad\npath'],
          externalTargetFiles: ['src/local.json', null, 'bad\npath'],
          status: 'completed',
          iteration: 1,
          completedAt: '2026-09-01T10:04:00.000Z',
          qaOrigin: {
            actionId: 'qa:1',
            sourceTicketId: '1:QA-9',
            sourceTicketExternalId: 'QA-9',
            version: 2,
            sourceItems: [{
              itemId: 'item-1',
              behavior: 'Upload a file',
              observation: 'It hung',
              expectedResult: 'It uploads',
            }],
            imageDelivery: 'attached',
          },
        }],
      },
    }))

    const bead = ticket.runtime.beads?.[0]
    expect(bead?.targetFiles).toEqual(['/outside/settings.json', 'src/local.json'])
    expect(bead?.externalTargetFiles).toEqual(['src/local.json'])
    expect(bead?.completedAt).toBe('2026-09-01T10:04:00.000Z')
    expect(bead?.qaOrigin?.version).toBe(2)
    expect(bead?.qaOrigin?.sourceTicketExternalId).toBe('QA-9')
    // The origin card indexes into these without guarding, so they must be
    // arrays even when the payload omitted them.
    expect(bead?.qaOrigin?.sourceItems[0]?.evidence).toEqual([])
    expect(bead?.qaOrigin?.sourceItems[0]?.links).toEqual([])
  })

  it('normalizes tracker damage diagnostics without trusting malformed values', () => {
    const ticket = normalizeTicketResponse(wirePayload({
      runtime: {
        beadsDiagnostics: {
          malformedLines: [4, 4, 0, '5'],
          unrepresentableLines: [7.5, 8, -1],
          readError: 'EISDIR: tracker path is a directory',
        },
        beads: [{ id: 'bead-1', title: 'Keep this row', status: 'pending', iteration: 0 }],
      },
    }))

    expect(ticket.runtime.beads?.map((bead) => bead.id)).toEqual(['bead-1'])
    expect(ticket.runtime.beadsDiagnostics).toEqual({
      malformedLines: [4],
      unrepresentableLines: [8],
      readError: 'EISDIR: tracker path is a directory',
    })
  })

  it('drops a Manual QA origin it cannot build an evidence URL from', () => {
    const ticket = normalizeTicketResponse(wirePayload({
      runtime: {
        beads: [{ id: 'bead-1', title: 'x', status: 'pending', iteration: 0, qaOrigin: { version: 2 } }],
      },
    }))

    expect(ticket.runtime.beads?.[0]?.qaOrigin).toBeNull()
  })

  it('filters malformed nested Manual QA source items, evidence, and links', () => {
    const ticket = normalizeTicketResponse(wirePayload({
      runtime: {
        beads: [{
          id: 'bead-1',
          title: 'x',
          status: 'pending',
          iteration: 0,
          qaOrigin: {
            sourceTicketId: '1:QA-9',
            sourceTicketExternalId: 9,
            actionId: 42,
            version: 2,
            imageDelivery: 'unknown',
            sourceItems: [
              null,
              { itemId: '' },
              {
                itemId: 'item-1',
                lineageId: 7,
                behavior: 42,
                observation: null,
                expectedResult: ['not text'],
                evidence: [
                  null,
                  {},
                  { id: 7 },
                  { id: 'evidence-1', originalName: 9, mediaType: null, size: '4', sha256: 3, relativePath: {} },
                ],
                links: [null, {}, { id: 7, url: 'https://example.test' }, { id: 'link-1', url: 'https://example.test', label: 9 }],
              },
            ],
          },
        }],
      },
    }))

    expect(ticket.runtime.beads?.[0]?.qaOrigin).toEqual({
      schemaVersion: 1,
      actionId: '',
      sourceTicketId: '1:QA-9',
      sourceTicketExternalId: '1:QA-9',
      version: 2,
      sourceItems: [{
        itemId: 'item-1',
        lineageId: 'item-1',
        behavior: '',
        observation: '',
        expectedResult: '',
        evidence: [{
          id: 'evidence-1',
          originalName: 'evidence-1',
          mediaType: 'application/octet-stream',
          size: 0,
          sha256: '',
          relativePath: '',
        }],
        links: [{ id: 'link-1', url: 'https://example.test' }],
      }],
    })
  })

  it('keeps only actions this client can dispatch', () => {
    const ticket = normalizeTicketResponse(wirePayload({
      availableActions: ['cancel', 'teleport', 'retry', 42, ''],
    }))

    expect(ticket.availableActions).toEqual(['cancel', 'retry'])
  })

  it('states error-occurrence ids as strings, the way every key and comparison uses them', () => {
    const ticket = normalizeTicketResponse(wirePayload({
      status: 'BLOCKED_ERROR',
      activeErrorOccurrenceId: 7,
      errorOccurrences: [
        { id: 7, occurrenceNumber: 1, occurredAt: '2026-09-01T10:01:00.000Z' },
        { id: 8, occurrenceNumber: 2, occurredAt: '2026-09-01T10:02:00.000Z' },
      ],
    }))

    expect(ticket.activeErrorOccurrenceId).toBe('7')
    expect(ticket.errorOccurrences?.map((occurrence) => occurrence.id)).toEqual(['7', '8'])
  })
})

describe('normalizeTicketListResponse', () => {
  it('refuses anything that is not a list', () => {
    expect(() => normalizeTicketListResponse({ tickets: [] })).toThrow('was not an array')
  })

  it('normalises each entry', () => {
    const tickets = normalizeTicketListResponse([wirePayload(), wirePayload({ id: '1:NORM-2' })])

    expect(tickets).toHaveLength(2)
    expect(tickets[1]?.runtime.baseBranch).toBe('unknown')
  })

  it('skips one malformed row and keeps the valid rows', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    expect(normalizeTicketListResponse([wirePayload(), { id: '1:BROKEN' }, wirePayload({ id: '1:NORM-2' })]).map((ticket) => ticket.id))
      .toEqual(['1:NORM-1', '1:NORM-2'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Skipping malformed ticket at index 1'), expect.any(Error))

    warn.mockRestore()
  })
})

describe('normalizeTicketPatch', () => {
  it('leaves out a field the response did not carry', () => {
    // The patch is merged over a cached ticket. Completing it here would
    // overwrite a good runtime with zeroes the moment a route answered without
    // one.
    const patch = normalizeTicketPatch({ id: '1:NORM-1', status: 'WAITING_PR_REVIEW' })

    expect(patch).not.toBeNull()
    expect(patch && 'runtime' in patch).toBe(false)
    expect(patch && 'availableActions' in patch).toBe(false)
    expect(patch && 'cleanup' in patch).toBe(false)
  })

  // The patch is an allow-list: a field it leaves out is silently dropped from live updates.
  it('carries the unattended mode fields', () => {
    const fields = { unattendedOverride: true, effectiveUnattendedEnabled: true, effectiveUnattendedSource: 'ticket' }

    expect(normalizeTicketPatch({ id: '1:NORM-1', ...fields })).toMatchObject(fields)
    expect(normalizeTicketPatch({ id: '1:NORM-1', effectiveUnattendedSource: 'nobody' })).not.toHaveProperty('effectiveUnattendedSource')
    // Inherit is stored as null, and dropping it would leave the old On or Off in the cache.
    const inherited = { manualQaOverride: null, aiQuestionsOverride: null, unattendedOverride: null }
    expect(normalizeTicketPatch({ id: '1:NORM-1', ...inherited })).toMatchObject(inherited)
  })

  it('carries the Fast Track fields', () => {
    const fields = {
      fastTrackOverride: true,
      fastTrackInterviewOverride: false,
      effectiveFastTrackEnabled: true,
      effectiveFastTrackSource: 'project',
      effectiveFastTrackInterviewEnabled: false,
      effectiveFastTrackInterviewSource: 'profile',
    }

    expect(normalizeTicketPatch({ id: '1:NORM-1', ...fields })).toMatchObject(fields)
    expect(normalizeTicketPatch({ id: '1:NORM-1', effectiveFastTrackSource: 'nobody' })).not.toHaveProperty('effectiveFastTrackSource')
    const inherited = { fastTrackOverride: null, fastTrackInterviewOverride: null }
    expect(normalizeTicketPatch({ id: '1:NORM-1', ...inherited })).toMatchObject(inherited)
  })

  it('normalises the fields it does carry', () => {
    const patch = normalizeTicketPatch({
      id: '1:NORM-1',
      status: 'BLOCKED_ERROR',
      availableActions: ['retry', 'teleport'],
      activeErrorOccurrenceId: 3,
      runtime: { totalBeads: 4 },
    })

    expect(patch?.availableActions).toEqual(['retry'])
    expect(patch?.activeErrorOccurrenceId).toBe('3')
    expect(patch?.runtime?.totalBeads).toBe(4)
  })

  it('retains optional ticket metadata carried by a full mutation response', () => {
    const patch = normalizeTicketPatch({
      id: '1:NORM-1',
      pendingQuestions: {
        requestCount: 1,
        requestIds: ['session:req'],
        questionCount: 2,
        deadlineAt: null,
        stoppedAt: null,
      },
      manualQa: {
        activeVersion: 2,
        completedRoundCount: 1,
        latestOutcome: 'passed',
        artifactAvailability: { checklist: true, results: true, coverage: false, summary: true },
      },
      manualQaOrigin: {
        schemaVersion: 1,
        source: 'manual_qa_improvement',
        originId: 'origin-1',
        actionId: 'action-1',
        sourceTicketId: '1:SOURCE-1',
        sourceTicketExternalId: 'SOURCE-1',
        sourceProjectId: 1,
        sourceVersion: 2,
        sourceItemIds: ['item-1'],
        sourceItemTitles: ['Check one'],
        resultType: 'improvement',
        relatedPrdRefs: [],
        relatedBeadRefs: [],
        evidenceRefs: [],
        omittedEvidence: [],
        titleSha256: 'hash',
        descriptionSha256: 'hash',
        omittedFields: [],
        imageEvidenceMode: 'references_only',
        createdAt: '2026-09-01T00:00:00.000Z',
      },
      effectiveGitHookPolicy: 'validate_required',
      effectiveGitHookPolicySource: 'project',
      lockedCouncilMemberVariants: { 'openai/gpt-5': 'high' },
      runtime: {
        beadsDiagnostics: { malformedLines: [3], unrepresentableLines: [7], readError: 'beads file unreadable' },
      },
    })

    expect(patch).toMatchObject({
      pendingQuestions: { requestCount: 1, requestIds: ['session:req'], questionCount: 2 },
      manualQa: { activeVersion: 2, latestOutcome: 'passed' },
      manualQaOrigin: { originId: 'origin-1', sourceVersion: 2 },
      effectiveGitHookPolicy: 'validate_required',
      effectiveGitHookPolicySource: 'project',
      lockedCouncilMemberVariants: { 'openai/gpt-5': 'high' },
    })
    expect((patch?.runtime as Record<string, unknown>)?.beadsDiagnostics).toEqual({
      malformedLines: [3],
      unrepresentableLines: [7],
      readError: 'beads file unreadable',
    })
  })

  it('does not replace cached arrays with malformed partial values', () => {
    const patch = normalizeTicketPatch({
      id: '1:NORM-1',
      availableActions: null,
      lockedCouncilMembers: 'not-an-array',
    })

    expect(patch && 'availableActions' in patch).toBe(false)
    expect(patch && 'lockedCouncilMembers' in patch).toBe(false)
    expect(normalizeTicketPatch({ id: '1:NORM-1', availableActions: ['future_action'], lockedCouncilMembers: [42] }))
      .toEqual({ id: '1:NORM-1' })
    expect(normalizeTicketPatch({ id: '1:NORM-1', availableActions: [], lockedCouncilMembers: [] }))
      .toMatchObject({ availableActions: [], lockedCouncilMembers: [] })
  })

  it('refuses a payload with no id, which cannot address a cache entry', () => {
    expect(normalizeTicketPatch(undefined)).toBeNull()
    expect(normalizeTicketPatch({ status: 'CODING' })).toBeNull()
  })
})

describe('normalizeTicketPatch runtime', () => {
  it('keeps only the runtime keys the response carried', () => {
    // `getTicketRuntime` always answers with a complete runtime, which is right
    // for a read and wrong for a patch: merged over the cached ticket it would
    // blank the bead list, the PR state and the ETA.
    const patch = normalizeTicketPatch({ id: '1:NORM-1', runtime: { totalBeads: 4 } })

    expect(patch?.runtime).toEqual({ totalBeads: 4 })
    expect(patch?.runtime && 'beads' in patch.runtime).toBe(false)
    expect(patch?.runtime && 'eta' in patch.runtime).toBe(false)
    expect(patch?.runtime && 'prState' in patch.runtime).toBe(false)
  })

  it('keeps nullable pull-request runtime fields when a patch carries them', () => {
    const patch = normalizeTicketPatch({
      id: '1:NORM-1',
      runtime: { prUrl: 'https://github.com/example/repo/pull/4', prHeadSha: null },
    })

    expect(patch?.runtime).toEqual({
      prUrl: 'https://github.com/example/repo/pull/4',
      prHeadSha: null,
    })
  })

  it('still normalises the values of the keys it keeps', () => {
    const patch = normalizeTicketPatch({
      id: '1:NORM-1',
      runtime: { totalBeads: 'four', beads: [{ id: 'b1', title: 'One', status: 'done', iteration: 1 }] },
    })

    expect(patch?.runtime && 'totalBeads' in patch.runtime).toBe(false)
    expect(patch?.runtime?.beads).toHaveLength(1)
  })

  it('keeps valid nested patch fields without inventing defaults', () => {
    const patch = normalizeTicketPatch({
      id: '1:NORM-1',
      runtime: { currentBead: 2, totalBeads: 'four' },
      pendingQuestions: { requestCount: 3 },
      manualQa: { artifactAvailability: { checklist: true } },
      implementationTiming: { activeDurationMs: 120 },
    })

    expect(patch?.runtime).toEqual({ currentBead: 2 })
    expect(patch?.pendingQuestions).toEqual({ requestCount: 3 })
    expect(patch?.manualQa).toEqual({ artifactAvailability: { checklist: true } })
    expect(patch?.implementationTiming).toEqual({ activeDurationMs: 120 })
  })
})

describe('required scalars', () => {
  it('substitutes a safe value rather than rejecting the whole ticket', () => {
    // A drifted field costs its own widget, not the board. `id` and `status`
    // are the two that still throw, because neither has a usable substitute.
    const ticket = normalizeTicketResponse({
      id: '1:NORM-1',
      status: 'CODING',
      externalId: 42,
      projectId: 'one',
      title: null,
      createdAt: undefined,
      implementationTiming: 'not an object',
    })

    expect(ticket.externalId).toBe('1:NORM-1')
    expect(ticket.projectId).toBe(0)
    expect(ticket.title).toBe('Untitled ticket')
    expect(ticket.createdAt).toBe('')
    expect(ticket.implementationTiming.activeDurationMs).toBe(0)
    expect(ticket.implementationTiming.startedAt).toBeNull()
  })

  it('leaves a well-formed payload untouched', () => {
    const ticket = normalizeTicketResponse(wirePayload({
      externalId: 'NORM-1',
      projectId: 3,
      title: 'Real title',
      implementationTiming: { activeDurationMs: 120, startedAt: '2026-09-01T10:00:00.000Z' },
    }))

    expect(ticket.externalId).toBe('NORM-1')
    expect(ticket.projectId).toBe(3)
    expect(ticket.title).toBe('Real title')
    expect(ticket.implementationTiming.activeDurationMs).toBe(120)
  })
})

describe('normalizeTicketPatch validation', () => {
  it('drops a field the response got wrong rather than spreading it through', () => {
    // The raw spread copies the payload wholesale and the conditional keys only
    // ever add, so anything invalid survived unless it is removed. A numeric
    // status reaches `getStatusBadgeClasses`, which calls `startsWith` on it.
    const patch = normalizeTicketPatch({
      id: '1:NORM-1',
      status: 123,
      previousStatus: { was: 'CODING' },
      runtime: 'not an object',
      errorOccurrences: 'not a list',
    })

    expect(patch).not.toBeNull()
    expect(patch && 'status' in patch).toBe(false)
    expect(patch && 'previousStatus' in patch).toBe(false)
    expect(patch && 'runtime' in patch).toBe(false)
    expect(patch && 'errorOccurrences' in patch).toBe(false)
  })

  it('keeps an explicit null previousStatus, which is a real value', () => {
    const patch = normalizeTicketPatch({ id: '1:NORM-1', previousStatus: null })

    expect(patch?.previousStatus).toBeNull()
  })

  it('drops invalid patch scalars without dropping valid fields', () => {
    const patch = normalizeTicketPatch({ id: '1:NORM-1', status: 'CODING', title: 42, projectId: 'one' })

    expect(patch).toEqual({ id: '1:NORM-1', status: 'CODING' })
  })

  it('preserves cached values when a partial array has no valid entries', () => {
    const patch = normalizeTicketPatch({
      id: '1:NORM-1',
      status: '',
      errorOccurrences: [{ id: { value: 7 } }],
    })

    expect(patch).toEqual({ id: '1:NORM-1' })
  })

  it('does not coerce an object into an active occurrence id', () => {
    const ticket = normalizeTicketResponse(wirePayload({ activeErrorOccurrenceId: { id: 7 } }))
    const patch = normalizeTicketPatch({ id: '1:NORM-1', activeErrorOccurrenceId: { id: 7 } })

    expect(ticket.activeErrorOccurrenceId).toBeNull()
    expect(patch && 'activeErrorOccurrenceId' in patch).toBe(false)
  })
})
