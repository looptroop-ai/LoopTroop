import { memo, useCallback, useContext, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { AlertTriangle, FileText, Loader2 } from 'lucide-react'
import { ErrorBoundary } from '@/components/shared/ErrorBoundary'
import { getModelDisplayName } from '@/components/shared/modelBadgeUtils'
import { useTicketArtifactBundle, type TicketArtifactCollectionState, type TicketArtifactQueryScope } from '@/hooks/useTicketArtifacts'
import { useQuery } from '@tanstack/react-query'
import { describeQueryError, throwIfNotOk } from '@/lib/fetchError'
import { QUERY_STALE_TIME_5M } from '@/lib/constants'
import { QueryErrorNotice } from '@/components/shared/QueryErrorNotice'
import { getFocusable } from '@/hooks/useDialogFocus'
import {
  buildCouncilMemberArtifacts,
  buildFullAnswerMemberArtifacts,
  getCouncilAction,
  getDraftingRoundMeta,
} from './councilArtifacts'
import { CouncilMemberControlContext, getDraftMemberControl, type CouncilMemberControlScope } from './councilMemberControl'
import { CouncilMemberDialogControls } from './CouncilMemberControls'
import type { ArtifactDef, CouncilOutcome, ViewingArtifact, ViewingArtifactSelection } from './phaseArtifactTypes'
import {
  tryParseCouncilResult,
  tryParseStructuredContent,
  extractDraftDetail,
  extractCompiledInterviewDetail,
  extractCanonicalInterviewDetail,
  buildFinalInterviewArtifactContent,
  buildFinalRefinementArtifactContent,
  buildCoverageArtifactContent,
  getArtifactSourcePhases,
  getArtifactTargetPhases,
  parseRefinementArtifact,
  parseExecutionSetupPlanReport,
  parseExecutionSetupProfile,
  parseExecutionSetupRuntimeReport,
  parsePullRequestReport,
  resolveStaticArtifact,
  shouldCollapseVotingMemberArtifacts,
} from './phaseArtifactTypes'
import {
  CANDIDATE_DIFF_ARTIFACT,
  CANDIDATE_FILE_AUDIT_ARTIFACT,
} from '@shared/candidateFileAudit'
import {
  buildUiArtifactCompanionArtifactType,
} from '@shared/artifactCompanions'
import {
  mergeDraftArtifactContent,
  mergeManualQaChecklistArtifactContent,
  mergeVoteArtifactContent,
  unwrapArtifactCompanionPayloadContent,
} from './artifactCompanionUtils'
import { ArtifactContent, RawContentView, InterviewAnswersView, PrdDraftView } from './ArtifactContentViewer'
import { ArtifactList } from './ArtifactList'
import { ArtifactTypeFilter } from './ArtifactTypeFilter'
import { getSupplementalArtifacts } from './supplementalArtifacts'
import { getBeadCommitsDiffStats, serializeBeadCommitsDiffContent } from './diffUtils'
import { isRecord } from '@shared/typeGuards'
import { apiTicketPath } from '@/lib/apiPaths'
import { estimateTokens } from '@shared/tokenEstimate'

// Re-export viewer components so existing imports from this module continue to work
export { RawContentView, InterviewAnswersView, PrdDraftView }

function attachCandidateFileAuditToPullRequestReport(reportContent: string | null | undefined, auditContent: string | null | undefined): string | null {
  if (!reportContent) return null
  if (!auditContent?.trim()) return reportContent

  const report = tryParseStructuredContent(reportContent)
  if (!isRecord(report) || 'candidateFileAudit' in report) return reportContent

  const audit = tryParseStructuredContent(auditContent)
  if (!isRecord(audit)) return reportContent

  return JSON.stringify({
    ...report,
    candidateFileAudit: audit,
  }, null, 2)
}

function extractCandidateDiffPatch(content: string | null | undefined): string | null {
  if (!content?.trim()) return null
  const parsed = tryParseStructuredContent(content)
  if (isRecord(parsed) && typeof parsed.patch === 'string' && parsed.patch.trim()) {
    return parsed.patch.trim()
  }
  return content.trim()
}

interface PhaseArtifactsPanelProps {
  phase: string
  isCompleted: boolean
  ticketId?: string
  councilMemberCount?: number
  councilMemberNames?: string[]
  prefixElement?: React.ReactNode
  artifactState?: TicketArtifactCollectionState
}

interface BeadCommitMetadata {
  id: string
  title: string
  priority: number
}

/**
 * Puts focus on the dialog itself rather than its first button. With member
 * controls showing, that button is often Stop, and a focused trigger opens its
 * tooltip: a working model's dialog would open with Stop highlighted. Artifact
 * content has the same trap: a copy button can be the first focusable element,
 * and focus alone opens its tooltip even though nothing was hovered.
 */
function focusDialogItself(event: Event) {
  event.preventDefault()
  if (event.target instanceof HTMLElement) event.target.focus()
}

/**
 * Radix wraps Shift+Tab only from the first control. From the dialog itself
 * the browser would move focus out, Radix would pull it back, and backward
 * Tab would do nothing until the reader pressed Tab once; go to the last
 * control instead, as a wrap from the start would.
 */
function shiftTabFromDialogItself(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key !== 'Tab' || !event.shiftKey || event.target !== event.currentTarget) return
  const last = getFocusable([event.currentTarget]).at(-1)
  if (!last) return
  event.preventDefault()
  last.focus()
}

function normalizeBeadCommitMetadata(value: unknown): BeadCommitMetadata | null {
  if (!isRecord(value)) return null
  const { id, title, priority } = value
  if (typeof id !== 'string' || !id.trim() || typeof title !== 'string' || !title.trim()) return null
  if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1) return null
  return { id, title, priority }
}

// Memoized because CodingView renders on every streamed log line, and the chips below re-read whole diffs.
export const PhaseArtifactsPanel = memo(function PhaseArtifactsPanel({ phase, isCompleted, ticketId, councilMemberCount = 3, councilMemberNames, prefixElement, artifactState }: PhaseArtifactsPanelProps) {
  const supplementalArtifacts = useMemo(() => getSupplementalArtifacts(phase, isCompleted), [phase, isCompleted])
  const [viewingSelection, setViewingSelection] = useState<ViewingArtifactSelection | null>(null)
  // Without a bundle from the parent, load the same source phases the review and
  // council views pass in, not every artifact the ticket ever produced.
  const internalScopes = useMemo<TicketArtifactQueryScope[]>(
    () => (artifactState ? [] : getArtifactSourcePhases(phase).map((sourcePhase) => ({ phase: sourcePhase }))),
    [artifactState, phase],
  )
  const internalArtifactState = useTicketArtifactBundle(artifactState ? undefined : ticketId, internalScopes)
  const resolvedArtifactState = artifactState ?? internalArtifactState
  const dbArtifacts = useMemo(() => resolvedArtifactState.artifacts ?? [], [resolvedArtifactState.artifacts])
  const artifactErrorMessage = describeQueryError(resolvedArtifactState.error) ?? 'The artifact request failed.'

  // Bead titles and priorities that label the per-bead diffs. A query rather than
  // an effect writing state: a failed request used to blank the labels it had
  // already collected, so a hiccup while the dialog was open silently downgraded
  // named commits to bare ids with nothing saying why.
  const { data: beadCommitMetadata } = useQuery({
    queryKey: ['bead-commit-metadata', ticketId],
    queryFn: async ({ signal }): Promise<BeadCommitMetadata[]> => {
      const response = await fetch(apiTicketPath(ticketId!, 'beads'), { signal })
      await throwIfNotOk(response, 'Failed to load bead metadata')
      const payload: unknown = await response.json()
      return Array.isArray(payload)
        ? payload.map(normalizeBeadCommitMetadata).filter((bead): bead is BeadCommitMetadata => bead !== null)
        : []
    },
    enabled: Boolean(ticketId) && viewingSelection?.kind === 'supplemental' && viewingSelection.id === 'bead-commits',
    staleTime: QUERY_STALE_TIME_5M,
  })

  const beadCommitMetadataById = useMemo(
    () => new Map((beadCommitMetadata ?? []).map((bead) => [bead.id, bead])),
    [beadCommitMetadata],
  )

  const reversedArtifacts = useMemo(() => [...dbArtifacts].reverse(), [dbArtifacts])
  const configuredMembers = useMemo(() => councilMemberNames ?? [], [councilMemberNames])
  const memberArtifacts = useMemo(
    () => buildCouncilMemberArtifacts(phase, dbArtifacts, configuredMembers, isCompleted, councilMemberCount),
    [configuredMembers, councilMemberCount, dbArtifacts, isCompleted, phase],
  )
  const fullAnswerArtifacts = useMemo(
    () => buildFullAnswerMemberArtifacts(phase, dbArtifacts, configuredMembers, councilMemberCount),
    [configuredMembers, councilMemberCount, dbArtifacts, phase],
  )
  const action = getCouncilAction(phase)
  const collapseVotingMemberArtifacts = shouldCollapseVotingMemberArtifacts(phase)
  const targetPhases = useMemo(() => getArtifactTargetPhases(phase), [phase])
  const findExactArtifact = useCallback((artifactType: string, phases: string[] = targetPhases) => (
    reversedArtifacts.find((artifact) => phases.includes(artifact.phase) && artifact.artifactType === artifactType)
  ), [reversedArtifacts, targetPhases])
  const findCompanionArtifact = useCallback((baseArtifactType: string, phases: string[] = targetPhases) => (
    reversedArtifacts.find((artifact) => (
      phases.includes(artifact.phase)
      && artifact.artifactType === buildUiArtifactCompanionArtifactType(baseArtifactType)
    ))
      ?? reversedArtifacts.find((artifact) => artifact.artifactType === buildUiArtifactCompanionArtifactType(baseArtifactType))
  ), [reversedArtifacts, targetPhases])

  const findDbContent = useCallback((artifactDef: ArtifactDef): string | null => {
    if (artifactDef.id === 'winner-draft') {
      const voteArtifact = findExactArtifact('interview_votes')
      const voteCompanion = findCompanionArtifact('interview_votes')
      const draftArtifact = findExactArtifact('interview_drafts')
      const draftCompanion = findCompanionArtifact('interview_drafts')
      const mergedDraftContent = mergeDraftArtifactContent(draftArtifact?.content, draftCompanion?.content)
      return mergeVoteArtifactContent(voteArtifact?.content, voteCompanion?.content, mergedDraftContent)
        ?? voteArtifact?.content
        ?? null
    }

    if (artifactDef.id === 'winner-prd-draft') {
      const voteArtifact = findExactArtifact('prd_votes')
      const voteCompanion = findCompanionArtifact('prd_votes')
      const draftArtifact = findExactArtifact('prd_drafts')
      const draftCompanion = findCompanionArtifact('prd_drafts')
      const mergedDraftContent = mergeDraftArtifactContent(draftArtifact?.content, draftCompanion?.content)
      return mergeVoteArtifactContent(voteArtifact?.content, voteCompanion?.content, mergedDraftContent)
        ?? voteArtifact?.content
        ?? null
    }

    if (artifactDef.id === 'winner-beads-draft') {
      const voteArtifact = findExactArtifact('beads_votes')
      const voteCompanion = findCompanionArtifact('beads_votes')
      const draftArtifact = findExactArtifact('beads_drafts')
      const draftCompanion = findCompanionArtifact('beads_drafts')
      const mergedDraftContent = mergeDraftArtifactContent(draftArtifact?.content, draftCompanion?.content)
      return mergeVoteArtifactContent(voteArtifact?.content, voteCompanion?.content, mergedDraftContent)
        ?? voteArtifact?.content
        ?? null
    }

    if (artifactDef.id === 'vote-details') {
      const baseArtifactType = phase.includes('PRD')
        ? 'prd_votes'
        : phase.includes('BEADS')
          ? 'beads_votes'
          : 'interview_votes'
      const draftArtifactType = phase.includes('PRD')
        ? 'prd_drafts'
        : phase.includes('BEADS')
          ? 'beads_drafts'
          : 'interview_drafts'
      const voteArtifact = findExactArtifact(baseArtifactType)
      const voteCompanion = findCompanionArtifact(baseArtifactType)
      const draftArtifact = findExactArtifact(draftArtifactType)
      const draftCompanion = findCompanionArtifact(draftArtifactType)
      const mergedDraftContent = mergeDraftArtifactContent(draftArtifact?.content, draftCompanion?.content)
      return mergeVoteArtifactContent(voteArtifact?.content, voteCompanion?.content, mergedDraftContent)
        ?? voteArtifact?.content
        ?? null
    }

    if (artifactDef.id === 'final-interview') {
      if (phase === 'VERIFYING_INTERVIEW_COVERAGE' || phase === 'WAITING_INTERVIEW_APPROVAL') {
        const coverageInputArtifact = findExactArtifact('interview_coverage_input')
        const coverageInputCompanion = findCompanionArtifact('interview_coverage_input')
        const coverageInputContent = unwrapArtifactCompanionPayloadContent(coverageInputCompanion?.content, 'interview_coverage_input')
          ?? coverageInputArtifact?.content
        if (coverageInputContent) {
          return coverageInputContent
        }
      }
      const voteArtifact = reversedArtifacts.find((artifact) => artifact.phase === 'COUNCIL_VOTING_INTERVIEW' && artifact.artifactType === 'interview_votes')
      const voteCompanion = reversedArtifacts.find((artifact) => artifact.phase === 'COUNCIL_VOTING_INTERVIEW' && artifact.artifactType === buildUiArtifactCompanionArtifactType('interview_votes'))
      const draftArtifact = reversedArtifacts.find((artifact) => artifact.phase === 'COUNCIL_DELIBERATING' && artifact.artifactType === 'interview_drafts')
      const draftCompanion = reversedArtifacts.find((artifact) => artifact.phase === 'COUNCIL_DELIBERATING' && artifact.artifactType === buildUiArtifactCompanionArtifactType('interview_drafts'))
      const mergedDraftContent = mergeDraftArtifactContent(draftArtifact?.content, draftCompanion?.content)
      const mergedVoteContent = mergeVoteArtifactContent(voteArtifact?.content, voteCompanion?.content, mergedDraftContent)
      const compiledArtifact = reversedArtifacts.find((artifact) => artifact.artifactType === 'interview_compiled')
      const compiledCompanion = reversedArtifacts.find((artifact) => artifact.artifactType === buildUiArtifactCompanionArtifactType('interview_compiled'))
      const winnerArtifact = reversedArtifacts.find((artifact) => artifact.artifactType === 'interview_winner')
      const uiDiffArtifact = reversedArtifacts.find((artifact) => artifact.artifactType === 'ui_refinement_diff:interview')
      return buildFinalInterviewArtifactContent(
        mergedVoteContent ?? voteArtifact?.content,
        compiledArtifact?.content,
        uiDiffArtifact?.content,
        compiledCompanion?.content,
        winnerArtifact?.content,
      )
    }

    if (artifactDef.id === 'refined-prd') {
      const coverageArtifact = findExactArtifact('prd_coverage_input')
      const coverageCompanion = findCompanionArtifact('prd_coverage_input')
      const coverageReviewArtifact = findExactArtifact('prd_coverage')
      const coverageReviewCompanion = findCompanionArtifact('prd_coverage')
      const revisionArtifact = findExactArtifact('prd_coverage_revision')
      const revisionCompanion = findCompanionArtifact('prd_coverage_revision')
      const refinedArtifact = findExactArtifact('prd_refined')
      const refinedCompanion = findCompanionArtifact('prd_refined')
      const winnerArtifact = findExactArtifact('prd_winner')
      const uiDiffArtifact = findExactArtifact('ui_refinement_diff:prd')
      const coverageInputContent = unwrapArtifactCompanionPayloadContent(coverageCompanion?.content, 'prd_coverage_input')
        ?? coverageArtifact?.content
      const coverageReviewContent = buildCoverageArtifactContent(coverageReviewArtifact?.content, coverageReviewCompanion?.content)
        ?? coverageReviewArtifact?.content
      const latestRevisionContent = unwrapArtifactCompanionPayloadContent(revisionCompanion?.content, 'prd_coverage_revision')
        ?? revisionArtifact?.content
      return buildFinalRefinementArtifactContent(
        refinedArtifact?.content,
        uiDiffArtifact?.content,
        coverageInputContent,
        refinedCompanion?.content,
        winnerArtifact?.content,
        latestRevisionContent,
        coverageReviewContent,
      )
        ?? latestRevisionContent
        ?? coverageInputContent
        ?? refinedArtifact?.content
        ?? null
    }

    if (artifactDef.id === 'final-prd-draft') {
      const refinedArtifact = findExactArtifact('prd_refined')
      const refinedCompanion = findCompanionArtifact('prd_refined')
      const winnerArtifact = findExactArtifact('prd_winner')
      const uiDiffArtifact = findExactArtifact('ui_refinement_diff:prd')
      return buildFinalRefinementArtifactContent(
        refinedArtifact?.content,
        uiDiffArtifact?.content,
        undefined,
        refinedCompanion?.content,
        winnerArtifact?.content,
      )
        ?? refinedArtifact?.content
        ?? null
    }

    if (artifactDef.id === 'coverage-report') {
      const baseArtifactType = phase.includes('BEADS') ? 'beads_coverage' : 'prd_coverage'
      const coverageArtifact = findExactArtifact(baseArtifactType)
      const coverageCompanion = findCompanionArtifact(baseArtifactType)
      return buildCoverageArtifactContent(coverageArtifact?.content, coverageCompanion?.content)
        ?? coverageArtifact?.content
        ?? null
    }

    if (artifactDef.id === 'refined-beads') {
      const coverageArtifact = findExactArtifact('beads_coverage_input')
      const coverageCompanion = findCompanionArtifact('beads_coverage_input')
      const coverageReviewArtifact = findExactArtifact('beads_coverage')
      const coverageReviewCompanion = findCompanionArtifact('beads_coverage')
      const revisionArtifact = findExactArtifact('beads_coverage_revision')
      const revisionCompanion = findCompanionArtifact('beads_coverage_revision')
      const expandedArtifact = findExactArtifact('beads_expanded')
      const expandedCompanion = findCompanionArtifact('beads_expanded')
      const refinedArtifact = expandedArtifact ?? findExactArtifact('beads_refined')
      const refinedCompanion = expandedCompanion ?? findCompanionArtifact('beads_refined')
      const winnerArtifact = findExactArtifact('beads_winner')
      const uiDiffArtifact = findExactArtifact('ui_refinement_diff:beads')
      const coverageInputContent = unwrapArtifactCompanionPayloadContent(coverageCompanion?.content, 'beads_coverage_input')
        ?? coverageArtifact?.content
      const coverageReviewContent = buildCoverageArtifactContent(coverageReviewArtifact?.content, coverageReviewCompanion?.content)
        ?? coverageReviewArtifact?.content
      const latestRevisionContent = unwrapArtifactCompanionPayloadContent(revisionCompanion?.content, 'beads_coverage_revision')
        ?? revisionArtifact?.content
      if ((phase === 'EXPANDING_BEADS' || phase === 'WAITING_BEADS_APPROVAL') && expandedArtifact?.content) {
        return buildFinalRefinementArtifactContent(
          expandedArtifact.content,
          undefined,
          undefined,
          expandedCompanion?.content,
          winnerArtifact?.content,
        )
          ?? expandedArtifact.content
      }
      if (phase === 'EXPANDING_BEADS') {
        const expansionInputContent = latestRevisionContent ?? coverageInputContent ?? refinedArtifact?.content
        return expansionInputContent
          ? buildFinalRefinementArtifactContent(
              expansionInputContent,
              undefined,
              undefined,
              refinedCompanion?.content,
              winnerArtifact?.content,
            )
              ?? expansionInputContent
          : null
      }
      return buildFinalRefinementArtifactContent(
        refinedArtifact?.content,
        uiDiffArtifact?.content,
        coverageInputContent,
        refinedCompanion?.content,
        winnerArtifact?.content,
        latestRevisionContent,
        coverageReviewContent,
      )
        ?? latestRevisionContent
        ?? coverageInputContent
        ?? refinedArtifact?.content
        ?? null
    }

    if (artifactDef.id === 'final-beads-draft') {
      const refinedArtifact = findExactArtifact('beads_expanded') ?? findExactArtifact('beads_refined')
      const refinedCompanion = findCompanionArtifact('beads_expanded') ?? findCompanionArtifact('beads_refined')
      const winnerArtifact = findExactArtifact('beads_winner')
      const uiDiffArtifact = findExactArtifact('ui_refinement_diff:beads')
      return buildFinalRefinementArtifactContent(
        refinedArtifact?.content,
        uiDiffArtifact?.content,
        undefined,
        refinedCompanion?.content,
        winnerArtifact?.content,
      )
        ?? refinedArtifact?.content
        ?? null
    }
    if (artifactDef.id === 'manual-qa-checklist') {
      // The checklist and its repair trail are two rows. The viewer reads one
      // string, so they are joined here rather than plumbed separately.
      return mergeManualQaChecklistArtifactContent(
        findExactArtifact('manual_qa_checklist')?.content,
        findCompanionArtifact('manual_qa_checklist')?.content,
      )
    }
    if (artifactDef.id === 'bead-commits') {
      const beads = reversedArtifacts
        .filter((a) => a.artifactType.startsWith('bead_diff:'))
        .map((artifact) => {
          const diff = artifact.content?.trim()
          if (!diff) return null
          const beadId = artifact.artifactType.slice('bead_diff:'.length).trim()
          const metadata = beadCommitMetadataById.get(beadId)
          return {
            beadId: beadId || `bead-${artifact.id}`,
            diff,
            createdAt: artifact.createdAt,
            updatedAt: artifact.updatedAt,
            ...(metadata ? { label: metadata.title, priority: metadata.priority } : {}),
          }
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      const netDiff = extractCandidateDiffPatch(
        findExactArtifact(CANDIDATE_DIFF_ARTIFACT)?.content
        ?? reversedArtifacts.find((artifact) => artifact.artifactType === CANDIDATE_DIFF_ARTIFACT)?.content,
      )
      if (beads.length === 0 && !netDiff) return null
      return serializeBeadCommitsDiffContent({ netDiff, beads })
    }
    if (artifactDef.id === 'pull-request-report') {
      const reportArtifact = resolveStaticArtifact(artifactDef, phase, reversedArtifacts)
      const auditContent = findExactArtifact(CANDIDATE_FILE_AUDIT_ARTIFACT)?.content
        ?? reversedArtifacts.find((artifact) => artifact.artifactType === CANDIDATE_FILE_AUDIT_ARTIFACT)?.content
      return attachCandidateFileAuditToPullRequestReport(reportArtifact?.content, auditContent)
    }

    const match = resolveStaticArtifact(artifactDef, phase, reversedArtifacts)
    return match?.content ?? null
  }, [beadCommitMetadataById, findCompanionArtifact, findExactArtifact, phase, reversedArtifacts])

  const findReportContent = useCallback((artifactDef: ArtifactDef): string | null => {
    if (artifactDef.id !== 'execution-setup-plan') return null

    return findExactArtifact('execution_setup_plan_report')?.content
      ?? reversedArtifacts.find((artifact) => artifact.artifactType === 'execution_setup_plan_report')?.content
      ?? null
  }, [findExactArtifact, reversedArtifacts])

  const displayedSupplementalArtifacts = useMemo(() => {
    const baseArtifacts = supplementalArtifacts.map((artifact) => {
      if (artifact.id === 'final-prd-draft') {
        return {
          ...artifact,
          label: 'PRD Candidate v1',
          description: 'Initial PRD candidate consolidated from the winning draft',
        }
      }

      if (artifact.id === 'refined-prd') {
        const content = findDbContent(artifact)
        const candidateVersion = content ? parseRefinementArtifact(content)?.candidateVersion : undefined
        return {
          ...artifact,
          label: candidateVersion ? `PRD Candidate v${candidateVersion}` : 'PRD Candidate',
          description: phase === 'VERIFYING_PRD_COVERAGE'
            ? 'The PRD version currently being checked.'
            : 'Latest PRD candidate awaiting approval',
        }
      }

      if (artifact.id === 'refined-beads') {
        const content = findDbContent(artifact)
        const parsed = content ? parseRefinementArtifact(content) : null
        const candidateVersion = parsed?.candidateVersion
        const isExpandedPlanPhase = phase === 'EXPANDING_BEADS' || Boolean(parsed?.semanticPlanContent)
        return {
          ...artifact,
          label: `${isExpandedPlanPhase ? 'Expanded Plan' : 'Implementation Plan'}${candidateVersion ? ` v${candidateVersion}` : ''}`,
          description: phase === 'VERIFYING_BEADS_COVERAGE'
            ? 'The implementation plan version currently being checked.'
            : phase === 'EXPANDING_BEADS'
              ? 'The execution-ready bead plan produced from the validated implementation plan.'
              : 'Latest expanded bead plan awaiting approval',
        }
      }

      return artifact
    })

    if (phase !== 'VERIFYING_PRD_COVERAGE' && phase !== 'VERIFYING_BEADS_COVERAGE') {
      // Fast Track saves the plan without a plan document, so there is no card to open at approval.
      // Only a finished load can say so: hiding it earlier would take the error and Retry with it.
      return phase === 'WAITING_BEADS_APPROVAL' && resolvedArtifactState.artifacts !== undefined
        ? baseArtifacts.filter((artifact) => artifact.id !== 'refined-beads' || findDbContent(artifact) !== null)
        : baseArtifacts
    }

    const isBeadsCoveragePhase = phase === 'VERIFYING_BEADS_COVERAGE'
    const baseArtifactType = isBeadsCoveragePhase ? 'beads_coverage' : 'prd_coverage'
    const revisionArtifactType = isBeadsCoveragePhase ? 'beads_coverage_revision' : 'prd_coverage_revision'
    const hasCoverageReview = !!findExactArtifact(baseArtifactType)
    const hasRevision = !!findExactArtifact(revisionArtifactType) || !!findCompanionArtifact(revisionArtifactType)

    return [
      ...baseArtifacts,
      ...((hasCoverageReview || hasRevision)
        ? [{
            id: 'coverage-report',
            label: 'Coverage Report',
            description: 'Shows what each coverage pass found, what changed, and why.',
            icon: <FileText className="h-3.5 w-3.5" />,
          } satisfies ArtifactDef]
        : []),
    ]
  }, [findCompanionArtifact, findDbContent, findExactArtifact, phase, resolvedArtifactState.artifacts, supplementalArtifacts])

  const prominentSupplementalArtifacts = collapseVotingMemberArtifacts ? displayedSupplementalArtifacts : []
  const inlineSupplementalArtifacts = collapseVotingMemberArtifacts ? [] : displayedSupplementalArtifacts

  function getArtifactState(artifact: ArtifactDef): { outcome?: CouncilOutcome; detail?: React.ReactNode } {
    const content = findDbContent(artifact)
    if (!content) return {}
    const council = tryParseCouncilResult(content)

    if (artifact.id === 'execution-setup-plan' || artifact.id === 'execution-setup-plan-report') {
      const reportContent = artifact.id === 'execution-setup-plan-report'
        ? content
        : findReportContent(artifact)
      const report = reportContent ? parseExecutionSetupPlanReport(reportContent) : null
      const failed = report?.ready === false || report?.status === 'failed'
      const detailParts = [
        report?.source === 'regenerate' ? 'regenerated' : report?.source === 'auto' ? 'initial draft' : null,
        report?.rawAttempts?.length
          ? `${report.rawAttempts.length} raw attempt${report.rawAttempts.length === 1 ? '' : 's'}`
          : null,
        report?.errors.length
          ? `${report.errors.length} diagnostic${report.errors.length === 1 ? '' : 's'}`
          : null,
      ].filter((part): part is string => Boolean(part))
      return {
        outcome: failed ? 'invalid_output' : isCompleted ? 'completed' : 'pending',
        detail: detailParts.join(' · ') || undefined,
      }
    }

    if (artifact.id === 'bead-commits') {
      const stats = getBeadCommitsDiffStats(content)
      return {
        outcome: 'completed',
        detail: (
          <span className="flex items-center gap-1.5">
            <span className="text-emerald-600 dark:text-emerald-400 font-mono">+{stats.additions}</span>
            <span className="text-rose-600 dark:text-rose-400 font-mono">-{stats.deletions}</span>
          </span>
        ),
      }
    }

    if (artifact.id === 'pull-request-report') {
      const report = parsePullRequestReport(content)
      const detailParts: string[] = []
      if (report?.prNumber != null) detailParts.push(`#${report.prNumber}`)
      if (report?.prState) detailParts.push(report.prState)
      return {
        outcome: report?.status === 'failed' ? 'failed' : report?.prUrl ? 'completed' : 'pending',
        detail: detailParts.join(' · ') || undefined,
      }
    }

    if (artifact.id === 'execution-setup-runtime') {
      const report = parseExecutionSetupRuntimeReport(content)
      const profileContent = findExactArtifact('execution_setup_profile')?.content
      const profile = report?.profile ?? (profileContent ? parseExecutionSetupProfile(profileContent) : null)
      const failed = report ? report.ready === false || report.status === 'failed' : false
      const attemptCount = report ? report.attemptHistory.length || report.attempt || 0 : 0
      const detailParts: string[] = []

      if (report) {
        detailParts.push(failed ? 'failed' : report.status || 'ready')
        if (attemptCount > 0) {
          detailParts.push(`${attemptCount} attempt${attemptCount === 1 ? '' : 's'}`)
        }
      }
      if (profile) {
        detailParts.push(`${profile.tempRoots.length} root${profile.tempRoots.length === 1 ? '' : 's'}`)
        detailParts.push(`${profile.bootstrapCommands.length} bootstrap`)
        detailParts.push(`${profile.toolingProbeCommands.length} probe${profile.toolingProbeCommands.length === 1 ? '' : 's'}`)
        detailParts.push(`${profile.reusableArtifacts.length} reusable`)
      }

      return {
        outcome: failed ? 'failed' : (report?.ready || profile?.status === 'ready') ? 'completed' : 'pending',
        detail: detailParts.join(' · ') || undefined,
      }
    }

    if (artifact.id === 'execution-setup-profile') {
      const profile = parseExecutionSetupProfile(content)
      if (!profile) return {}
      const detailParts = [
        `${profile.tempRoots.length} root${profile.tempRoots.length === 1 ? '' : 's'}`,
        `${profile.bootstrapCommands.length} bootstrap`,
        `${profile.toolingProbeCommands.length} probe${profile.toolingProbeCommands.length === 1 ? '' : 's'}`,
        `${profile.reusableArtifacts.length} reusable`,
      ]
      return {
        outcome: profile.status === 'ready' ? 'completed' : 'pending',
        detail: detailParts.join(' · '),
      }
    }

    if (artifact.id === 'execution-setup-report') {
      const report = parseExecutionSetupRuntimeReport(content)
      if (!report) return {}
      const attemptCount = report.attemptHistory.length || report.attempt || 0
      const detailParts = [
        report.ready === false || report.status === 'failed' ? 'failed' : report.status || 'ready',
      ]
      if (attemptCount > 0) {
        detailParts.push(`${attemptCount} attempt${attemptCount === 1 ? '' : 's'}`)
      }
      return {
        outcome: report.ready === false || report.status === 'failed' ? 'failed' : report.ready ? 'completed' : 'pending',
        detail: detailParts.join(' · '),
      }
    }

    if (artifact.id === 'relevant-files-scan') {
      return { outcome: isCompleted ? 'completed' : 'pending', detail: `~${estimateTokens(content).toLocaleString()} tokens` }
    }

    if (artifact.id === 'coverage-report') {
      return { outcome: 'completed' }
    }

    if (artifact.id === 'manual-qa-checklist') {
      const envelope = tryParseStructuredContent(content)
      const checklistContent = isRecord(envelope) && typeof envelope.checklist === 'string'
        ? envelope.checklist
        : content
      const checklist = tryParseStructuredContent(checklistContent)
      const version = isRecord(envelope) && typeof envelope.version === 'number'
        ? envelope.version
        : isRecord(checklist) && typeof checklist.version === 'number'
          ? checklist.version
          : null
      const itemCount = isRecord(checklist) && Array.isArray(checklist.items)
        ? checklist.items.length
        : null
      const detail = [
        version !== null ? `v${version}` : null,
        itemCount !== null ? `${itemCount} check${itemCount === 1 ? '' : 's'}` : null,
      ].filter(Boolean).join(' · ')
      return { outcome: 'completed', detail: detail || undefined }
    }

    if (artifact.id.includes('winner')) {
      const winnerId = council?.winnerId
      return winnerId ? { outcome: 'completed', detail: `winner: ${getModelDisplayName(winnerId)}` } : {}
    }

    if (artifact.id.includes('vote')) {
      const voterCount = Object.keys(council?.voterOutcomes ?? {}).length
        || new Set((council?.votes ?? []).map((vote) => vote.voterId)).size
      const draftCount = new Set((council?.votes ?? []).map((vote) => vote.draftId)).size
      const detailParts: string[] = []
      if (voterCount > 0) detailParts.push(`${voterCount} voter${voterCount === 1 ? '' : 's'}`)
      if (draftCount > 0) detailParts.push(`${draftCount} draft${draftCount === 1 ? '' : 's'}`)
      return {
        outcome: council ? (council.winnerId ? 'completed' : 'pending') : undefined,
        detail: detailParts.join(' · ') || undefined,
      }
    }

    if (artifact.id === 'final-interview') {
      return {
        outcome: 'completed',
        detail: extractCompiledInterviewDetail(content) || extractCanonicalInterviewDetail(content) || undefined,
      }
    }

    if (artifact.id === 'final-prd-draft' || artifact.id === 'final-beads-draft') {
      const winnerId = parseRefinementArtifact(content)?.winnerId
      return {
        outcome: isCompleted ? 'completed' : 'pending',
        detail: winnerId ? getModelDisplayName(winnerId) : undefined,
      }
    }

    if (artifact.id.includes('refined') || artifact.id.includes('answers')) {
      return { outcome: isCompleted ? 'completed' : 'pending' }
    }

    const detail = extractDraftDetail(content)
    return detail ? { detail } : {}
  }

  const selectedMemberChip = viewingSelection?.kind === 'member'
    ? memberArtifacts.find((artifact) => artifact.key === viewingSelection.key)
      ?? fullAnswerArtifacts.find((artifact) => artifact.key === viewingSelection.key)
    : undefined

  // Stop and Retry exist only under the live council view, for the step it shows.
  const memberControlScope = useContext(CouncilMemberControlContext)
  const liveMemberControlScope = memberControlScope?.phase === phase ? memberControlScope : null
  // Held while the same member dialog stays open. A stop or retry can end the
  // step, and the ticket then moves on and takes the live scope with it. Where
  // this panel stays on screen (the person picked this step in the timeline),
  // what they were told about that request stays readable until they close the
  // dialog. Otherwise the workspace follows the ticket, and the phase log keeps
  // the outcome. Buttons still come only from the live scope.
  const [heldMemberControlScope, setHeldMemberControlScope] = useState<CouncilMemberControlScope | null>(null)
  if (liveMemberControlScope && selectedMemberChip && heldMemberControlScope !== liveMemberControlScope) {
    setHeldMemberControlScope(liveMemberControlScope)
  }
  const dialogMemberControlScope = selectedMemberChip ? liveMemberControlScope ?? heldMemberControlScope : null
  const memberControl = useMemo(
    () => (liveMemberControlScope && selectedMemberChip
      ? getDraftMemberControl(phase, selectedMemberChip, memberArtifacts, fullAnswerArtifacts, getDraftingRoundMeta(phase, dbArtifacts))
      : null),
    [dbArtifacts, fullAnswerArtifacts, liveMemberControlScope, memberArtifacts, phase, selectedMemberChip],
  )

  const viewingArtifact = useMemo<ViewingArtifact | null>(() => {
    if (!viewingSelection) return null

    if (viewingSelection.kind === 'member') {
      return selectedMemberChip?.viewer ?? null
    }

    const artifact = displayedSupplementalArtifacts.find((item) => item.id === viewingSelection.id)
    if (!artifact) return null

    return {
      id: artifact.id,
      label: artifact.label,
      description: artifact.description,
      content: findDbContent(artifact) ?? '',
      reportContent: findReportContent(artifact),
      icon: artifact.icon,
    }
  }, [displayedSupplementalArtifacts, findDbContent, findReportContent, selectedMemberChip, viewingSelection])

  const visibleMemberArtifacts = collapseVotingMemberArtifacts
    || phase === 'VERIFYING_PRD_COVERAGE'
    || phase === 'VERIFYING_BEADS_COVERAGE'
    ? []
    : memberArtifacts
  const compactInterviewArtifacts = phase === 'COMPILING_INTERVIEW'
  const hasTopArtifactRow = visibleMemberArtifacts.length > 0 || prominentSupplementalArtifacts.length > 0
  const hasFullAnswerRow = fullAnswerArtifacts.length > 0
  const hasArtifacts = hasTopArtifactRow || hasFullAnswerRow || inlineSupplementalArtifacts.length > 0 || Boolean(prefixElement)
  const isArtifactLoading = resolvedArtifactState.isLoading && resolvedArtifactState.artifacts === undefined
  const isArtifactError = resolvedArtifactState.isError
  if (!hasArtifacts) return null

  const artifactsBody = !hasArtifacts ? null : phase === 'DRAFTING_PRD' ? (
    <div>
      <span className="text-xs font-mono font-medium text-muted-foreground uppercase tracking-wider px-1">Artifacts</span>

      {hasFullAnswerRow && (
        <div className="mt-2">
          <div className="flex items-baseline gap-1.5 px-0.5 mb-0.5">
            <span className="text-[11px] font-mono font-semibold text-foreground/80">Part 1</span>
            <span className="text-[11px] text-muted-foreground">(Answering Skipped Questions)</span>
          </div>
          <p className="text-[10px] text-muted-foreground mb-1.5 px-0.5">
            Each model fills in answers to questions that were skipped during the interview.
          </p>
          <div className="flex flex-row flex-wrap gap-2">
            <ArtifactList
              memberArtifacts={fullAnswerArtifacts}
              compactInterviewArtifacts={false}
              compact={true}
              onSelectMember={(key) => setViewingSelection({ kind: 'member', key })}
            />
          </div>
        </div>
      )}

      {hasFullAnswerRow && hasTopArtifactRow && (
        <div className="border-t border-border/40 my-2" />
      )}

      {hasTopArtifactRow && (
        <div className={hasFullAnswerRow ? '' : 'mt-2'}>
          <div className="flex items-baseline gap-1.5 px-0.5 mb-0.5">
            <span className="text-[11px] font-mono font-semibold text-foreground/80">Part 2</span>
            <span className="text-[11px] text-muted-foreground">(Generating PRD Drafts)</span>
          </div>
          <p className="text-[10px] text-muted-foreground mb-1.5 px-0.5">
            Each council model independently generates a competing PRD draft based on the complete interview answers.
          </p>
          <div className="flex flex-row flex-wrap gap-2">
            <ArtifactList
              memberArtifacts={visibleMemberArtifacts}
              compactInterviewArtifacts={false}
              compact={true}
              onSelectMember={(key) => setViewingSelection({ kind: 'member', key })}
            />
          </div>
        </div>
      )}
    </div>
  ) : (
    <div>
      <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider px-1">Artifacts</span>

      {hasTopArtifactRow && (
        <div className="flex flex-row flex-wrap gap-2 mt-1">
          <ArtifactList
            memberArtifacts={visibleMemberArtifacts}
            compactInterviewArtifacts={compactInterviewArtifacts}
            onSelectMember={(key) => setViewingSelection({ kind: 'member', key })}
          />
          <ArtifactTypeFilter
            artifacts={prominentSupplementalArtifacts}
            getArtifactState={getArtifactState}
            action={action}
            isCompleted={isCompleted}
            onSelect={(id) => setViewingSelection({ kind: 'supplemental', id })}
            variant="prominent"
          />
        </div>
      )}

      {hasFullAnswerRow && (
        <div className={`flex flex-row flex-wrap gap-2 ${hasTopArtifactRow ? 'mt-2' : 'mt-1'}`}>
          <ArtifactList
            memberArtifacts={fullAnswerArtifacts}
            compactInterviewArtifacts={true}
            onSelectMember={(key) => setViewingSelection({ kind: 'member', key })}
          />
        </div>
      )}

      {(inlineSupplementalArtifacts.length > 0 || prefixElement) && (
        <div className={`flex flex-row flex-wrap gap-2 ${hasTopArtifactRow ? 'mt-2' : 'mt-1'}`}>
          <ArtifactTypeFilter
            artifacts={inlineSupplementalArtifacts}
            getArtifactState={getArtifactState}
            action={action}
            isCompleted={isCompleted}
            onSelect={(id) => setViewingSelection({ kind: 'supplemental', id })}
            variant="inline"
          />
          {prefixElement}
        </div>
      )}
    </div>
  )

  return (
    <>
      {/* Beside the list, not instead of it: the rows come from static phase
          definitions, so they still render on a failed request and read as
          "not produced yet". The dialog kept the only notice, and nobody opens
          a dialog to find out why a button is empty. */}
      {isArtifactLoading ? (
        <p role="status" className="px-1 py-2 text-xs text-muted-foreground">Loading artifacts…</p>
      ) : null}
      {isArtifactError ? (
        <QueryErrorNotice
          title={resolvedArtifactState.artifacts === undefined
            ? "This phase's artifacts could not be loaded."
            : 'Artifact refresh failed. Previously loaded content remains available.'}
          error={resolvedArtifactState.error}
          onRetry={() => void resolvedArtifactState.refetch()}
        />
      ) : null}
      {artifactsBody}

      <Dialog
        open={!!viewingArtifact}
        onOpenChange={(open) => {
          if (open) return
          setViewingSelection(null)
          setHeldMemberControlScope(null)
        }}
      >
        <DialogContent
          // The dialog can hold focus itself (see focusDialogItself): a ring only
          // for keyboard focus, never the browser outline after a click.
          className="max-w-2xl max-h-[min(80vh,calc(100dvh-2rem))] min-w-0 flex flex-col overflow-y-auto overflow-x-hidden rounded-xl border-border/70 shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onOpenAutoFocus={focusDialogItself}
          onKeyDown={shiftTabFromDialogItself}
        >
          {/* Padded clear of the member controls, which sit over its top right. */}
          <DialogHeader className={memberControl ? 'shrink-0 pr-28 sm:pr-44' : 'shrink-0'}>
            <DialogTitle className="text-sm font-mono font-semibold flex items-center gap-2">
              {viewingArtifact?.icon ?? null}
              {viewingArtifact?.label}
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground font-mono">
              {viewingArtifact?.description ?? 'Artifact details for the current council phase.'}
            </DialogDescription>
          </DialogHeader>
          {dialogMemberControlScope && selectedMemberChip ? (
            <div className="shrink-0">
              <CouncilMemberDialogControls
                key={selectedMemberChip.key}
                scope={dialogMemberControlScope}
                control={memberControl}
              />
            </div>
          ) : null}
          <div className="min-h-24 flex-1 min-w-0 max-w-full overflow-y-auto overflow-x-hidden">
            <div className="min-w-0 max-w-full overflow-x-hidden bg-muted/60 rounded-lg border border-border/30 p-4">
              {resolvedArtifactState.isLoading && resolvedArtifactState.artifacts === undefined ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                  <span className="sr-only">Loading artifact</span>
                </div>
              ) : resolvedArtifactState.isError && resolvedArtifactState.artifacts === undefined ? (
                <div role="alert" className="space-y-3 py-4 text-center">
                  <AlertTriangle className="mx-auto h-5 w-5 text-destructive" />
                  <p className="text-xs text-destructive">{artifactErrorMessage}</p>
                  <Button size="sm" variant="outline" onClick={() => void resolvedArtifactState.refetch()}>
                    Retry
                  </Button>
                </div>
              ) : (
                <div className="space-y-3">
                  {resolvedArtifactState.isError ? (
                    <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs">
                      <span>Showing previously loaded content. Refresh failed: {artifactErrorMessage}</span>
                      <Button size="sm" variant="outline" onClick={() => void resolvedArtifactState.refetch()}>Retry</Button>
                    </div>
                  ) : null}
                  <ErrorBoundary>
                    <ArtifactContent
                      artifactId={viewingArtifact?.id}
                      content={viewingArtifact
                        ? (viewingArtifact.content || `# ${viewingArtifact.label}\n\n${viewingArtifact.description}\n\n${isCompleted
                          ? 'This artifact was not produced or is unavailable for this phase version.'
                          : 'This artifact is not available yet.'}`)
                        : ''}
                      phase={phase}
                      reportContent={viewingArtifact?.reportContent}
                    />
                  </ErrorBoundary>
                </div>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
})
