import { startTransition, useMemo, useState, useCallback, useRef, useEffect } from 'react'
import { buildUiArtifactCompanionArtifactType } from '@shared/artifactCompanions'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useInterviewQuestions, useTicketUIState, useSaveTicketUIState } from '@/hooks/useTickets'
import { useTicketArtifacts, clearTicketArtifactsCache } from '@/hooks/useTicketArtifacts'
import { PhaseArtifactsPanel } from './PhaseArtifactsPanel'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { QUERY_STALE_TIME_5M } from '@/lib/constants'
import { CollapsiblePhaseLogSection } from './CollapsiblePhaseLogSection'
import { YamlEditor } from '@/components/editor/YamlEditor'
import type { Ticket } from '@/hooks/useTickets'
import { InterviewApprovalPane } from './InterviewApprovalPane'
import { InterviewDocumentView } from './InterviewDocumentView'
import { PrdApprovalPane } from './PrdApprovalPane'
import { PrdDocumentView } from './PrdDocumentView'
import { BeadsDraftView } from './ArtifactContentViewer'
import { BeadsApprovalEditor } from './BeadsApprovalEditor'
import { CoverageApprovalWarning } from './CoverageApprovalWarning'
import { resolveCoverageApprovalWarning } from './coverageApprovalWarningUtils'
import { isRecord } from '@shared/typeGuards'
import {
  BEADS_APPROVAL_FOCUS_EVENT,
  describeBeadEntry,
  filterBeadShaped,
  hasUnrepresentableBeadCommands,
  hasUnstructuredBeadGuidance,
  normalizeBead,
  readBeadCommands,
  readBeadString,
  stripSupersededBeadAliases,
  type NormalizedBead,
} from '@/lib/beadsDocument'
import { ExecutionSetupPlanApprovalPane } from './ExecutionSetupPlanApprovalPane'
import { PhaseAttemptSelector, PhaseAttemptsUnavailable } from './PhaseAttemptSelector'
import { selectedAttemptNumber } from './phaseAttemptSelection'
import { useSelectedPhaseAttempt } from './useSelectedPhaseAttempt'
import { parseInterviewDocument, normalizeInterviewDocumentLike } from '@/lib/interviewDocument'
import { type PrdDocument, normalizePrdDocumentLike, parsePrdDocument, parsePrdDocumentContent } from '@/lib/prdDocument'
import {
  useApprovalDraftReset,
  useApprovalDraftRestore,
  useApprovalEditMode,
  useApprovalFocusAnchor,
  useDebouncedApprovalUiState,
  approveArtifact,
  fixCoverageGaps,
  useUiStateRead,
} from './approvalHooks'
import { apiFilePath, apiTicketPath } from '@/lib/apiPaths'
import { throwIfNotOk } from '@/lib/fetchError'
import { QueryErrorNotice } from '@/components/shared/QueryErrorNotice'
import { ApprovalEditToolbar } from './ApprovalEditToolbar'
import { RawArtifactBlock } from './artifactViewers/RawArtifactBlock'

interface ApprovalViewProps {
  ticket: Ticket
  phase?: string
  artifactType: 'interview' | 'prd' | 'beads' | 'execution_setup_plan'
  readOnly?: boolean
}

type EditTab = 'structured' | 'jsonl'
type DiscardTarget = { type: 'close' } | { type: 'switch-tab'; tab: EditTab } | null

interface BeadsApprovalUiState {
  isEditMode?: boolean
  editTab?: EditTab
  jsonlDraft?: string
  structuredDraft?: NormalizedBead[]
  /** The hash of the file the draft was typed against, if it was recorded. */
  contentSha256?: string | null
}

interface BeadsArtifactResponse {
  beads: unknown[]
  contentSha256: string | null
  /**
   * The tracker as stored, damaged lines included.
   *
   * Not rebuilt from `beads`: a line that did not parse is not in that array,
   * so a JSONL tab reconstructed from it shows a file the operator does not
   * have — and saving it deletes the damage instead of repairing it.
   */
  rawContent: string
  /** 1-based line numbers in the file that did not parse. */
  malformedLines: number[]
  /** 1-based line numbers that parsed but do not describe a bead. */
  unrepresentableLines: number[]
}

/** `Line 4` or `Lines 4, 9, 12`, capped so a badly damaged file stays readable. */
function describeLines(lines: number[]): string {
  if (lines.length === 1) return `Line ${lines[0]}`
  const listed = lines.slice(0, 10).join(', ')
  return `Lines ${listed}${lines.length > 10 ? `, +${lines.length - 10} more` : ''}`
}

/** A line-number list from a payload, keeping only what is one. */
function numberList(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((line): line is number => typeof line === 'number') : []
}

function beadsArrayToJsonl(beads: unknown[]): string {
  return beads.map((b) => JSON.stringify(b)).join('\n') + '\n'
}

function jsonlToBeadsArray(jsonl: string): { beads: unknown[]; sourceLines: number[] } {
  const beads: unknown[] = []
  const sourceLines: number[] = []
  for (const [index, line] of jsonl.split('\n').entries()) {
    if (!line.trim()) continue
    beads.push(JSON.parse(line))
    sourceLines.push(index + 1)
  }
  return { beads, sourceLines }
}

function validateJsonl(jsonl: string): string | null {
  // Numbered over the whole draft, blank lines included: the server, the
  // damaged-line header and this editor all have to name the same line, and
  // filtering first renumbered everything after a blank one.
  const lines = jsonl.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim()) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return `Line ${i + 1}: expected a JSON object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}`
      }
      // Checked here so the number the operator is given is the line they are
      // looking at. The route rejects this too, but by the row's position in
      // the parsed array — which is not the file line once blanks are in play.
      if (!isRecord(parsed) || typeof parsed.id !== 'string' || !parsed.id.trim()) {
        return `Line ${i + 1}: every bead needs a non-empty "id"`
      }
    } catch {
      return `Line ${i + 1}: invalid JSON: ${line.substring(0, 60)}…`
    }
  }
  return null
}

/**
 * The editor's beads, from the same filtered list every other surface uses.
 *
 * Without the filter a stored `null` reached `normalizeBead`, which
 * dereferences `bead.dependencies`, and took the structured editor down. The
 * shared filter also keeps the editor's ordering aligned with the outline's
 * focus anchors and the artifact view.
 */
/** The coverage report this pane's warning reads, and nothing else. */
const BEADS_COVERAGE_ARTIFACT_TYPES = ['beads_coverage', buildUiArtifactCompanionArtifactType('beads_coverage')]

function parseBeadsForEditor(data: unknown[]): NormalizedBead[] {
  // `verbatim`: an editor must give back exactly what is stored. The artifact
  // views read the same fields with `display`, which trims and drops blanks.
  return filterBeadShaped(data, describeBeadEntry).map((bead) => normalizeBead(bead, 'verbatim'))
}

/** Build a canonical bead object for isSaving — merges editor fields back into the original, keeping read-only fields intact. */
function buildBeadForSave(bead: NormalizedBead): Record<string, unknown> {
  const {
    contextGuidance,
    dependencies,
    acceptanceCriteria,
    testCommands,
    testCommandReason,
    targetFiles,
    prdRefs,
    // These fields are controlled by the structured editor. Remove their
    // known aliases before applying the edited canonical value: an empty edit
    // is an intentional clear, and keeping an old alias would make the server
    // (correctly) recover that populated alias on the next read.
    acceptance_criteria: _acceptanceCriteriaAlias,
    test_commands: _testCommandsAlias,
    test_command_reason: _testCommandReasonAlias,
    target_files: _targetFilesAlias,
    externalTargetFiles: _externalTargetFiles,
    prd_refs: _prdRefsAlias,
    prd_references: _prdReferencesAlias,
    context_guidance: _contextGuidanceAlias,
    ...rest
  } = bead
  const { blocked_by, blocks, ...unknownDependencies } = dependencies
  // Stripped over the *whole* record, canonical fields included. Run over
  // `rest` alone it saw no canonical `prdRefs`, kept `prd_refs` as though it
  // were the only copy, and the canonical value was spread back on top — both
  // spellings again, which is the thing this is here to stop.
  return stripSupersededBeadAliases({
    ...rest,
    acceptanceCriteria,
    testCommands,
    ...(testCommands.length === 0 && testCommandReason ? { testCommandReason } : {}),
    targetFiles,
    prdRefs,
    contextGuidance: {
      patterns: contextGuidance.patterns,
      anti_patterns: contextGuidance.anti_patterns,
    },
    dependencies: {
      ...unknownDependencies,
      blocked_by,
      blocks,
    },
  } as NormalizedBead) as Record<string, unknown>
}

function BeadsApprovalPane({
  ticket,
  phase,
  logPhaseAttempt,
  logMode = 'live',
}: {
  ticket: Ticket
  phase: string
  logPhaseAttempt?: number
  logMode?: 'live' | 'snapshot'
}) {
  const queryClient = useQueryClient()
  const { mutateAsync: saveUiState } = useSaveTicketUIState()
  const uiStateScope = 'approval_beads'
  const uiStateQuery = useTicketUIState<BeadsApprovalUiState>(ticket.id, uiStateScope, true)
  const { data: persistedUiState, isSuccess: isUiStateSuccess, isError: isUiStateError } = uiStateQuery
  const uiStateRead = useUiStateRead(ticket.id, uiStateScope, uiStateQuery)
  const uiStateFlushState = persistedUiState?.flushFailed
    ? 'failed' as const
    : persistedUiState?.flushPending
      ? 'pending' as const
      : null
  const councilMemberNames = useMemo(
    () => ticket.lockedCouncilMembers.filter((memberId) => memberId.trim().length > 0),
    [ticket.lockedCouncilMembers],
  )
  const councilMemberCount = councilMemberNames.length || 3
  const {
    artifacts: loadedArtifacts,
    isFetching: isArtifactsFetching,
    isError: isArtifactsError,
    error: artifactsError,
    refetch: refetchArtifacts,
  } = useTicketArtifacts(ticket.id, { types: BEADS_COVERAGE_ARTIFACT_TYPES })
  // A cached report can belong to an earlier attempt while the active scope refreshes.
  // A failed refresh leaves the report unverified too, so keep the cached warning
  // readable but do not let it enable approval until evidence loads again.
  // Fast Track never runs coverage, so there is no report to wait for.
  const hasCoverageRun = !ticket.effectiveFastTrackEnabled
  const hasCachedArtifacts = loadedArtifacts !== undefined
  const isCoverageUnknown = hasCoverageRun && (!hasCachedArtifacts || isArtifactsFetching || isArtifactsError)
  const artifacts = useMemo(() => loadedArtifacts ?? [], [loadedArtifacts])

  // Cache stores array form (matching navigator expectations)
  const {
    data: fetchedBeads,
    isPending: isBeadsPending,
    isError: isBeadsError,
    error: beadsError,
    refetch: refetchBeads,
  } = useQuery({
    queryKey: ['artifact', ticket.id, 'beads', 'approval'],
    queryFn: async ({ signal }) => {
      const r = await fetch(apiTicketPath(ticket.id, 'beads', 'raw'), { signal })
      await throwIfNotOk(r, 'Failed to load beads')
      const contentSha256 = typeof r.headers?.get === 'function'
        ? r.headers.get('X-Content-Sha256')
        : null
      const data = await r.json() as Partial<{
        content: string
        items: unknown[]
        malformedLines: number[]
        unrepresentableLines: number[]
      }>
      return {
        beads: Array.isArray(data.items) ? data.items : [],
        contentSha256,
        rawContent: typeof data.content === 'string' ? data.content : '',
        malformedLines: numberList(data.malformedLines),
        unrepresentableLines: numberList(data.unrepresentableLines),
      } satisfies BeadsArtifactResponse
    },
    staleTime: QUERY_STALE_TIME_5M,
  })

  const beadsArray = useMemo(() => fetchedBeads?.beads ?? [], [fetchedBeads])
  const currentContentSha256 = fetchedBeads?.contentSha256 ?? null
  const malformedLines = useMemo(() => fetchedBeads?.malformedLines ?? [], [fetchedBeads])
  // Rows that parsed and are not beads. The structured editor is built from the
  // records it can read, so saving it writes these out of the file — the same
  // loss the damaged lines had, one step further along.
  const unrepresentableLines = useMemo(() => fetchedBeads?.unrepresentableLines ?? [], [fetchedBeads])
  // The file as stored. A damaged line is only visible — and only repairable —
  // here; the structured editor is built from the records that parsed.
  const rawJsonl = fetchedBeads?.rawContent ?? ''
  const hasMalformedLines = malformedLines.length > 0
  const hasUnrepresentableLines = unrepresentableLines.length > 0
  // Guidance the structured editor has no field for — free text, or a list of
  // guidance strings — which it would show as empty pattern lists and write
  // over that value on save.
  const unstructuredGuidanceBeadIds = useMemo(
    // The position is taken before filtering: named from the surviving list, a
    // bead with no id was announced under a place it does not occupy.
    () => beadsArray.flatMap((bead, index) => (
      isRecord(bead) && hasUnstructuredBeadGuidance(bead)
        ? [typeof bead.id === 'string' && bead.id ? bead.id : `bead ${index + 1}`]
        : []
    )),
    [beadsArray],
  )
  const hasUnstructuredGuidance = unstructuredGuidanceBeadIds.length > 0
  // Commands the editor's own reader refuses — the bare-string form older
  // trackers carry, most of them. It drops what it cannot parse, so a save
  // would write the bead back without them.
  const unrepresentableCommandBeadIds = useMemo(
    () => beadsArray.flatMap((bead, index) => (
      isRecord(bead) && hasUnrepresentableBeadCommands(bead)
        ? [typeof bead.id === 'string' && bead.id ? bead.id : `bead ${index + 1}`]
        : []
    )),
    [beadsArray],
  )
  const hasUnrepresentableCommands = unrepresentableCommandBeadIds.length > 0
  // The approval contract requires an explicit reason when a bead has no
  // automated command. Keep this separate from the unrepresentable-command
  // warning: a bare string needs repair, while an intentionally empty list
  // needs a human explanation in the structured editor.
  const missingCommandReasonBeadIds = useMemo(
    () => beadsArray.flatMap((bead, index) => {
      if (!isRecord(bead) || hasUnrepresentableBeadCommands(bead)) return []
      const hasReason = readBeadString(bead, 'testCommandReason', 'display').length > 0
      return readBeadCommands(bead, 'testCommands').length === 0 && !hasReason
        ? [typeof bead.id === 'string' && bead.id ? bead.id : `bead ${index + 1}`]
        : []
    }),
    [beadsArray],
  )
  const hasMissingCommandReasons = missingCommandReasonBeadIds.length > 0
  const structuredEditorBlocked = hasMalformedLines || hasUnrepresentableLines || hasUnstructuredGuidance
    || hasUnrepresentableCommands
  const malformedLineSummary = describeLines(malformedLines)
  const unrepresentableLineSummary = describeLines(unrepresentableLines)

  const [isEditMode, setIsEditMode] = useState(false)
  const [editTab, setEditTab] = useState<EditTab>('structured')
  const [structuredDraft, setStructuredDraft] = useState<NormalizedBead[] | null>(null)
  const [jsonlDraft, setJsonlDraft] = useState('')
  /** The immutable file version the current draft was read from. */
  const [draftBaseSha256, setDraftBaseSha256] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [isApproving, setIsApproving] = useState(false)
  // Deliberately not persisted with the approval draft: an acknowledgement is
  // about the gaps in front of you right now, and a stale one from a previous
  // coverage run would be the wrong explanation attached to a new approval.
  const [gapReason, setGapReason] = useState('')
  const [saveError, setSaveError] = useState<string | null>(null)
  /** A save the server refused because the tracker changed underneath it. */
  const [staleSave, setStaleSave] = useState(false)
  const [approveError, setApproveError] = useState<string | null>(null)
  const [coverageFixError, setCoverageFixError] = useState<string | null>(null)
  const [isFixingCoverageGaps, setIsFixingCoverageGaps] = useState(false)
  const [discardTarget, setDiscardTarget] = useState<DiscardTarget>(null)
  const restoredDraftRef = useRef(false)
  const restoredSnapshotRef = useRef<string | null>(null)
  const lastSavedSnapshotRef = useRef('')
  const skipRestoreRef = useRef(false)
  const draftRevisionRef = useRef(0)
  const containerRef = useRef<HTMLDivElement>(null)

  const hasLiveDraftConflict = Boolean(
    isEditMode && draftBaseSha256 && currentContentSha256 && draftBaseSha256 !== currentContentSha256,
  )

  useEffect(() => {
    // A ticket switch must not let the previous ticket's optimistic-concurrency
    // token authorize the first save for this one while its query is settling.
    setDraftBaseSha256(null)
  }, [ticket.id])

  const baseStructuredDraft = useMemo(
    () => beadsArray.length > 0 ? parseBeadsForEditor(beadsArray) : null,
    [beadsArray],
  )

  const hasStructuredChanges = useMemo(
    () => structuredDraft !== null && baseStructuredDraft !== null && JSON.stringify(structuredDraft) !== JSON.stringify(baseStructuredDraft),
    [baseStructuredDraft, structuredDraft],
  )
  const hasJsonlChanges = jsonlDraft !== rawJsonl
  const hasUnsavedChanges = editTab === 'structured' ? hasStructuredChanges : hasJsonlChanges
  const jsonlValidation = editTab === 'jsonl' ? validateJsonl(jsonlDraft) : null
  const coverageWarning = useMemo(
    () => resolveCoverageApprovalWarning(artifacts, 'beads'),
    [artifacts],
  )

  useApprovalDraftReset(ticket.id, restoredDraftRef, lastSavedSnapshotRef, restoredSnapshotRef)

  // Restore persisted UI state
  const draftRestored = useApprovalDraftRestore({
    document: fetchedBeads,
    // The UI-state query too, not just the beads one: `persisted` is undefined
    // while it is in flight, and restoring from that latches the pane on
    // defaults, discarding the saved structured and JSONL drafts.
    //
    // `isSuccess`, not `isFetched`: a request that *failed* counts as fetched,
    // and `data` is undefined then too. Latching on that would discard the
    // draft and arm the autosave to write the defaults over the server's copy
    // — from a request that never read it. Waiting means the retry restores.
    //
    // Not while it is refetching either: the cached copy may be older than a draft another tab
    // saved, and that read makes the next autosave current, so it would overwrite the newer draft.
    ready: !isBeadsPending && fetchedBeads !== undefined && !uiStateRead.isReading && (isUiStateSuccess || persistedUiState !== undefined),
    persisted: persistedUiState?.data,
    persistedSource: { ticketId: ticket.id, scope: uiStateScope, revision: persistedUiState?.revision },
    restoredDraftRef,
    restoredSnapshotRef,
    lastSavedSnapshotRef,
    skipRestoreRef,
    flushState: uiStateFlushState,
    restore: (persisted, document) => {
      const documentBeads = Array.isArray(document.beads) ? document.beads : []
      const documentRaw = typeof document.rawContent === 'string' ? document.rawContent : ''
      const documentStructured = documentBeads.length > 0 ? parseBeadsForEditor(documentBeads) : null
      const nextEditMode = Boolean(persisted?.isEditMode)
      const nextEditTab: EditTab = persisted?.editTab === 'jsonl' ? 'jsonl' : 'structured'
      // A draft is only a draft *of* the file it was typed against. Saved
      // before the tracker changed — damaged by another writer, or repaired by
      // one — it would otherwise be restored over the new bytes, shown as "the
      // file as stored", and saved back with the hash of a read it never saw.
      const draftMatchesFile = typeof persisted?.contentSha256 === 'string'
        ? persisted.contentSha256 === document.contentSha256
        : false
      const nextStructuredDraft = draftMatchesFile
        && Array.isArray(persisted?.structuredDraft) && persisted.structuredDraft.length > 0
        ? persisted.structuredDraft
        : documentStructured
      const nextJsonlDraft = draftMatchesFile && typeof persisted?.jsonlDraft === 'string'
        ? persisted.jsonlDraft
        : documentRaw

      setIsEditMode(nextEditMode)
      setEditTab(nextEditTab)
      setStructuredDraft(nextStructuredDraft)
      setJsonlDraft(nextJsonlDraft)
      const nextBaseSha256 = draftMatchesFile && typeof persisted?.contentSha256 === 'string'
        ? persisted.contentSha256
        : document.contentSha256
      setDraftBaseSha256(nextBaseSha256)

      return {
        isEditMode: nextEditMode,
        editTab: nextEditTab,
        jsonlDraft: nextJsonlDraft,
        structuredDraft: nextStructuredDraft,
        contentSha256: nextBaseSha256,
      }
    },
  })
  const canStartEditing = Boolean(currentContentSha256) && (draftRestored || isUiStateError || uiStateRead.timedOut)

  useApprovalFocusAnchor(ticket.id, BEADS_APPROVAL_FOCUS_EVENT)

  const approvalAutosave = useDebouncedApprovalUiState({
    enabled: !isBeadsPending && fetchedBeads !== undefined && restoredDraftRef.current,
    snapshot: {
      isEditMode,
      editTab,
      jsonlDraft,
      structuredDraft,
      // The file the draft belongs to, so a restore can tell whether it still
      // does.
      contentSha256: draftBaseSha256,
    },
    ticketId: ticket.id,
    scope: uiStateScope,
    saveUiState,
    lastSavedSnapshotRef,
    queryClient,
    initialUpdatedAt: persistedUiState?.updatedAt,
    initialFlushState: uiStateFlushState,
    restoredDraftRef,
    restoredSnapshotRef,
  })
  const { clearConflict: clearAutosaveConflict } = approvalAutosave

  function resetDraftsFromSaved(nextTab: EditTab = 'structured') {
    startTransition(() => {
      setStructuredDraft(baseStructuredDraft)
      setJsonlDraft(rawJsonl)
      setEditTab(nextTab)
      setSaveError(null)
      setApproveError(null)
      setStaleSave(false)
      setDraftBaseSha256(currentContentSha256)
    })
  }

  function openEditor() {
    if (!draftRestored) skipRestoreRef.current = true
    resetDraftsFromSaved('structured')
    setIsEditMode(true)
  }

  const handleSave = useCallback(async () => {
    if (!draftBaseSha256) {
      setSaveError('Reload the beads before editing so the saved version can be checked.')
      return
    }
    if (editTab === 'jsonl') {
      const error = validateJsonl(jsonlDraft)
      if (error) {
        setSaveError(error)
        return
      }
    } else if (hasMalformedLines || hasUnrepresentableLines) {
      // The structured editor holds only the records that parsed, so saving it
      // over the file is a deletion of everything else in it.
      const lines = hasMalformedLines ? malformedLines : unrepresentableLines
      const summary = hasMalformedLines ? malformedLineSummary : unrepresentableLineSummary
      setSaveError(
        `${summary} ${hasMalformedLines ? 'could not be read' : 'does not describe a bead'}, and the structured editor `
        + `does not contain ${lines.length === 1 ? 'it' : 'them'}. Repair the file in the JSONL tab instead; saving `
        + `from here would drop ${lines.length === 1 ? 'that line' : 'those lines'}.`,
      )
      return
    } else if (hasUnrepresentableCommands) {
      setSaveError(
        `${unrepresentableCommandBeadIds.join(', ')} store a test command the structured editor cannot read, and `
        + 'saving from here would drop it. Edit them in the JSONL tab instead.',
      )
      return
    } else if (hasUnstructuredGuidance) {
      setSaveError(
        `${unstructuredGuidanceBeadIds.join(', ')} store context guidance as free text, which the structured editor `
        + 'cannot show. Edit them in the JSONL tab instead; saving from here would replace that text with empty lists.',
      )
      return
    }

    setIsSaving(true)
    setSaveError(null)
    const saveDraftRevision = draftRevisionRef.current

    let staleResponse = false
    try {
      const parsedJsonlDraft = editTab === 'jsonl' ? jsonlToBeadsArray(jsonlDraft) : null
      const beadsToSave = editTab === 'structured' && structuredDraft
        ? structuredDraft.map(buildBeadForSave)
        : parsedJsonlDraft?.beads ?? []

      const response = await fetch(apiTicketPath(ticket.id, 'beads'), {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          // The file this draft was built on. The route refuses the write if
          // the tracker changed in between, rather than overwriting whatever
          // landed — a repair of the damaged lines, most likely.
          'X-Content-Sha256': draftBaseSha256,
          // Which editor produced it, for the edit receipt.
          'X-Edit-Surface': editTab,
          // Preserve the original JSONL positions so server validation can
          // name the line the operator edited even when the draft contains
          // blank lines. Source metadata belongs to the request body so it
          // remains part of the structured payload rather than a header value.
        },
        body: JSON.stringify({
          beads: beadsToSave,
          ...(parsedJsonlDraft ? { sourceLines: parsedJsonlDraft.sourceLines } : {}),
        }),
      })

      // The server also answers 409 while a coverage fix runs, when the file has
      // not changed and reloading would only lose the draft. A stale save is the
      // one that carries the current hash; its wording may change.
      if (response.status === 409) {
        const refusal: unknown = await response.clone().json().catch(() => null)
        staleResponse = isRecord(refusal) && typeof refusal.currentContentSha256 === 'string'
      }
      await throwIfNotOk(response, 'Failed to save beads')

      // Cache only the server's canonical tuple. The route derives dependency
      // inverses and applies alias precedence before writing, so the submitted
      // array can differ from the file. Pairing the draft with the response
      // hash would make that mismatch look like a clean save.
      let parsedPayload: unknown = null
      try {
        parsedPayload = await response.json() as unknown
      } catch {
        // A successful response without JSON is malformed for this protocol.
        // The invalidation below will reload the canonical file instead.
      }
      const savedPayload = isRecord(parsedPayload)
        && Array.isArray(parsedPayload.beads)
        && typeof parsedPayload.rawContent === 'string'
        && typeof parsedPayload.contentSha256 === 'string'
        && Array.isArray(parsedPayload.malformedLines)
        && Array.isArray(parsedPayload.unrepresentableLines)
        ? parsedPayload as unknown as BeadsArtifactResponse
        : null
      const responseContentSha256 = typeof response.headers?.get === 'function'
        ? response.headers.get('X-Content-Sha256')
        : null
      if (!savedPayload || (responseContentSha256 && responseContentSha256 !== savedPayload.contentSha256)) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['artifact', ticket.id, 'beads', 'approval'] }),
          queryClient.invalidateQueries({ queryKey: ['artifact', ticket.id, 'beads'] }),
          queryClient.invalidateQueries({ queryKey: ['ticket', ticket.id] }),
        ])
        throw new Error('Save succeeded but did not return canonical bead content; reload to verify the saved tracker.')
      }
      const savedBeads = savedPayload.beads
      const savedRawContent = savedPayload.rawContent
      const nextContentSha256 = savedPayload.contentSha256
      queryClient.setQueryData(['artifact', ticket.id, 'beads', 'approval'], {
        beads: savedBeads,
        contentSha256: nextContentSha256,
        rawContent: savedRawContent,
        malformedLines: savedPayload.malformedLines,
        unrepresentableLines: savedPayload.unrepresentableLines,
      } satisfies BeadsArtifactResponse)
      queryClient.setQueryData(['artifact', ticket.id, 'beads'], savedBeads)
      queryClient.invalidateQueries({ queryKey: ['artifact', ticket.id, 'beads', 'approval'] })
      queryClient.invalidateQueries({ queryKey: ['artifact', ticket.id, 'beads'] })
      queryClient.invalidateQueries({ queryKey: ['ticket', ticket.id] })
      clearTicketArtifactsCache(queryClient, ticket.id)

      clearAutosaveConflict()
      setDraftBaseSha256(nextContentSha256)
      // Text typed while the save was running is not in the saved file yet.
      if (draftRevisionRef.current !== saveDraftRevision) return

      // What was just written is the file now. Left as they were, the drafts
      // are autosaved again a moment later and a reload restores them as
      // "unsaved changes" against a file that already has them.
      setJsonlDraft(savedRawContent)
      setStructuredDraft(null)
      setIsEditMode(false)
      setEditTab('structured')
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Save failed'
      // A refused save means the file on disk is not the one this draft was
      // built on, and the screen is still showing the old one. Saying so, and
      // offering the way back, is the whole point of refusing rather than
      // overwriting.
      setSaveError(staleResponse
        ? `${message}. Reload to work from the file that is there now. Reloading replaces your draft with it.`
        : message)
      setStaleSave(staleResponse)
    } finally {
      setIsSaving(false)
    }
  }, [clearAutosaveConflict, draftBaseSha256, editTab, hasMalformedLines, hasUnrepresentableLines, hasUnrepresentableCommands, hasUnstructuredGuidance, jsonlDraft, malformedLineSummary, malformedLines, structuredDraft, ticket.id, unrepresentableCommandBeadIds, unrepresentableLineSummary, unrepresentableLines, unstructuredGuidanceBeadIds, queryClient])

  const handleApprove = useCallback(async () => {
    setIsApproving(true)
    setApproveError(null)

    try {
      await approveArtifact(queryClient, {
        ticketId: ticket.id,
        domain: 'beads',
        expectedContentSha256: currentContentSha256,
        gapAcknowledgementReason: gapReason,
        failureMessage: 'Failed to approve beads',
      })
      setIsEditMode(false)
      setEditTab('structured')
    } catch (error) {
      setApproveError(error instanceof Error ? error.message : 'Failed to approve beads')
    } finally {
      setIsApproving(false)
    }
  }, [currentContentSha256, gapReason, ticket.id, queryClient])

  const handleFixCoverageGaps = useCallback(async () => {
    setIsFixingCoverageGaps(true)
    setCoverageFixError(null)

    try {
      await fixCoverageGaps(queryClient, { ticketId: ticket.id, domain: 'beads' })
      // The acknowledgement described the gaps that were just repaired. Keeping
      // it would attach an explanation for old gaps to a later approval.
      setGapReason('')
      setIsEditMode(false)
      setEditTab('structured')
    } catch (error) {
      setCoverageFixError(error instanceof Error ? error.message : 'Failed to fix coverage gaps')
    } finally {
      setIsFixingCoverageGaps(false)
    }
  }, [ticket.id, queryClient])

  const { requestTabChange, handleToggleEdit, handleConfirmDiscard } = useApprovalEditMode<EditTab>({
    editTab,
    isEditMode,
    setIsEditMode,
    hasUnsavedChanges,
    discardTarget,
    setDiscardTarget,
    clearDiscardTarget: () => setDiscardTarget(null),
    resetDraftsFromSaved,
    openEditor,
    exitTab: 'structured',
  })



  return (
    <div ref={containerRef} className="h-full flex flex-col overflow-hidden">
      <Dialog open={discardTarget !== null} onOpenChange={(open) => !open && setDiscardTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm">Discard unsaved beads edits?</DialogTitle>
            <DialogDescription className="text-sm text-muted-foreground">
              Switching editors or leaving edit mode resets the current draft back to the last saved beads artifact.
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setDiscardTarget(null)}>
              Keep Editing
            </Button>
            <Button type="button" size="sm" onClick={handleConfirmDiscard}>
              Discard Changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <div className="p-4 space-y-3 shrink-0">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-semibold">Beads Breakdown</span>
          <span className="flex-1 text-xs text-muted-foreground">Review the implementation beads with tests and dependencies, edit if needed, then approve.</span>
          <Button
            variant="outline"
            size="sm"
            onClick={handleToggleEdit}
            disabled={!isEditMode && !canStartEditing}
            className="text-xs shrink-0"
          >
            {isEditMode ? 'View' : 'Edit'}
          </Button>
          <Button
            size="sm"
            onClick={handleApprove}
            disabled={isApproving || isSaving || isFixingCoverageGaps || isCoverageUnknown || (isEditMode && hasUnsavedChanges) || hasLiveDraftConflict || beadsArray.length === 0 || hasMalformedLines || hasUnrepresentableLines || hasUnrepresentableCommands || hasUnstructuredGuidance || hasMissingCommandReasons || !currentContentSha256 || ticket.status !== 'WAITING_BEADS_APPROVAL'}
            className="text-xs shrink-0"
          >
            {isApproving ? 'Approving...' : coverageWarning?.gaps.length ? 'Approve with gaps' : 'Approve'}
          </Button>
        </div>

        {hasMalformedLines || hasUnrepresentableLines ? (
          <div
            role="status"
            className="rounded-md border border-amber-300 bg-amber-50/70 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200"
          >
            {hasMalformedLines ? (
              <div>
                {malformedLineSummary} could not be read as JSON and {malformedLines.length === 1 ? 'is' : 'are'} not in
                the structured editor.
              </div>
            ) : null}
            {hasUnrepresentableLines ? (
              <div>
                {unrepresentableLineSummary} {unrepresentableLines.length === 1 ? 'holds' : 'hold'} valid JSON that is
                not a bead, so {unrepresentableLines.length === 1 ? 'it is' : 'they are'} not in the structured editor
                either.
              </div>
            ) : null}
            <div>
              Open the JSONL tab to repair the file. Approving is blocked until every line reads as a bead.
            </div>
          </div>
        ) : null}

        {hasUnrepresentableCommands || hasUnstructuredGuidance ? (
          <div
            role="status"
            className="rounded-md border border-amber-300 bg-amber-50/70 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200"
          >
            {hasUnrepresentableCommands ? (
              <div>
                Approval is blocked because {unrepresentableCommandBeadIds.join(', ')} contain test commands the
                structured contract cannot represent. Repair those commands in the JSONL tab; they will not be
                converted to an implicit shell command.
              </div>
            ) : null}
            {hasUnstructuredGuidance ? (
              <div>
                Approval is blocked because {unstructuredGuidanceBeadIds.join(', ')} contain context guidance outside
                the structured fields. Repair it in the JSONL tab so the text is not lost.
              </div>
            ) : null}
          </div>
        ) : null}

        {hasMissingCommandReasons ? (
          <div
            role="status"
            className="rounded-md border border-amber-300 bg-amber-50/70 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200"
          >
            Approval is blocked because {missingCommandReasonBeadIds.join(', ')} have no planned test command or
            reason. Add a command, or explain why no automated command applies, before approving.
          </div>
        ) : null}

        {hasLiveDraftConflict ? (
          <div
            role="alert"
            className="rounded-md border border-amber-300 bg-amber-50/70 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200"
          >
            The beads file changed while this draft was open. Reload it before saving or approving so another writer's
            changes stay safe.
          </div>
        ) : null}

        <PhaseArtifactsPanel
          phase={phase}
          isCompleted={false}
          ticketId={ticket.id}
          councilMemberCount={councilMemberCount}
          councilMemberNames={councilMemberNames.length > 0 ? councilMemberNames : undefined}
        />

        {isEditMode ? (
          <ApprovalEditToolbar
            tabs={[{ id: 'structured', label: 'Structured' }, { id: 'jsonl', label: 'JSONL' }]}
            activeTab={editTab}
            onTabChange={requestTabChange}
            autosave={approvalAutosave}
            onSave={handleSave}
            isSaving={isSaving}
            saveDisabled={isSaving || !hasUnsavedChanges || !draftBaseSha256}
          />
        ) : null}

        {saveError ? (
          <div className="flex items-center gap-2">
            <p role="alert" className="text-xs text-red-500">{saveError}</p>
            {staleSave ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="text-xs shrink-0"
                onClick={() => {
                  // Rebased onto what lands, not merely refetched. The restore
                  // effect runs once, so the drafts would otherwise keep the
                  // refused bytes while the autosave re-anchored them to the
                  // *new* hash — after which the next save passes the guard and
                  // overwrites the file this reload just fetched.
                  void refetchBeads().then((result) => {
                    const next = result.data
                    // A failed refetch still returns the old file; keep the draft and this button.
                    if (!next || result.isError) return
                    setStaleSave(false)
                    setSaveError(null)
                    setJsonlDraft(next.rawContent)
                    setStructuredDraft(next.beads.length > 0 ? parseBeadsForEditor(next.beads) : null)
                    setDraftBaseSha256(next.contentSha256)
                  })
                }}
              >
                Reload file
              </Button>
            ) : null}
          </div>
        ) : null}
        {approveError ? <p role="alert" className="text-xs text-red-500">{approveError}</p> : null}
      </div>

      {/* Artifact content */}
      <div className="flex-1 min-h-0 px-4 pb-2 overflow-auto">
        <div className="space-y-3">
          {coverageWarning ? (
            <CoverageApprovalWarning
              warning={coverageWarning}
              onFixGaps={handleFixCoverageGaps}
              isFixing={isFixingCoverageGaps}
              fixError={coverageFixError}
              gapReason={gapReason}
              onGapReasonChange={setGapReason}
              gapReasonDisabled={isApproving || isFixingCoverageGaps}
            />
          ) : null}
          {isCoverageUnknown && !isArtifactsError ? (
            <div role="status" className="text-xs text-muted-foreground">Checking beads coverage before approval…</div>
          ) : hasCoverageRun && isArtifactsError ? (
            <QueryErrorNotice
              title={hasCachedArtifacts
                ? 'The last coverage result is still shown, but its refresh failed, so approval stays blocked.'
                : 'Coverage could not be checked, so this plan cannot be approved yet.'}
              error={artifactsError}
              onRetry={() => void refetchArtifacts()}
            />
          ) : null}
          {isBeadsError && fetchedBeads !== undefined ? (
            <QueryErrorNotice
              title="Showing the last beads that loaded. The refresh failed."
              error={beadsError}
              onRetry={() => void refetchBeads()}
            />
          ) : null}
          {isBeadsError && fetchedBeads === undefined ? (
            <QueryErrorNotice
              className="py-8"
              title="The beads artifact could not be loaded."
              error={beadsError}
              onRetry={() => void refetchBeads()}
            />
          ) : isBeadsPending ? (
            <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">Loading beads…</div>
          ) : isEditMode ? (
            <div className="space-y-3 rounded-2xl border border-border bg-muted/20 p-3">
              {editTab === 'jsonl' ? (
                <div className="space-y-3">
                  <div className="rounded-xl border border-border bg-background/80 p-3 text-xs text-muted-foreground">
                    JSONL mode gives full control over the beads artifact. Each line is one bead as a JSON object.
                  </div>
                  <YamlEditor
                    value={jsonlDraft}
                    onChange={(value) => {
                      draftRevisionRef.current += 1
                      setJsonlDraft(value)
                    }}
                    className="min-h-[520px] rounded-xl border border-border bg-background"
                  />
                  {jsonlValidation ? (
                    <div className="rounded-md border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/20 dark:text-red-200">
                      {jsonlValidation}
                    </div>
                  ) : (
                    <div className="rounded-md border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/20 dark:text-emerald-200">
                      JSONL looks structurally valid.
                    </div>
                  )}
                </div>
              ) : structuredEditorBlocked ? (
                <div className="rounded-md border border-amber-300 bg-amber-50/70 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200">
                  {hasMalformedLines || hasUnrepresentableLines ? (
                    <>
                      The structured editor is unavailable while the tracker holds rows it cannot represent: it would
                      contain only the beads it could read, and saving it would delete the rest. Repair the file in the
                      JSONL tab instead, which opens on the file as stored.
                    </>
                  ) : hasUnstructuredGuidance ? (
                    <>
                      The structured editor has no field for context guidance written as free text, so saving from it
                      would replace that text with empty lists. Edit {unstructuredGuidanceBeadIds.join(', ')} in the
                      JSONL tab instead.
                    </>
                  ) : (
                    <>
                      The structured editor cannot read every test command on {unrepresentableCommandBeadIds.join(', ')}
                      {' '}(an older form it does not model), and saving from it would drop them. Edit those beads in
                      the JSONL tab instead.
                    </>
                  )}
                </div>
              ) : structuredDraft && structuredDraft.length > 0 ? (
                <BeadsApprovalEditor
                  beads={structuredDraft}
                  disabled={isSaving}
                  onChange={setStructuredDraft}
                  hasPrd={!ticket.effectiveFastTrackEnabled}
                />
              ) : (
                <div className="rounded-md border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/20 dark:text-red-200">
                  No beads data available to edit. Switch to JSONL mode to create beads from scratch.
                </div>
              )}
            </div>
          ) : beadsArray.length > 0 ? (
            <BeadsDraftView content={beadsArrayToJsonl(beadsArray)} />
          ) : (
            <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">No beads artifact available yet.</div>
          )}
        </div>
      </div>

      <CollapsiblePhaseLogSection
        phase={phase}
        phaseAttempt={logPhaseAttempt}
        logMode={logMode}
        ticket={ticket}
        defaultExpanded={false}
        variant="bottom"
        className="px-4 pb-4"
        resizeContainerRef={containerRef}
      />
    </div>
  )
}

function parseApprovalSnapshotRaw(content: string | null | undefined): string {
  if (!content) return ''
  try {
    const parsed = JSON.parse(content) as { raw?: unknown }
    return typeof parsed.raw === 'string' ? parsed.raw : ''
  } catch {
    return ''
  }
}

function ReadOnlyApprovalAttemptView({
  ticket,
  phase,
  artifactType,
  phaseAttempt,
  logPhaseAttempt,
}: {
  ticket: Ticket
  phase: string
  artifactType: 'interview' | 'prd' | 'beads'
  phaseAttempt?: number
  logPhaseAttempt?: number
}) {
  const councilMemberNames = useMemo(
    () => ticket.lockedCouncilMembers.filter((memberId) => memberId.trim().length > 0),
    [ticket.lockedCouncilMembers],
  )
  const councilMemberCount = councilMemberNames.length || 3
  const archivedAttempt = typeof phaseAttempt === 'number'
  const artifactState = useTicketArtifacts(ticket.id, {
    phase,
    ...(archivedAttempt ? { phaseAttempt } : {}),
  })
  const artifacts = useMemo(() => artifactState.artifacts ?? [], [artifactState.artifacts])
  const snapshotArtifactType = `approval_snapshot:${artifactType}`
  const snapshotRaw = useMemo(() => {
    const snapshotArtifact = artifacts.find((artifact) => artifact.artifactType === snapshotArtifactType)
    return parseApprovalSnapshotRaw(snapshotArtifact?.content)
  }, [artifacts, snapshotArtifactType])
  // The interview endpoint answers for the interview artifact only. Left always
  // enabled, opening a read-only PRD or beads attempt still called it, and its
  // failure then surfaced against an artifact type it says nothing about.
  const {
    data: interviewData,
    isError: isInterviewError,
    error: interviewError,
    refetch: refetchInterview,
  } =
    useInterviewQuestions(ticket.id, {
      enabled: Boolean(ticket.id) && artifactType === 'interview' && !archivedAttempt,
    })
  const {
    data: prdContent,
    isError: isPrdError,
    error: prdError,
    refetch: refetchPrd,
  } = useQuery({
    queryKey: ['artifact', ticket.id, 'prd', archivedAttempt ? phaseAttempt : 'live'],
    queryFn: async ({ signal }) => {
      const response = await fetch(apiFilePath(ticket.id, 'prd'), { signal })
      await throwIfNotOk(response, 'Failed to load PRD')
      const payload = await response.json() as { content?: string }
      return payload.content ?? ''
    },
    enabled: artifactType === 'prd' && !archivedAttempt,
    staleTime: QUERY_STALE_TIME_5M,
  })
  const {
    data: beadsContent,
    isError: isBeadsError,
    error: beadsError,
    refetch: refetchBeads,
  } = useQuery({
    queryKey: ['artifact', ticket.id, 'beads', archivedAttempt ? phaseAttempt : 'live'],
    queryFn: async ({ signal }) => {
      const response = await fetch(apiTicketPath(ticket.id, 'beads'), { signal })
      await throwIfNotOk(response, 'Failed to load beads')
      const payload = await response.json()
      return Array.isArray(payload) ? beadsArrayToJsonl(payload) : ''
    },
    enabled: artifactType === 'beads' && !archivedAttempt,
    staleTime: QUERY_STALE_TIME_5M,
  })

  const contentError = archivedAttempt
    ? (artifactState.isError ? { error: artifactState.error, retry: artifactState.refetch } : null)
    : artifactType === 'interview'
      ? (isInterviewError ? { error: interviewError, retry: refetchInterview } : null)
      : artifactType === 'prd'
        ? (isPrdError ? { error: prdError, retry: refetchPrd } : null)
        : (isBeadsError ? { error: beadsError, retry: refetchBeads } : null)

  const hasContentResult = archivedAttempt
    ? artifactState.artifacts !== undefined
    : artifactType === 'interview'
      ? interviewData !== undefined
      : artifactType === 'prd'
        ? prdContent !== undefined
        : beadsContent !== undefined
  const contentPending = !hasContentResult && !contentError

  const content = artifactType === 'interview'
    ? (archivedAttempt ? snapshotRaw : (interviewData?.raw ?? ''))
    : artifactType === 'prd'
      ? (archivedAttempt ? snapshotRaw : (prdContent ?? ''))
      : (archivedAttempt ? snapshotRaw : (beadsContent ?? ''))
  const hasMeaningfulContent = content.trim().length > 0

  const interviewDocument = useMemo(
    () => artifactType === 'interview'
      ? normalizeInterviewDocumentLike(archivedAttempt ? null : interviewData?.document) ?? parseInterviewDocument(content)
      : null,
    [archivedAttempt, artifactType, content, interviewData?.document],
  )
  const prdDocument = useMemo(
    () => artifactType === 'prd'
      ? normalizePrdDocumentLike(parsePrdDocument(content) ?? parsePrdDocumentContent(content).document)
      : null,
    [artifactType, content],
  )

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="p-4 space-y-3 shrink-0">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-semibold">
            {artifactType === 'interview'
              ? 'Interview Results'
              : artifactType === 'prd'
                ? 'Product Requirements Document'
                : 'Beads Breakdown'}
          </span>
          <span className="flex-1 text-xs text-muted-foreground">
            {archivedAttempt
              ? 'This archived attempt is read-only. You can inspect and copy its content, but it can no longer be used by the workflow.'
              : 'This approval view is read-only.'}
          </span>
        </div>

        <PhaseArtifactsPanel
          phase={phase}
          isCompleted={ticket.status !== phase}
          ticketId={ticket.id}
          councilMemberCount={councilMemberCount}
          councilMemberNames={councilMemberNames.length > 0 ? councilMemberNames : undefined}
          artifactState={artifactState}
        />
      </div>

      <div className="flex-1 min-h-0 px-4 pb-2 overflow-auto">
        {contentPending ? (
          <div role="status" className="flex items-center justify-center py-8 text-xs text-muted-foreground">
            Loading artifact…
          </div>
        ) : contentError && !hasContentResult ? (
          <QueryErrorNotice
            className="py-8"
            title="This artifact could not be loaded."
            error={contentError.error}
            onRetry={() => void contentError.retry()}
          />
        ) : (
          <>
            {contentError ? (
              <QueryErrorNotice
                className="mb-3"
                title={hasMeaningfulContent
                  ? 'Artifact refresh failed. Previously loaded content remains available.'
                  : 'Artifact refresh failed. The last result contained no content.'}
                error={contentError.error}
                onRetry={() => void contentError.retry()}
              />
            ) : null}
            {artifactType === 'interview' ? (
              interviewDocument ? (
                <InterviewDocumentView document={interviewDocument} hideAiAnswerBadge />
              ) : (
                <RawArtifactBlock content={hasMeaningfulContent ? content : ''} emptyLabel="No interview artifact available." />
              )
            ) : artifactType === 'prd' ? (
              prdDocument ? (
                <PrdDocumentView document={prdDocument as PrdDocument} />
              ) : (
                <RawArtifactBlock content={hasMeaningfulContent ? content : ''} emptyLabel="No PRD artifact available." />
              )
            ) : hasMeaningfulContent ? (
              <BeadsDraftView content={content} />
            ) : (
              <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">No beads artifact available.</div>
            )}
          </>
        )}
      </div>

      <CollapsiblePhaseLogSection
        phase={phase}
        phaseAttempt={logPhaseAttempt ?? (archivedAttempt ? phaseAttempt : undefined)}
        logMode={archivedAttempt ? 'snapshot' : 'live'}
        ticket={ticket}
        defaultExpanded={false}
        variant="bottom"
        className="px-4 pb-4"
      />
    </div>
  )
}

function resolveApprovalPhase(artifactType: ApprovalViewProps['artifactType'], phase?: string): string {
  if (phase) return phase
  if (artifactType === 'interview') return 'WAITING_INTERVIEW_APPROVAL'
  if (artifactType === 'prd') return 'WAITING_PRD_APPROVAL'
  if (artifactType === 'beads') return 'WAITING_BEADS_APPROVAL'
  return 'WAITING_EXECUTION_SETUP_APPROVAL'
}

export function ApprovalView({ ticket, phase, artifactType, readOnly }: ApprovalViewProps) {
  const resolvedPhase = resolveApprovalPhase(artifactType, phase)
  const {
    attempts,
    selectedAttempt,
    setManualSelectedAttemptNumber,
    archivedAttemptNumber,
    logPhaseAttempt,
    logMode,
    isLoading: isAttemptsLoading,
    isError: isAttemptsError,
    error: attemptsError,
    refetch: refetchAttempts,
    isPhaseVersionUnknown,
  } = useSelectedPhaseAttempt(ticket.id, resolvedPhase)
  const attemptNumber = selectedAttemptNumber(selectedAttempt, attempts)
  const selector = isAttemptsError ? (
    <div className="px-4 pt-4 shrink-0">
      <PhaseAttemptsUnavailable error={attemptsError} onRetry={() => void refetchAttempts()} />
    </div>
  ) : attemptNumber !== undefined && attempts.length > 1 ? (
    <div className="px-4 pt-4 shrink-0">
      <PhaseAttemptSelector
        attempts={attempts}
        value={attemptNumber}
        onChange={setManualSelectedAttemptNumber}
      />
    </div>
  ) : null

  if (readOnly && isAttemptsLoading) {
    return (
      <div className="h-full flex flex-col min-h-0">
        {selector}
        <div role="status" className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          Loading phase version…
        </div>
      </div>
    )
  }

  if (readOnly && isPhaseVersionUnknown) {
    return <div className="h-full flex flex-col min-h-0">{selector}</div>
  }

  if (artifactType === 'execution_setup_plan') {
    const isArchivedAttempt = archivedAttemptNumber != null
    return (
      <div className="h-full flex flex-col min-h-0">
        {selector}
        <div className="flex-1 min-h-0">
          <ExecutionSetupPlanApprovalPane
            ticket={ticket}
            readOnly={readOnly || isArchivedAttempt}
            phaseAttempt={isArchivedAttempt ? archivedAttemptNumber : undefined}
            logPhaseAttempt={logPhaseAttempt}
            logMode={logMode}
          />
        </div>
      </div>
    )
  }

  if (readOnly || archivedAttemptNumber != null) {
    return (
      <div className="h-full flex flex-col min-h-0">
        {selector}
        <div className="flex-1 min-h-0">
          <ReadOnlyApprovalAttemptView
            ticket={ticket}
            phase={resolvedPhase}
            artifactType={artifactType}
            phaseAttempt={archivedAttemptNumber}
            logPhaseAttempt={logPhaseAttempt}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="h-full flex flex-col min-h-0">
      {selector}
      <div className="flex-1 min-h-0">
        {artifactType === 'interview'
          ? <InterviewApprovalPane ticket={ticket} phase={resolvedPhase} logPhaseAttempt={logPhaseAttempt} logMode={logMode} />
          : artifactType === 'prd'
            ? <PrdApprovalPane ticket={ticket} phase={resolvedPhase} logPhaseAttempt={logPhaseAttempt} logMode={logMode} />
            : <BeadsApprovalPane ticket={ticket} phase={resolvedPhase} logPhaseAttempt={logPhaseAttempt} logMode={logMode} />}
      </div>
    </div>
  )
}
