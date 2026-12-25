import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, Download, FileUp, Link2, Loader2, RefreshCw, ShieldCheck, SkipForward, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { LoadingText } from '@/components/ui/LoadingText'
import type { Ticket } from '@/hooks/useTickets'
import { useSaveTicketUIState, useTicketUIState } from '@/hooks/useTickets'
import { useProjects } from '@/hooks/useProjects'
import { useProfile } from '@/hooks/useProfile'
import {
  manualQaEvidenceUrl,
  newManualQaActionId,
  useManualQaIndex,
  useManualQaRound,
  useRemoveManualQaEvidence,
  useResolveManualQaDrift,
  useSkipManualQa,
  useSubmitManualQa,
  useUploadManualQaEvidence,
  type ManualQaDraft,
  type ManualQaEvidence,
  type ManualQaItemResult,
  type ManualQaResultStatus,
  type ManualQaSummary,
} from '@/hooks/useManualQA'
import { cn } from '@/lib/utils'
import { DRAFT_AUTOSAVE_DEBOUNCE_MS } from '@/lib/constants'
import { flushTicketUiStateSnapshot, UI_STATE_FLUSH_ERROR_EVENT, useUiStateRead } from '@/components/workspace/approvalHooks'
import { getTicketUiStateRevision, holdTicketUiStateRevision, rememberTicketUiStateRevision } from '@/lib/ticketUiStateRevision'
import { ArtifactProcessingNotice } from '@/components/workspace/artifactViewers/ArtifactProcessingNotice'
import { CollapsibleSection } from '@/components/workspace/artifactViewers/CollapsibleSection'
import { useTicketArtifacts } from '@/hooks/useTicketArtifacts'
import { findLatestCompanionArtifact, parseArtifactCompanionPayload } from '@/components/workspace/artifactCompanionUtils'
import type { ArtifactStructuredOutputData } from '@/components/workspace/phaseArtifactTypes'
import type { ArtifactProcessingStatus } from '@/components/workspace/artifactProcessingNotice'
import { CollapsiblePhaseLogSection } from '@/components/workspace/CollapsiblePhaseLogSection'
import { SHARED_PROFILE_DEFAULTS as PROFILE_DEFAULTS } from '@shared/profileDefaults'
import { ManualQaSetting } from '@/components/manual-qa/ManualQaSetting'
import { resolveManualQaSettingLabel } from '@/lib/manualQaSetting'
import { buildCanonicalManualQaDraft, buildDefaultManualQaImprovementContext, composeManualQaImprovementPreview, validateManualQaItem, validateManualQaMergeGroups } from '@/lib/manualQaDraft'
import { AutosaveStatus } from './AutosaveStatus'
import { SkipReasonField } from './SkipReasonField'
import { QueryErrorNotice } from '@/components/shared/QueryErrorNotice'

interface ManualQAViewProps {
  ticket: Ticket
  readOnly?: boolean
}

interface PendingEvidenceUpload {
  key: string
  version: number
  file: File
  message: string
}

interface PersistedDraftResult {
  draft: ManualQaDraft
  revision: number
  confirmed: boolean
}

function EvidenceFilePicker({ itemId, onFiles }: { itemId: string; onFiles: (files: File[]) => Promise<void> }) {
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        aria-label={`Choose evidence files for ${itemId}`}
        onChange={async (event) => {
          const input = event.currentTarget
          const files = Array.from(input.files ?? [])
          await onFiles(files)
          input.value = ''
        }}
      />
      <Button type="button" size="sm" variant="outline" onClick={() => inputRef.current?.click()}>
        <FileUp className="mr-1 h-3 w-3" />Add files
      </Button>
    </>
  )
}

const RESULT_OPTIONS: Array<{ value: ManualQaResultStatus; label: string; className: string }> = [
  { value: 'pending', label: 'Pending', className: 'data-[selected=true]:bg-muted data-[selected=true]:text-foreground' },
  { value: 'pass', label: 'Pass', className: 'data-[selected=true]:border-green-500 data-[selected=true]:bg-green-500/10 data-[selected=true]:text-green-700 dark:data-[selected=true]:text-green-300' },
  { value: 'fail', label: 'Fail', className: 'data-[selected=true]:border-red-500 data-[selected=true]:bg-red-500/10 data-[selected=true]:text-red-700 dark:data-[selected=true]:text-red-300' },
  { value: 'waive', label: 'Waive', className: 'data-[selected=true]:border-amber-500 data-[selected=true]:bg-amber-500/10 data-[selected=true]:text-amber-700 dark:data-[selected=true]:text-amber-300' },
  { value: 'improvement', label: 'Improvement', className: 'data-[selected=true]:border-blue-500 data-[selected=true]:bg-blue-500/10 data-[selected=true]:text-blue-700 dark:data-[selected=true]:text-blue-300' },
]

const SAFE_RASTER_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'])

function emptyDraft(): ManualQaDraft {
  return { results: {} }
}

function resultFor(draft: ManualQaDraft, itemId: string): ManualQaItemResult {
  return draft.results[itemId] ?? { itemId, status: 'pending', evidenceIds: [] }
}

/** An upload that ends after its view was left is stored for its item, but could not be added to the draft. */
function withStoredEvidence(draft: ManualQaDraft, evidence: ManualQaEvidence[]): ManualQaDraft {
  const results = { ...draft.results }
  for (const { id, itemId } of evidence) {
    const result = results[itemId]
    if (result && !result.evidenceIds?.includes(id)) results[itemId] = { ...result, evidenceIds: [...(result.evidenceIds ?? []), id] }
  }
  return { ...draft, results }
}

function getUiRevision(state: unknown, fallback: number) {
  if (!state || typeof state !== 'object') return fallback
  const record = state as Record<string, unknown>
  for (const value of [record.revision, record.serverRevision, record.clientRevision]) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return fallback
}

function extractSavedDraft(value: unknown): ManualQaDraft | null {
  if (!value || typeof value !== 'object') return null
  const candidate = (value as { draft?: unknown }).draft ?? value
  if (!candidate || typeof candidate !== 'object') return null
  const results = (candidate as { results?: unknown }).results
  if (!results || typeof results !== 'object' || Array.isArray(results)) return null
  return candidate as ManualQaDraft
}

function evidenceSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function durationLabel(milliseconds: number) {
  const seconds = Math.round(milliseconds / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder > 0 ? `${minutes}m ${remainder}s` : `${minutes}m`
}

function ManualQaRoundSummary({ summary }: { summary: ManualQaSummary }) {
  const counts = summary.itemCounts
  return (
    <Card className="border-primary/30">
      <CardHeader><CardTitle className="flex flex-wrap items-center gap-2 text-sm">Round summary <Badge variant="outline">{summary.outcome.replace(/_/g, ' ')}</Badge></CardTitle></CardHeader>
      <CardContent className="space-y-3 text-xs">
        <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr_auto_1fr]">
          <dt className="text-muted-foreground">Checks</dt><dd>{summary.requiredItemCount} required · {summary.optionalItemCount} optional</dd>
          <dt className="text-muted-foreground">Results</dt><dd>{counts.pass} passed · {counts.fail} failed · {counts.waive} waived · {counts.improvement} improvements · {counts.pending} pending</dd>
          <dt className="text-muted-foreground">Evidence</dt><dd>{summary.evidenceCount} file{summary.evidenceCount === 1 ? '' : 's'}</dd>
          <dt className="text-muted-foreground">Duration</dt><dd>{durationLabel(summary.durationMs)}</dd>
          <dt className="text-muted-foreground">Coverage</dt><dd>{summary.coverage.covered} full · {summary.coverage.partiallyCovered} partial · {summary.coverage.uncovered} uncovered · {summary.coverage.notApplicable} not applicable</dd>
          <dt className="text-muted-foreground">Next action</dt><dd>{summary.nextAction?.replace(/_/g, ' ') ?? 'Recorded'}</dd>
          {summary.startedAt && <><dt className="text-muted-foreground">Started</dt><dd>{new Date(summary.startedAt).toLocaleString()}</dd></>}
          {summary.completedAt && <><dt className="text-muted-foreground">Completed</dt><dd>{new Date(summary.completedAt).toLocaleString()}</dd></>}
        </dl>
        {summary.waivedItems.length > 0 && <div><p className="font-medium">Waivers</p><ul className="mt-1 list-disc pl-5 text-muted-foreground">{summary.waivedItems.map((item) => <li key={item.itemId}><code>{item.itemId}</code>{item.reason ? `: ${item.reason}` : ''}</li>)}</ul></div>}
        {summary.skipReason && <p><span className="font-medium">Skip reason:</span> {summary.skipReason}</p>}
        {summary.createdFixBeadIds.length > 0 && <p><span className="font-medium">Fix beads:</span> <span className="font-mono">{summary.createdFixBeadIds.join(', ')}</span></p>}
        {summary.improvementTicketIds.length > 0 && <p><span className="font-medium">Improvement tickets:</span> <span className="font-mono">{summary.improvementTicketIds.join(', ')}</span></p>}
        {summary.modelCapability && <p className="text-muted-foreground">Evidence delivery: {summary.modelCapability.imageEvidenceMode.replace('_', ' ')} · model {summary.modelCapability.modelId ?? 'unavailable'}{summary.modelCapability.modelVariant ? ` (${summary.modelCapability.modelVariant})` : ''}</p>}
        {summary.message && <p className="text-muted-foreground">{summary.message}</p>}
      </CardContent>
    </Card>
  )
}

function ManualQaGeneration({ isGenerating }: { isGenerating: boolean }) {
  return (
    <div role="status" className="flex h-full items-center justify-center p-6">
      <Card className="max-w-xl">
        <CardContent className="flex flex-col items-center gap-4 p-8 text-center">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
          <div>
            <h3 className="font-semibold">{isGenerating ? 'Preparing your Manual QA checklist' : 'Loading your Manual QA checklist'}</h3>
            <p className="mt-2 text-sm text-muted-foreground">{isGenerating
              ? 'LoopTroop is generating user-run verification steps from the approved ticket, final tests, and focused implementation evidence. No action is needed, and LoopTroop will not start or control your application.'
              : 'The saved Manual QA checklist is loading.'}</p>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

export function ManualQAView({ ticket, readOnly = false }: ManualQAViewProps) {
  const isGenerating = ticket.status === 'GENERATING_QA_CHECKLIST'
  const indexQuery = useManualQaIndex(ticket.id)
  const { data: index, isPending: indexLoading, error: indexError } = indexQuery
  const { data: projects = [] } = useProjects()
  const { data: profile } = useProfile()
  const projectedVersion = ticket.manualQa?.activeVersion ?? null
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
  const activeVersion = index?.activeVersion ?? projectedVersion
  const artifactVersions = useMemo(
    () => (index?.versions ?? []).filter((entry) => entry.artifactAvailable).sort((left, right) => left.version - right.version),
    [index?.versions],
  )
  const activeArtifactVersion = artifactVersions.find((entry) => entry.version === activeVersion)?.version
    ?? (!index && ticket.status === 'WAITING_MANUAL_QA' && ticket.manualQa?.artifactAvailability.checklist ? activeVersion : null)
  const version = selectedVersion ?? activeArtifactVersion ?? artifactVersions.at(-1)?.version ?? null
  const versionIsArtifactBacked = version !== null && artifactVersions.some((entry) => entry.version === version)
  // A generation reservation exposes its version before checklist.yaml exists.
  // Do not cache that expected pre-artifact 404; historical rounds remain selectable.
  const roundQuery = useManualQaRound(ticket.id, version, !isGenerating || selectedVersion !== null || versionIsArtifactBacked)
  // Generation records its repairs in a companion artifact on its own phase.
  // Reading it here is what puts the trail in front of the person running the
  // checks, rather than only behind the past phase's artifact chip.
  const generationArtifacts = useTicketArtifacts(ticket.id, { phase: 'GENERATING_QA_CHECKLIST' })
  const generation = useMemo((): {
    structuredOutput?: ArtifactStructuredOutputData
    status: ArtifactProcessingStatus
  } => {
    const companion = findLatestCompanionArtifact(generationArtifacts.artifacts ?? [], 'manual_qa_checklist')
    const payload = parseArtifactCompanionPayload(companion?.content, 'manual_qa_checklist')
    const structuredOutput = payload?.structuredOutput
    return {
      ...(structuredOutput && typeof structuredOutput === 'object'
        ? { structuredOutput: structuredOutput as ArtifactStructuredOutputData }
        : {}),
      // The companion carries `validationError` when generation gave up. Without
      // reading it the notice defaults to "completed", so this screen and the
      // artifact chip described the same generation two different ways.
      status: typeof payload?.validationError === 'string' ? 'failed' : 'completed',
    }
  }, [generationArtifacts.artifacts])
  const { data: round, isPending: roundLoading, error: roundError } = roundQuery
  const scope = version === null ? 'manual_qa_draft:none' : `manual_qa_draft:v${version}`
  const uiState = useTicketUIState<ManualQaDraft>(ticket.id, scope, version !== null)
  const { isReading: isUiStateReading, timedOut: uiStateReadTimedOut } = useUiStateRead(ticket.id, scope, uiState)
  const queryClient = useQueryClient()
  const { mutateAsync: saveUiState } = useSaveTicketUIState()
  const submit = useSubmitManualQa()
  const skip = useSkipManualQa()
  const includeDrift = useResolveManualQaDrift('include')
  const discardDrift = useResolveManualQaDrift('discard')
  const uploadEvidence = useUploadManualQaEvidence()
  const removeEvidence = useRemoveManualQaEvidence()
  const [draft, setDraft] = useState<ManualQaDraft>(emptyDraft)
  const [draftSourceKey, setDraftSourceKey] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'conflict' | 'error'>('idle')
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [skipReason, setSkipReason] = useState('')
  const [skipOpen, setSkipOpen] = useState(false)
  const [linkDrafts, setLinkDrafts] = useState<Record<string, { url: string; label: string; error?: string }>>({})
  const [openLinkEditors, setOpenLinkEditors] = useState<Set<string>>(new Set())
  const [evidenceErrors, setEvidenceErrors] = useState<Record<string, string | undefined>>({})
  const [pendingEvidenceUploads, setPendingEvidenceUploads] = useState<Record<string, PendingEvidenceUpload[]>>({})
  const [uploadingEvidenceKeys, setUploadingEvidenceKeys] = useState<Set<string>>(new Set())
  const [uploadedEvidence, setUploadedEvidence] = useState<ManualQaEvidence[]>([])
  const [removedEvidenceIds, setRemovedEvidenceIds] = useState<Set<string>>(new Set())
  const [expandedEvidenceItems, setExpandedEvidenceItems] = useState<Set<string>>(new Set())
  const [driftError, setDriftError] = useState<string | null>(null)
  const [removingEvidenceIds, setRemovingEvidenceIds] = useState<Set<string>>(new Set())
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null)
  const draftRef = useRef(draft)
  const saveQueueRef = useRef<Promise<PersistedDraftResult>>(Promise.resolve({
    draft: emptyDraft(),
    revision: 0,
    confirmed: false,
  }))
  const savedDraftRef = useRef<ManualQaDraft | null>(null)
  // Set until the newer draft is loaded: every later write would carry its revision and replace it.
  const conflictRef = useRef(false)
  // Set from the click on Submit or Skip, which is before its request counts as pending.
  const decisionInFlightRef = useRef(false)
  // Saves the draft of a view that was left during a decision, for a decision that then fails.
  const saveAfterFailedDecisionRef = useRef<(() => void) | null>(null)
  // The revision that decision was made on. Opening another round moves `latestDraftRevisionRef`.
  const decisionRevisionRef = useRef(0)
  // The revision the results on screen are based on. A read that finds a newer one does not move it.
  const latestDraftRevisionRef = useRef(0)
  // What the round reported after a failed evidence or drift action. Only those may send it: they carry no results.
  const reportedRoundRevisionRef = useRef(0)
  const operationActionIdsRef = useRef(new Map<string, string>())
  const mutationIdentitiesRef = useRef(new Map<string, string>())
  const evidenceIdsRef = useRef(new Map<string, string>())
  const containerRef = useRef<HTMLDivElement>(null)
  draftRef.current = draft

  const selectedProject = projects.find((project) => project.id === ticket.projectId)
  const defaultImprovementManualQaEnabled = resolveManualQaSettingLabel(
    null,
    selectedProject?.manualQaOverride ?? null,
    profile?.manualQaEnabled ?? PROFILE_DEFAULTS.manualQaEnabled,
  ).enabled
  const selectedVersionEntry = artifactVersions.find((entry) => entry.version === version)

  const historical = Boolean(version !== null && activeVersion !== null && version !== activeVersion)
    || round?.readOnly === true
    || readOnly
  const submissionInProgress = Boolean(
    !historical
    && round?.operation?.actionId
    && round.operation.status !== 'complete',
  )
  const resumableOperationType = submissionInProgress ? (round?.operation?.operationType ?? 'submit') : null
  const draftKey = round && version !== null ? `${version}:${round.checklistHash ?? ''}` : null
  // Before the saved draft is in, a result recorded here would be replaced by it.
  const draftRestored = draftKey !== null && draftSourceKey === draftKey
  const editable = !historical && !submissionInProgress && draftRestored
  const checklist = round?.checklist
  const checklistHash = round?.checklistHash ?? ''
  const items = useMemo(() => checklist?.items ?? [], [checklist?.items])
  const evidence = useMemo(() => {
    const byId = new Map((round?.evidence ?? []).map((file) => [file.id, file]))
    for (const file of uploadedEvidence) byId.set(file.id, file)
    return [...byId.values()].filter((file) => !removedEvidenceIds.has(file.id))
  }, [removedEvidenceIds, round?.evidence, uploadedEvidence])

  const uiStateData = uiState.data
  const applyStoredDraft = useCallback((stored: typeof uiStateData) => {
    const saved = extractSavedDraft(stored?.data)
    const restored = saved ?? round?.draft ?? emptyDraft()
    const roundRevision = round?.draftRevision ?? 0
    const isUnconfirmedFlush = stored?.flushPending === true || stored?.flushFailed === true
    // An unconfirmed flush kept this tab's text, which may be older than the revision stored beside it.
    if (!isUnconfirmedFlush) {
      const revision = getUiRevision(stored, roundRevision)
      rememberTicketUiStateRevision(ticket.id, scope, saved ? revision : Math.max(revision, roundRevision))
    }
    latestDraftRevisionRef.current = getTicketUiStateRevision(ticket.id, scope)
    setDraft(restored)
    setSkipReason(restored.skipReason ?? '')
    setDirty(isUnconfirmedFlush)
    setLastSavedAt(stored?.updatedAt ? new Date(stored.updatedAt) : null)
    conflictRef.current = false
    setSaveState('idle')
  }, [round, scope, ticket.id])

  useEffect(() => {
    // Wait for the saved draft to arrive before deciding what this round's draft is. The query is
    // enabled as soon as `version` is known, and committing `draftSourceKey` while it is still
    // pending would lock the form to the round's own draft — the effect returns early on a matching
    // key, so a saved draft resolving a moment later would be silently ignored. `isPending` is a
    // dependency so a failed request still releases the gate and falls back to the round's draft.
    // A cached draft waits for its refetch too: another tab may have saved a newer one, and that
    // read makes the next autosave current, so it would overwrite the newer draft.
    if (!round || draftKey === null || isUiStateReading || (uiState.isPending && !uiStateReadTimedOut)) return
    if (draftSourceKey === draftKey) return
    applyStoredDraft(uiState.data)
    reportedRoundRevisionRef.current = 0
    setDraftSourceKey(draftKey)
    setUploadedEvidence([])
    setRemovedEvidenceIds(new Set())
    setExpandedEvidenceItems(new Set())
    setOpenLinkEditors(new Set())
  }, [applyStoredDraft, draftKey, draftSourceKey, round, uiState.data, uiState.isPending, isUiStateReading, uiStateReadTimedOut])

  useEffect(() => (draftRestored ? holdTicketUiStateRevision(ticket.id, scope) : undefined), [draftRestored, scope, ticket.id])

  // A later read can find a draft another tab saved. Unsaved results stay on screen and must not
  // replace it; results without unsaved changes make way, so a decision cannot send the older ones.
  useEffect(() => {
    if (!draftRestored || !uiStateData || decisionInFlightRef.current || uiStateData.flushPending || uiStateData.flushFailed) return
    const revision = getUiRevision(uiStateData, 0)
    const isNewer = revision > getTicketUiStateRevision(ticket.id, scope)
    // A round whose submission has started offers no reload, so a conflict would block resuming it.
    if (!isNewer && (editable || !conflictRef.current)) {
      latestDraftRevisionRef.current = getTicketUiStateRevision(ticket.id, scope)
      return
    }
    if (editable && (dirty || conflictRef.current)) {
      rememberTicketUiStateRevision(ticket.id, scope, revision)
      conflictRef.current = true
      setSaveState('conflict')
      return
    }
    applyStoredDraft(uiStateData)
  }, [applyStoredDraft, dirty, draftRestored, editable, scope, submitError, ticket.id, uiStateData])

  // The round can report a newer draft before the draft itself is read again.
  const { refetch: refetchUiState } = uiState
  const roundDraftRevision = round?.draftRevision ?? 0
  useEffect(() => {
    if (draftRestored && roundDraftRevision > getTicketUiStateRevision(ticket.id, scope)) void refetchUiState()
  }, [draftRestored, refetchUiState, roundDraftRevision, scope, ticket.id])

  useEffect(() => {
    if (uiState.data?.updatedAt) setLastSavedAt(new Date(uiState.data.updatedAt))
  }, [uiState.data?.updatedAt, version])

  const persistDraft = useCallback((keepalive = false, snapshot = draftRef.current) => {
    if (!editable || version === null || !dirty || saveState === 'conflict') {
      return saveState === 'conflict'
        ? Promise.reject(new Error('Manual QA draft conflict; reload the latest draft before continuing.'))
        : Promise.resolve({ draft: snapshot, revision: latestDraftRevisionRef.current })
    }
    if (!keepalive) setSaveState('saving')
    const current = snapshot
    const run = async () => {
      // Checked again here because the save this one waited for may have hit the conflict.
      if (conflictRef.current) throw new Error('Manual QA draft conflict')
      if (keepalive) {
        // The save this waited for may already hold the draft. Writing it again would move the
        // revision a submission started by that save is about to send.
        if (savedDraftRef.current !== current) flushTicketUiStateSnapshot(ticket.id, scope, current, { queryClient })
        return { draft: current, revision: latestDraftRevisionRef.current, confirmed: false }
      }
      const saved = await saveUiState({ ticketId: ticket.id, scope, data: current })
      if (saved.conflict) throw new Error('Manual QA draft conflict')
      savedDraftRef.current = current
      latestDraftRevisionRef.current = saved.revision
      if (saved.updatedAt) setLastSavedAt(new Date(saved.updatedAt))
      return { draft: current, revision: saved.revision, confirmed: true }
    }
    const pending = saveQueueRef.current.then(run, run).then((result) => {
      if (result.confirmed) {
        if (draftRef.current === current) setDirty(false)
        setSaveState('saved')
      }
      return result
    }).catch((error) => {
      const message = error instanceof Error ? error.message.toLowerCase() : ''
      if (message.includes('conflict') || message.includes('stale')) conflictRef.current = true
      setSaveState(conflictRef.current ? 'conflict' : 'error')
      throw error
    })
    saveQueueRef.current = pending.catch(() => ({
      draft: draftRef.current,
      revision: latestDraftRevisionRef.current,
      confirmed: false,
    }))
    return pending
  }, [dirty, editable, queryClient, saveState, saveUiState, scope, ticket.id, version])

  useEffect(() => {
    // After a conflict the retry would carry the newer revision and overwrite the other draft.
    if (!dirty || !editable || saveState === 'conflict') return
    const timer = window.setTimeout(() => { void persistDraft().catch(() => undefined) }, DRAFT_AUTOSAVE_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [dirty, draft, editable, persistDraft, saveState])

  useEffect(() => {
    const flush = () => { void persistDraft(true).catch(() => undefined) }
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
    }
  }, [persistDraft])

  useEffect(() => {
    const reportFlushConflict = (event: Event) => {
      const detail = (event as CustomEvent<{ ticketId?: string; scope?: string; conflict?: boolean }>).detail
      if (detail?.ticketId !== ticket.id || detail.scope !== scope || !detail.conflict) return
      conflictRef.current = true
      setSaveState('conflict')
    }
    window.addEventListener(UI_STATE_FLUSH_ERROR_EVENT, reportFlushConflict)
    return () => window.removeEventListener(UI_STATE_FLUSH_ERROR_EVENT, reportFlushConflict)
  }, [scope, ticket.id])

  const flushOnLeaveRef = useRef(() => {})
  useEffect(() => {
    flushOnLeaveRef.current = () => {
      // A draft write now would move the revision the pending request was sent with.
      const leftDraft = draftRef.current
      const save = () => { void persistDraft(true, leftDraft).catch(() => undefined) }
      if (decisionInFlightRef.current) {
        saveAfterFailedDecisionRef.current = () => {
          // A view opened since may have saved newer results.
          if (getTicketUiStateRevision(ticket.id, scope) === decisionRevisionRef.current) save()
        }
      }
      else if (!submit.isPending && !skip.isPending) save()
    }
  })
  // Leaving the view or the round cancels the autosave timer above. Cleanups run before the
  // effect that updates the ref, so this still saves under the scope being left.
  useEffect(() => () => flushOnLeaveRef.current(), [scope])

  const updateResult = useCallback((itemId: string, patch: Partial<ManualQaItemResult>) => {
    setDraft((current) => {
      const existing = resultFor(current, itemId)
      return {
        ...current,
        results: { ...current.results, [itemId]: { ...existing, ...patch, itemId } },
      }
    })
    setDirty(true)
    setSaveState(conflictRef.current ? 'conflict' : 'idle')
  }, [])

  const toggleMergeItem = useCallback((sourceItemId: string, targetItemId: string) => {
    setDraft((current) => {
      const source = resultFor(current, sourceItemId)
      const target = resultFor(current, targetItemId)
      const selected = (source.mergeWithItemIds ?? []).includes(targetItemId)
      const toggle = (values: string[] | undefined, itemId: string) => selected
        ? (values ?? []).filter((value) => value !== itemId)
        : [...new Set([...(values ?? []), itemId])]
      return {
        ...current,
        results: {
          ...current.results,
          [sourceItemId]: { ...source, mergeWithItemIds: toggle(source.mergeWithItemIds, targetItemId) },
          [targetItemId]: { ...target, mergeWithItemIds: toggle(target.mergeWithItemIds, sourceItemId) },
        },
      }
    })
    setDirty(true)
    setSaveState(conflictRef.current ? 'conflict' : 'idle')
  }, [])

  const appendEvidenceId = useCallback((itemId: string, evidenceId: string) => {
    setDraft((current) => {
      const existing = resultFor(current, itemId)
      return {
        ...current,
        results: {
          ...current.results,
          [itemId]: { ...existing, evidenceIds: [...new Set([...(existing.evidenceIds ?? []), evidenceId])] },
        },
      }
    })
    setDirty(true)
    setSaveState(conflictRef.current ? 'conflict' : 'idle')
  }, [])

  const validation = useMemo(() => Object.fromEntries(
    items.map((item) => [item.id, validateManualQaItem(item, resultFor(draft, item.id))]),
  ), [draft, items])
  const allErrors = items.flatMap((item, index) => (validation[item.id] ?? []).map((message) =>
    `Item ${index + 1} ${item.title?.trim() || item.behavior}: ${message}`))
  const mergeGroupErrors = useMemo(() => validateManualQaMergeGroups(items, draft), [draft, items])
  const hasFailures = items.some((item) => resultFor(draft, item.id).status === 'fail')
  const isSubmitting = submit.isPending || (submissionInProgress && resumableOperationType === 'submit')
  const shouldExpandLog = isSubmitting && hasFailures
  const incompleteRequired = items.filter((item) => item.severity === 'required' && resultFor(draft, item.id).status === 'pending').length
  const coverageSourceItemTotal = round ? Object.values(round.coverageSummary.sourceItemCounts).reduce((sum, count) => sum + count, 0) : 0
  const evidenceMutationInProgress = uploadingEvidenceKeys.size > 0 || removingEvidenceIds.size > 0

  const mutationBase = useCallback((actionId = newManualQaActionId('manual-qa'), revision = Math.max(getTicketUiStateRevision(ticket.id, scope), reportedRoundRevisionRef.current)) => ({
    ticketId: ticket.id,
    version: version!,
    actionId,
    expectedChecklistHash: checklistHash,
    expectedDraftRevision: revision,
  }), [checklistHash, scope, ticket.id, version])

  const stableMutationBase = useCallback((key: string, prefix: string) => {
    const actionId = mutationIdentitiesRef.current.get(key) ?? newManualQaActionId(prefix)
    mutationIdentitiesRef.current.set(key, actionId)
    // Action identity is stable, but CAS guards are intentionally read fresh on
    // every retry so a newer autosave revision cannot strand a pending action.
    return mutationBase(actionId)
  }, [mutationBase])

  const clearPendingEvidenceUpload = useCallback((itemId: string, key: string) => {
    setPendingEvidenceUploads((current) => ({
      ...current,
      [itemId]: (current[itemId] ?? []).filter((entry) => entry.key !== key),
    }))
  }, [])

  const retainPendingEvidenceUpload = useCallback((itemId: string, pending: PendingEvidenceUpload) => {
    setPendingEvidenceUploads((current) => {
      const entries = current[itemId] ?? []
      const index = entries.findIndex((entry) => entry.key === pending.key)
      const next = [...entries]
      if (index >= 0) next[index] = pending
      else next.push(pending)
      return { ...current, [itemId]: next }
    })
  }, [])

  const dismissPendingEvidenceUpload = useCallback((itemId: string, key: string) => {
    clearPendingEvidenceUpload(itemId, key)
    mutationIdentitiesRef.current.delete(key)
    evidenceIdsRef.current.delete(key)
  }, [clearPendingEvidenceUpload])

  const resolveDrift = async (decision: 'include' | 'discard') => {
    if (version === null) return
    const key = `drift:${version}:${decision}`
    setDriftError(null)
    try {
      const mutation = decision === 'include' ? includeDrift : discardDrift
      await mutation.mutateAsync(stableMutationBase(key, `manual-qa-drift-${decision}`))
      mutationIdentitiesRef.current.delete(key)
    } catch (error) {
      const refreshed = await roundQuery.refetch()
      reportedRoundRevisionRef.current = refreshed.data?.draftRevision ?? 0
      if (refreshed.data?.workspaceDrift?.detected !== true) {
        mutationIdentitiesRef.current.delete(key)
        return
      }
      setDriftError(error instanceof Error ? error.message : `Failed to ${decision} workspace drift.`)
    }
  }

  const uploadEvidenceFile = async (itemId: string, file: File, key: string) => {
    if (version === null) return
    const base = stableMutationBase(key, 'manual-qa-evidence-upload')
    const evidenceId = evidenceIdsRef.current.get(key) ?? newManualQaActionId('evidence')
    evidenceIdsRef.current.set(key, evidenceId)
    setUploadingEvidenceKeys((current) => new Set(current).add(key))
    try {
      const saved = await uploadEvidence.mutateAsync({ ...base, itemId, file, evidenceId })
      setUploadedEvidence((current) => [...current.filter((entry) => entry.id !== saved.id), saved])
      appendEvidenceId(itemId, saved.id)
      clearPendingEvidenceUpload(itemId, key)
      mutationIdentitiesRef.current.delete(key)
      evidenceIdsRef.current.delete(key)
      return null
    } catch (error) {
      const refreshed = await roundQuery.refetch()
      reportedRoundRevisionRef.current = refreshed.data?.draftRevision ?? 0
      const reconciled = refreshed.data?.evidence.find((entry) => entry.id === evidenceId && entry.itemId === itemId)
      if (reconciled) {
        setUploadedEvidence((current) => [...current.filter((entry) => entry.id !== reconciled.id), reconciled])
        appendEvidenceId(itemId, reconciled.id)
        clearPendingEvidenceUpload(itemId, key)
        mutationIdentitiesRef.current.delete(key)
        evidenceIdsRef.current.delete(key)
        return null
      }
      retainPendingEvidenceUpload(itemId, {
        key,
        version,
        file,
        message: error instanceof Error ? error.message : 'Upload failed',
      })
    } finally {
      setUploadingEvidenceKeys((current) => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }

  const removeEvidenceFile = async (itemId: string, evidenceId: string) => {
    if (version === null) return
    const key = `remove:${version}:${itemId}:${evidenceId}`
    setEvidenceErrors((current) => ({ ...current, [itemId]: undefined }))
    setRemovingEvidenceIds((current) => new Set(current).add(evidenceId))
    try {
      await removeEvidence.mutateAsync({ ...stableMutationBase(key, 'manual-qa-evidence-remove'), itemId, evidenceId })
      mutationIdentitiesRef.current.delete(key)
      setRemovedEvidenceIds((current) => new Set(current).add(evidenceId))
      updateResult(itemId, { evidenceIds: (resultFor(draftRef.current, itemId).evidenceIds ?? []).filter((id) => id !== evidenceId) })
    } catch (error) {
      const refreshed = await roundQuery.refetch()
      reportedRoundRevisionRef.current = refreshed.data?.draftRevision ?? 0
      const stillExists = refreshed.data?.evidence.some((entry) => entry.id === evidenceId && entry.itemId === itemId)
      if (!stillExists) {
        mutationIdentitiesRef.current.delete(key)
        setRemovedEvidenceIds((current) => new Set(current).add(evidenceId))
        updateResult(itemId, { evidenceIds: (resultFor(draftRef.current, itemId).evidenceIds ?? []).filter((id) => id !== evidenceId) })
      } else {
        setEvidenceErrors((current) => ({ ...current, [itemId]: `${error instanceof Error ? error.message : 'Removal failed'}. Retry keeps the same action identity with the latest draft revision.` }))
      }
    } finally {
      setRemovingEvidenceIds((current) => {
        const next = new Set(current)
        next.delete(evidenceId)
        return next
      })
    }
  }

  const resumableActionId = useCallback((kind: 'submit' | 'skip') => {
    const key = `${version}:${kind}`
    const journalActionId = round?.operation?.status !== 'complete'
      && (round?.operation?.operationType ?? 'submit') === kind
      ? round?.operation?.actionId
      : undefined
    if (journalActionId) operationActionIdsRef.current.set(key, journalActionId)
    const existing = operationActionIdsRef.current.get(key)
    if (existing) return existing
    const created = newManualQaActionId(`manual-qa-${kind}`)
    operationActionIdsRef.current.set(key, created)
    return created
  }, [round?.operation?.actionId, round?.operation?.operationType, round?.operation?.status, version])

  /**
   * Typing a skip reason edits the draft, so the autosave carries it.
   *
   * It used to live only in component state and reach the draft at the moment
   * Skip was confirmed. Anyone who typed a reason and then reloaded, or whose
   * tab was closed by the keepalive path, lost it — while the restore already
   * read `restored.skipReason`, expecting it to have been saved.
   */
  const handleSkipReasonChange = (value: string) => {
    setSkipReason(value)
    setDraft((current) => ({
      ...current,
      ...(value.trim() ? { skipReason: value } : { skipReason: undefined }),
    }))
    setDirty(true)
    setSaveState(conflictRef.current ? 'conflict' : 'idle')
  }

  const reloadConflictingDraft = async () => {
    const refreshed = await uiState.refetch()
    applyStoredDraft(refreshed.data)
    setSubmitError(null)
  }

  const handleSubmit = async () => {
    if (version === null || !round || !draftRestored) return
    setSubmitError(null)
    if (evidenceMutationInProgress) {
      setSubmitError('Wait for evidence files to finish uploading or being removed before submitting.')
      return
    }
    if (mergeGroupErrors.length > 0) {
      setSubmitError(mergeGroupErrors.join(' '))
      return
    }
    if (allErrors.length > 0) {
      setSubmitError(allErrors.join(' '))
      return
    }
    // Capture the operator's click before any save/flush await. A later edit
    // belongs to the next autosave revision and must not rewrite this submit.
    const clickedDraft = draftRef.current
    const clickedEvidence = evidence
    const clickedRound = round
    decisionInFlightRef.current = true
    decisionRevisionRef.current = latestDraftRevisionRef.current
    try {
      const saved = await persistDraft(false, clickedDraft)
      decisionRevisionRef.current = saved.revision
      const canonicalDraft = buildCanonicalManualQaDraft(ticket.externalId, { ...clickedRound, evidence: clickedEvidence }, withStoredEvidence(clickedDraft, clickedEvidence), saved.revision)
      await submit.mutateAsync({ ...mutationBase(resumableActionId('submit'), saved.revision), draft: canonicalDraft })
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : 'Manual QA submission failed.')
      if (saveAfterFailedDecisionRef.current) saveAfterFailedDecisionRef.current()
      else if (!conflictRef.current) void refetchUiState()
    } finally {
      decisionInFlightRef.current = false
      saveAfterFailedDecisionRef.current = null
    }
  }

  const handleSkip = async () => {
    if (version === null || !round || !draftRestored || (submissionInProgress && resumableOperationType !== 'skip')) return
    setSubmitError(null)
    if (evidenceMutationInProgress) {
      setSubmitError('Wait for evidence files to finish uploading or being removed before skipping Manual QA.')
      return
    }
    if (submissionInProgress) {
      try {
        const canonicalDraft = buildCanonicalManualQaDraft(ticket.externalId, { ...round, evidence }, withStoredEvidence(draftRef.current, evidence), latestDraftRevisionRef.current)
        await skip.mutateAsync({ ...mutationBase(resumableActionId('skip'), latestDraftRevisionRef.current), reason: skipReason.trim() || undefined, draft: canonicalDraft })
      } catch (error) {
        setSubmitError(error instanceof Error ? error.message : 'Manual QA skip recovery failed.')
      }
      return
    }
    // The skip decision uses the same click snapshot rule as submit. Saving a
    // newer draft while this request is in flight must not change the record.
    const skippedDraft = { ...draftRef.current, skipReason: skipReason.trim() || undefined }
    const clickedEvidence = evidence
    const clickedRound = round
    setDraft(skippedDraft)
    decisionInFlightRef.current = true
    decisionRevisionRef.current = latestDraftRevisionRef.current
    try {
      const saved = await persistDraft(false, skippedDraft)
      decisionRevisionRef.current = saved.revision
      const canonicalDraft = buildCanonicalManualQaDraft(ticket.externalId, { ...clickedRound, evidence: clickedEvidence }, withStoredEvidence(skippedDraft, clickedEvidence), saved.revision)
      await skip.mutateAsync({ ...mutationBase(resumableActionId('skip'), saved.revision), reason: skipReason.trim() || undefined, draft: canonicalDraft })
      setSkipOpen(false)
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : 'Manual QA skip failed.')
      if (saveAfterFailedDecisionRef.current) saveAfterFailedDecisionRef.current()
      else if (!conflictRef.current) void refetchUiState()
    } finally {
      decisionInFlightRef.current = false
      saveAfterFailedDecisionRef.current = null
    }
  }

  const error = indexError ?? roundError
  const retryFailedQueries = () => {
    if (indexError) void indexQuery.refetch()
    if (roundError) void roundQuery.refetch()
  }
  if (indexLoading || (isGenerating && !indexError && artifactVersions.length === 0 && selectedVersion === null) || (version !== null && roundLoading && !round)) {
    return <ManualQaGeneration isGenerating={isGenerating && !indexQuery.isPaused && !roundQuery.isPaused} />
  }

  if (!round || !checklist || version === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center">
        <div className="max-w-2xl space-y-4">
          {/* A generation that used up its retries writes the repair trail and
              no checklist, so this is the one screen it can appear on — and the
              run whose failed attempts the operator's next move depends on. */}
          <ArtifactProcessingNotice structuredOutput={generation.structuredOutput} status={generation.status} />
          {error ? <QueryErrorNotice title="Manual QA artifacts could not be loaded." error={error} onRetry={retryFailedQueries} /> : (
            <div>
              <AlertTriangle className="mx-auto h-8 w-8 text-amber-500" />
              <p className="mt-3 font-medium">Manual QA artifacts are not available yet.</p>
              <p className="mt-1 text-sm text-muted-foreground">The checklist may still be restoring.</p>
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div ref={containerRef} className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border bg-background px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-primary" />
              <h3 className="font-semibold">Manual QA</h3>
              {historical && <Badge variant="secondary">Read only</Badge>}
              {round.outcome && <Badge variant="outline">{round.outcome.replace(/_/g, ' ')}</Badge>}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Run these checks in your application and record what you observe. LoopTroop does not start, stop, preview, or control the application.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {artifactVersions.length > 1 && (
              <select
                aria-label="Manual QA version"
                value={version}
                onChange={(event) => {
                  const selected = Number(event.target.value)
                  setSelectedVersion(selected)
                }}
                className="rounded-md border border-input bg-background px-2 py-1.5 text-xs"
              >
                {artifactVersions.map((entry) => <option key={entry.version} value={entry.version}>Round v{entry.version} · {entry.outcome ?? entry.status}</option>)}
              </select>
            )}
            {editable && saveState === 'conflict' && (
              <Button type="button" size="sm" variant="outline" onClick={() => void reloadConflictingDraft()}>
                <RefreshCw className="mr-1 h-3.5 w-3.5" />Reload latest draft
              </Button>
            )}
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-4xl space-y-4">
          {error ? <QueryErrorNotice title="The checklist could not be refreshed. Showing the last available data." error={error} onRetry={retryFailedQueries} /> : null}
          {/* Only against the round the latest generation produced: the
              companion belongs to that generation, and pinning it to an older
              round would describe a repair that round never had. */}
          {!historical && version === activeVersion && (
            <ArtifactProcessingNotice structuredOutput={generation.structuredOutput} status={generation.status} />
          )}
          {round.workspaceDrift?.detected && (
            <Card className="border-amber-500/60 bg-amber-500/5">
              <CardHeader><CardTitle className="flex items-center gap-2 text-sm"><AlertTriangle className="h-4 w-4 text-amber-500" />Application use changed project files</CardTitle></CardHeader>
              <CardContent>
                <p className="text-xs text-muted-foreground">Choose whether the audited changes belong in the candidate checkpoint or should be discarded. Only the listed audited files are affected.</p>
                <ul className="mt-2 max-h-28 overflow-y-auto rounded border border-border bg-background p-2 font-mono text-xs">
                  {round.workspaceDrift.files.map((file) => <li key={file.path}>{file.path}</li>)}
                </ul>
                {editable && <div className="mt-3 flex gap-2"><Button size="sm" onClick={() => void resolveDrift('include')} disabled={includeDrift.isPending || discardDrift.isPending}>{includeDrift.isPending ? <LoadingText text="Including" /> : 'Include in checkpoint'}</Button><Button size="sm" variant="outline" onClick={() => void resolveDrift('discard')} disabled={includeDrift.isPending || discardDrift.isPending}>{discardDrift.isPending ? <LoadingText text="Discarding" /> : 'Discard audited changes'}</Button></div>}
                {driftError && <p role="alert" className="mt-2 text-xs text-destructive">{driftError} Choose the same action to retry safely.</p>}
              </CardContent>
            </Card>
          )}

          {round.summary && <ManualQaRoundSummary summary={round.summary} />}

          {(round.coverage.length > 0 || coverageSourceItemTotal > 0) && (
            <CollapsibleSection title={<span>PRD coverage <Badge variant="outline" className="ml-2">Advisory</Badge></span>} scrollOnOpen={false}>
              <div className="space-y-3 pt-1">
                <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                  <span>{round.coverageSummary.coveredCount} covered</span><span>·</span><span>{round.coverageSummary.partiallyCoveredCount} partial</span><span>·</span><span>{round.coverageSummary.uncoveredCount} uncovered</span><span>·</span><span>{round.coverageSummary.notApplicableCount} not applicable</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {Object.entries(round.coverageSummary.sourceItemCounts).map(([source, count]) => <Badge key={source} variant="secondary" className="text-[10px]">{source.replace(/([A-Z])/g, ' $1').toLowerCase()}: {count}</Badge>)}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {round.coverage.map((entry) => (
                    <div key={entry.criterionRef} className="rounded border border-border px-2 py-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2"><code>{entry.criterionRef}</code><Badge variant={entry.status === 'covered' ? 'default' : entry.status === 'partially_covered' ? 'secondary' : 'outline'}>{entry.status === 'not_applicable' ? 'Not applicable to Manual QA' : entry.status.replace('_', ' ')}</Badge></div>
                      {entry.criterion && <p className="mt-1 text-muted-foreground">{entry.criterion}</p>}
                      {entry.status === 'not_applicable' && entry.reason && <p className="mt-1 text-muted-foreground"><span className="font-medium text-foreground">Reason:</span> {entry.reason}</p>}
                    </div>
                  ))}
                </div>
              </div>
            </CollapsibleSection>
          )}

          {items.map((item, indexNumber) => {
            const result = resultFor(draft, item.id)
            const errors = validation[item.id] ?? []
            const itemEvidence = evidence.filter((file) => file.itemId === item.id)
            const visibleEvidence = expandedEvidenceItems.has(item.id) ? itemEvidence : itemEvidence.slice(0, 5)
            const pendingUploads = (pendingEvidenceUploads[item.id] ?? []).filter((entry) => entry.version === version)
            const improvement = result.improvement ?? {
              title: '',
              description: '',
              priority: 3,
              manualQaEnabled: defaultImprovementManualQaEnabled,
            }
            const preview = result.status === 'improvement'
              ? composeManualQaImprovementPreview(item, { ...result, improvement })
              : null
            const editableContext = result.status === 'improvement'
              ? improvement.contextOverride ?? buildDefaultManualQaImprovementContext(item, { ...result, improvement })
              : ''
            const evidenceFiles = itemEvidence.filter((file) => (result.evidenceIds ?? []).includes(file.id))
            return (
              <Card key={item.id} className={cn(errors.length > 0 && result.status !== 'pending' && editable && 'border-destructive/50')}>
                <CardHeader className="space-y-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <CardTitle className="text-sm">{indexNumber + 1}. {item.title || item.behavior}</CardTitle>
                      <div className="mt-1 flex flex-wrap gap-1">
                        <Badge variant={item.severity === 'required' ? 'default' : 'outline'}>{item.severity === 'required' ? 'Required' : 'Optional'}</Badge>
                        {item.recheckState && item.recheckState !== 'new' && <Badge variant="outline">{item.recheckState.replace(/_/g, ' ')}</Badge>}
                        {item.prdRefs.map((reference) => <Badge key={`${reference.ref}:${reference.coverage}`} variant="outline">{reference.ref} · {reference.coverage}</Badge>)}
                      </div>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">{item.behavior}</p>
                </CardHeader>
                <CardContent className="space-y-4">
                  {item.prerequisites.length > 0 && <section><h5 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Prerequisites</h5><ul className="mt-1 list-disc space-y-1 pl-5 text-sm">{item.prerequisites.map((step) => <li key={step}>{step}</li>)}</ul></section>}
                  <section><h5 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Actions</h5><ol className="mt-1 list-decimal space-y-1 pl-5 text-sm">{item.actions.map((step) => <li key={step}>{step}</li>)}</ol></section>
                  <section className="rounded-md border border-green-500/30 bg-green-500/5 p-3"><h5 className="text-xs font-semibold uppercase tracking-wide text-green-700 dark:text-green-300">Expected result</h5><p className="mt-1 text-sm">{item.expectedResult}</p></section>
                  {(item.watchNotes?.length ?? 0) > 0 && <section><h5 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Watch for</h5><ul className="mt-1 list-disc space-y-1 pl-5 text-sm">{item.watchNotes?.map((note) => <li key={note}>{note}</li>)}</ul></section>}

                  <div>
                    <h5 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Result</h5>
                    <div className="flex flex-wrap gap-2">
                      {RESULT_OPTIONS.map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          data-selected={result.status === option.value}
                          disabled={!editable}
                          onClick={() => updateResult(item.id, {
                            status: option.value,
                            ...(option.value === 'improvement' && !result.improvement ? { improvement } : {}),
                          })}
                          className={cn('rounded-md border border-input px-3 py-1.5 text-xs text-muted-foreground transition-colors disabled:cursor-not-allowed disabled:opacity-70', option.className)}
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {result.status === 'pending' && <p className="text-xs text-muted-foreground">Not reviewed yet. Select Pass if it works, Fail if it does not, Waive to skip this check, or Improvement to create follow-up work.</p>}
                  {result.status === 'fail' && <div><label className="text-xs font-medium">Observed behavior <span className="text-destructive">*</span></label><textarea disabled={!editable} value={result.observation ?? ''} onChange={(event) => updateResult(item.id, { observation: event.target.value })} className="mt-1 min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" placeholder="What happened, and how did it differ from the expected result?" /><div className="mt-3"><p className="text-xs font-medium">Merge with other QA items <span className="font-normal text-muted-foreground">(optional)</span></p><p className="mt-1 text-xs text-muted-foreground">Select related items that should create one fix bead. Every selected item must be marked Fail before Submit.</p><div className="mt-2 flex flex-wrap gap-2">{items.filter((candidate) => candidate.id !== item.id).map((candidate) => { const candidateIndex = items.findIndex((entry) => entry.id === candidate.id); const selected = (result.mergeWithItemIds ?? []).includes(candidate.id); return <button key={candidate.id} type="button" data-selected={selected} disabled={!editable} onClick={() => toggleMergeItem(item.id, candidate.id)} className="rounded-md border border-input px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors data-[selected=true]:border-red-500 data-[selected=true]:bg-red-500/10 data-[selected=true]:text-foreground disabled:opacity-70">{candidateIndex + 1}. {candidate.title || candidate.behavior}</button> })}</div></div></div>}
                  {result.status === 'waive' && (
                    <SkipReasonField
                      label="Waiver reason"
                      value={result.waiverReason ?? ''}
                      onChange={(value) => { updateResult(item.id, { waiverReason: value }) }}
                      disabled={!editable}
                    />
                  )}
                  {result.status === 'pass' && <div><label className="text-xs font-medium">Notes <span className="font-normal text-muted-foreground">(optional)</span></label><textarea disabled={!editable} value={result.note ?? ''} onChange={(event) => updateResult(item.id, { note: event.target.value })} className="mt-1 min-h-14 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" /></div>}
                  {result.status === 'improvement' && preview && (
                    <div className="space-y-3 rounded-md border border-blue-500/30 bg-blue-500/5 p-3">
                      <p className="text-xs text-muted-foreground">Submitting creates one Draft ticket in this project with the selected priority and Manual QA setting.</p>
                      <div><label className="text-xs font-medium">Title <span className="text-destructive">*</span></label><input value={improvement.title} disabled={!editable} onChange={(event) => updateResult(item.id, { improvement: { ...improvement, title: event.target.value } })} className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" /></div>
                      <div><label className="text-xs font-medium">Description <span className="text-destructive">*</span></label><textarea value={improvement.description} disabled={!editable} onChange={(event) => updateResult(item.id, { improvement: { ...improvement, description: event.target.value } })} className="mt-1 min-h-32 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" /></div>
                      <div>
                        <label htmlFor={`manual-qa-improvement-priority-${item.id}`} className="text-xs font-medium">Priority</label>
                        <select id={`manual-qa-improvement-priority-${item.id}`} value={improvement.priority} disabled={!editable} onChange={(event) => updateResult(item.id, { improvement: { ...improvement, priority: Number(event.target.value) } })} className="mt-1 w-48 rounded-md border border-input bg-background px-3 py-2 text-sm">
                          <option value={1}>1: Very High</option><option value={2}>2: High</option><option value={3}>3: Normal</option><option value={4}>4: Low</option><option value={5}>5: Very Low</option>
                        </select>
                      </div>
                      <CollapsibleSection title="Advanced" scrollOnOpen={false} className="bg-background">
                        <div className="flex items-center justify-between gap-3">
                          <div><p className="text-xs font-medium">Manual QA checkpoint</p><p className="mt-1 text-xs text-muted-foreground">Choose whether this follow-up ticket pauses for user verification.</p></div>
                          <ManualQaSetting idPrefix={`manual-qa-improvement-${item.id}`} value={improvement.manualQaEnabled} onChange={(manualQaEnabled) => updateResult(item.id, { improvement: { ...improvement, manualQaEnabled: manualQaEnabled ?? false } })} inheritedEnabled={defaultImprovementManualQaEnabled} disabled={!editable} compact />
                        </div>
                      </CollapsibleSection>
                      <CollapsibleSection title="Manual QA context" scrollOnOpen={false} className="bg-background"><p className="mb-2 text-muted-foreground">This context is appended to the ticket description. Edit it only when the generated details need correction.</p><textarea value={editableContext} disabled={!editable} onChange={(event) => updateResult(item.id, { improvement: { ...improvement, contextOverride: event.target.value } })} className="min-h-48 w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs" /></CollapsibleSection>
                      <div><label className="text-xs font-medium">Improvement note <span className="font-normal text-muted-foreground">(optional)</span></label><textarea value={result.note ?? ''} disabled={!editable} onChange={(event) => updateResult(item.id, { note: event.target.value })} className="mt-1 min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" /></div>
                      <CollapsibleSection title="Final description preview" scrollOnOpen={false} className="bg-background"><pre className="max-h-64 overflow-auto whitespace-pre-wrap font-sans text-muted-foreground">{preview.description}</pre><p className={cn('mt-2', preview.omittedCharacters > 0 ? 'text-amber-600' : 'text-muted-foreground')}>{preview.requestedLength.toLocaleString()} / 10,000 projected characters{preview.omittedCharacters > 0 ? `: ${preview.omittedCharacters.toLocaleString()} lower-priority characters will be omitted and reported.` : ''}</p></CollapsibleSection>
                      <CollapsibleSection title="Evidence and provenance preview" scrollOnOpen={false} className="bg-background"><p className="text-muted-foreground">This structured audit metadata is stored outside future implementation prompt context.</p><dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1"><dt className="text-muted-foreground">Source ticket</dt><dd className="font-mono">{ticket.externalId}</dd><dt className="text-muted-foreground">Project</dt><dd>{ticket.projectId}</dd><dt className="text-muted-foreground">Round</dt><dd>v{version}</dd><dt className="text-muted-foreground">Checklist item</dt><dd>{item.title || item.behavior} <code className="text-[10px]">{item.id}</code></dd><dt className="text-muted-foreground">Lineage</dt><dd className="font-mono">{item.lineageId}</dd><dt className="text-muted-foreground">Result type</dt><dd>improvement</dd><dt className="text-muted-foreground">PRD refs</dt><dd>{item.prdRefs.map((reference) => reference.ref).join(', ') || 'None'}</dd><dt className="text-muted-foreground">Bead refs</dt><dd>{item.beadRefs?.join(', ') || 'None'}</dd><dt className="text-muted-foreground">Evidence plan</dt><dd>{evidenceFiles.length} uploaded file{evidenceFiles.length === 1 ? '' : 's'} and {result.links?.length ?? 0} HTTP link{(result.links?.length ?? 0) === 1 ? '' : 's'}</dd></dl></CollapsibleSection>
                    </div>
                  )}

                  {result.status !== 'pending' && <section>
                    <div className="flex flex-wrap items-center justify-between gap-2"><h5 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Evidence</h5>{editable && <div className="flex gap-2"><Button type="button" size="sm" variant="outline" onClick={() => setOpenLinkEditors((current) => { const next = new Set(current); next.add(item.id); return next })}><Link2 className="mr-1 h-3 w-3" />Add link</Button><EvidenceFilePicker itemId={item.id} onFiles={async (files) => {
                      setEvidenceErrors((current) => ({ ...current, [item.id]: undefined }))
                      for (const file of files) {
                        await uploadEvidenceFile(item.id, file, newManualQaActionId('pending-evidence-upload'))
                      }
                    }} /></div>}</div>
                    {itemEvidence.length === 0 ? <p className="mt-1 text-xs text-muted-foreground">No evidence attached. Any file type is accepted up to 250 MiB per file.</p> : <><div className="mt-2 grid gap-2 sm:grid-cols-2">{visibleEvidence.map((file) => { const downloadUrl = file.downloadUrl ?? manualQaEvidenceUrl(ticket.id, version, item.id, file.id); const previewUrl = manualQaEvidenceUrl(ticket.id, version, item.id, file.id, true); const canPreview = file.previewable && SAFE_RASTER_MEDIA_TYPES.has(file.mediaType); const removing = removingEvidenceIds.has(file.id); return <div key={file.id} className="overflow-hidden rounded-md border border-border bg-muted/20">{canPreview && <a href={downloadUrl} target="_blank" rel="noreferrer"><img src={previewUrl} alt={file.name} className="max-h-40 w-full object-contain bg-black/5" /></a>}<div className="flex items-center gap-2 p-2"><div className="min-w-0 flex-1"><p className="truncate text-xs font-medium">{file.name}</p><p className="text-[10px] text-muted-foreground">{evidenceSize(file.size)} · {file.mediaType || 'unknown type'}</p></div><a href={downloadUrl} download={file.name} className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground" aria-label={`Download ${file.name}`}><Download className="h-3.5 w-3.5" /></a>{editable && <button type="button" disabled={removing} className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50" aria-label={`Remove ${file.name}`} onClick={() => void removeEvidenceFile(item.id, file.id)}>{removing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}</button>}</div></div> })}</div>{itemEvidence.length > 5 && <Button type="button" size="sm" variant="ghost" className="mt-2" onClick={() => setExpandedEvidenceItems((current) => { const next = new Set(current); if (next.has(item.id)) next.delete(item.id); else next.add(item.id); return next })}>{expandedEvidenceItems.has(item.id) ? 'Show less' : `Show ${itemEvidence.length - 5} more`}</Button>}</>}
                    {(result.links?.length ?? 0) > 0 && <div className="mt-2 space-y-1">{result.links?.map((link) => <div key={link.id} className="flex items-center gap-2 rounded-md border border-border px-2 py-1.5 text-xs"><a href={link.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-primary hover:underline">{link.label || link.url}</a>{editable && <button type="button" aria-label={`Remove link ${link.label || link.url}`} onClick={() => updateResult(item.id, { links: result.links?.filter((entry) => entry.id !== link.id) })} className="rounded p-1 text-muted-foreground hover:text-destructive"><Trash2 className="h-3.5 w-3.5" /></button>}</div>)}</div>}
                    {editable && openLinkEditors.has(item.id) && <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto]"><input aria-label={`Evidence link for ${item.id}`} value={linkDrafts[item.id]?.url ?? ''} onChange={(event) => setLinkDrafts((current) => ({ ...current, [item.id]: { ...(current[item.id] ?? { label: '' }), url: event.target.value, error: undefined } }))} className="rounded-md border border-input bg-background px-2 py-1.5 text-xs" placeholder="https://…" /><input aria-label={`Evidence link details for ${item.id}`} value={linkDrafts[item.id]?.label ?? ''} onChange={(event) => setLinkDrafts((current) => ({ ...current, [item.id]: { ...(current[item.id] ?? { url: '' }), label: event.target.value, error: undefined } }))} className="rounded-md border border-input bg-background px-2 py-1.5 text-xs" placeholder="Details (optional)" /><Button type="button" size="sm" variant="outline" onClick={() => { const pending = linkDrafts[item.id] ?? { url: '', label: '' }; try { const parsed = new URL(pending.url); if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(); const link = { id: newManualQaActionId('link'), url: parsed.toString(), label: pending.label.trim() || undefined }; updateResult(item.id, { links: [...(result.links ?? []), link] }); setLinkDrafts((current) => ({ ...current, [item.id]: { url: '', label: '' } })); setOpenLinkEditors((current) => { const next = new Set(current); next.delete(item.id); return next }) } catch { setLinkDrafts((current) => ({ ...current, [item.id]: { ...pending, error: 'Use an HTTP or HTTPS link.' } })) } }}>Save link</Button>{linkDrafts[item.id]?.error && <p role="alert" className="text-xs text-destructive sm:col-span-3">{linkDrafts[item.id]?.error}</p>}</div>}
                    {pendingUploads.length > 0 && <div role="alert" className="mt-2 space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-2"><p className="text-xs text-destructive">Some uploads need attention. Confirmed uploads remain linked; Retry keeps each file&apos;s action and evidence identity while refreshing CAS guards.</p>{pendingUploads.map((pending) => <div key={pending.key} className="flex flex-wrap items-center gap-2 rounded border border-destructive/20 bg-background px-2 py-1.5 text-xs"><div className="min-w-0 flex-1"><p className="truncate font-medium">{pending.file.name}</p><p className="text-destructive">{pending.message}</p></div><Button type="button" size="sm" variant="outline" disabled={uploadEvidence.isPending} onClick={() => void uploadEvidenceFile(item.id, pending.file, pending.key)}>{uploadEvidence.isPending ? <LoadingText text="Retrying" /> : 'Retry upload'}</Button><Button type="button" size="sm" variant="ghost" disabled={uploadEvidence.isPending} onClick={() => dismissPendingEvidenceUpload(item.id, pending.key)}>Dismiss</Button></div>)}</div>}
                    {evidenceErrors[item.id] && <p role="alert" className="mt-2 text-xs text-destructive">Evidence removal could not be completed. Confirmed uploads remain linked. {evidenceErrors[item.id]}</p>}
                  </section>}

                  {errors.length > 0 && result.status !== 'pending' && editable && <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive">{errors.map((message) => <p key={message}>{message}</p>)}</div>}
                </CardContent>
              </Card>
            )
          })}
        </div>
      </div>

      <CollapsiblePhaseLogSection
        key={shouldExpandLog ? 'log-expanded' : 'log-collapsed'}
        phase="WAITING_MANUAL_QA"
        ticket={ticket}
        phaseAttempt={selectedVersionEntry?.phaseAttempt ?? undefined}
        logMode={historical ? 'snapshot' : 'live'}
        defaultExpanded={shouldExpandLog}
        variant="bottom"
        className="px-4 pb-2"
        resizeContainerRef={containerRef}
      />

      {!historical && (
        <div className="shrink-0 border-t border-border bg-background p-3">
          <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5 text-xs text-muted-foreground">
              <p>{incompleteRequired > 0 ? `${incompleteRequired} required check${incompleteRequired === 1 ? '' : 's'} incomplete` : hasFailures ? 'Failures will create Manual QA fix beads and return the ticket to Coding.' : 'Ready to submit for integration.'}</p>
              {!submissionInProgress && <p>Submit captures the checks at click time; later draft edits stay in the newer autosave.</p>}
              <AutosaveStatus
                state={saveState === 'idle' ? (dirty ? 'pending' : 'saved') : saveState}
                lastSavedAt={lastSavedAt}
                conflictMessage="A newer draft must be reloaded"
              />
            </div>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setSkipOpen(true)} disabled={submissionInProgress || submit.isPending || skip.isPending || saveState === 'conflict' || evidenceMutationInProgress}><SkipForward className="mr-1 h-4 w-4" />Skip Manual QA…</Button>
              {resumableOperationType === 'skip'
                ? <Button onClick={handleSkip} disabled={skip.isPending}>{skip.isPending ? <LoadingText text="Resuming skip" /> : <><RefreshCw className="mr-1 h-4 w-4" />Resume skip</>}</Button>
                : <Button onClick={handleSubmit} disabled={submit.isPending || saveState === 'conflict' || round.workspaceDrift?.detected === true || evidenceMutationInProgress}>{submit.isPending ? <LoadingText text="Creating work" /> : submissionInProgress ? <><RefreshCw className="mr-1 h-4 w-4" />Resume submission</> : <><CheckCircle2 className="mr-1 h-4 w-4" />Submit QA</>}</Button>}
            </div>
          </div>
          {submitError && <p role="alert" className="mx-auto mt-2 max-w-4xl text-right text-xs text-destructive">{submitError}</p>}
          {submissionInProgress && <p className="mx-auto mt-2 max-w-4xl text-right text-xs text-muted-foreground">{round.operation?.message ?? `Submission operation: ${round.operation?.status.replace(/_/g, ' ')}`}. Editing and Skip are locked until this exact operation resumes.</p>}
        </div>
      )}

      <Dialog open={skipOpen} onOpenChange={setSkipOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Skip Manual QA?</DialogTitle><DialogDescription>Your entered results, notes, links, and files will be saved in the archived draft and cannot be edited later. No fix bead or improvement ticket will be created, and the workflow will continue to integration.</DialogDescription></DialogHeader>
          <SkipReasonField
            value={skipReason}
            onChange={handleSkipReasonChange}
            help="Saved with the ticket. Nobody is blocked if you leave it empty."
          />
          <div className="flex justify-end gap-2"><Button variant="outline" onClick={() => setSkipOpen(false)}>Cancel</Button><Button variant="destructive" onClick={handleSkip} disabled={skip.isPending || saveState === 'conflict' || evidenceMutationInProgress}>{skip.isPending ? <LoadingText text="Skipping" /> : 'Skip and integrate'}</Button></div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
