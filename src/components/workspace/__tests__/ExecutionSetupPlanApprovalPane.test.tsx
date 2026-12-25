import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { onlineManager } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DRAFT_AUTOSAVE_DEBOUNCE_MS } from '@/lib/constants'
import { makeTicket, TEST } from '@/test/factories'
import { createTestQueryClient, renderWithProviders } from '@/test/renderHelpers'
import { getTicketPhaseAttemptsQueryKey } from '@/hooks/useTicketPhaseAttempts'
import { parseExecutionSetupPlanContent } from '@/lib/executionSetupPlan'
import { ExecutionSetupPlanApprovalPane } from '../ExecutionSetupPlanApprovalPane'

const mockSaveUiState = vi.fn()
const mockUseTicketUIState = vi.fn()
const mockClearTicketArtifactsCache = vi.fn()
const mockUseTicketArtifacts = vi.fn()
const mockCollapsiblePhaseLogSection = vi.hoisted(() => vi.fn(({
  defaultExpanded,
  phase,
  phaseAttempt,
  logMode,
  variant,
}: {
  defaultExpanded?: boolean
  phase?: string
  phaseAttempt?: number
  logMode?: string
  variant?: string
}) => (
  <div
    data-testid="phase-log-section"
    data-default-expanded={String(defaultExpanded)}
    data-phase={phase}
    data-phase-attempt={phaseAttempt ?? 'active'}
    data-log-mode={logMode ?? 'live'}
    data-variant={variant}
  />
)))

function buildPlan(summary = 'Prepare the workspace runtime.') {
  return {
    schemaVersion: 1,
    ticketId: TEST.externalId,
    artifact: 'execution_setup_plan' as const,
    status: 'draft' as const,
    summary,
    hostContext: { platform: 'linux' as const, environment: 'wsl' as const, arch: 'x64', availableShells: ['posix' as const], preferredShell: 'posix' as const },
    readiness: {
      status: 'partial' as const,
      actionsRequired: true,
      evidence: ['Manifest and lockfile were detected.'],
      gaps: ['Workspace setup outputs still need to be prepared.'],
    },
    tempRoots: ['.ticket/runtime/execution-setup', '.ticket/runtime/execution-setup/tool-cache'],
    workspaceInputs: [],
    workspaceProbes: [{ id: 'workspace', command: { mode: 'process' as const, program: 'project', args: ['test', '--list'], cwd: '.', env: {} }, purpose: 'Load the workspace.' }],
    gitHooks: { policy: 'validate_advisory' as const, detected: [], validationCommands: [] },
    steps: [
      {
        id: 'bootstrap-workspace',
        title: 'Bootstrap workspace',
        purpose: 'Prepare the runtime for later coding.',
        commands: [{ mode: 'process' as const, program: 'project', args: ['bootstrap'], cwd: '.', env: {} }],
        required: true,
        rationale: 'Repository-native setup must run before execution can continue.',
        cautions: ['Can take a while on cold cache.'],
      },
    ],
    projectCommands: {
      prepare: [{ mode: 'process' as const, program: 'project', args: ['bootstrap'], cwd: '.', env: {} }],
      testFull: [{ mode: 'process' as const, program: 'project', args: ['test'], cwd: '.', env: {} }],
      lintFull: [{ mode: 'process' as const, program: 'project', args: ['lint'], cwd: '.', env: {} }],
      typecheckFull: [{ mode: 'process' as const, program: 'project', args: ['typecheck'], cwd: '.', env: {} }],
    },
    qualityGatePolicy: {
      tests: 'bead-test-commands-first',
      lint: 'impacted-or-package',
      typecheck: 'impacted-or-package',
      fullProjectFallback: 'never-block-on-unrelated-baseline',
    },
    cautions: ['Repository-native bootstrap may create local dependency caches.'],
  }
}

function buildRawPlan(summary = 'Prepare the workspace runtime.') {
  return JSON.stringify({
    schema_version: 1,
    ticket_id: TEST.externalId,
    artifact: 'execution_setup_plan',
    status: 'draft',
    summary,
    readiness: {
      status: 'partial',
      actions_required: true,
      evidence: ['Manifest and lockfile were detected.'],
      gaps: ['Workspace setup outputs still need to be prepared.'],
    },
    temp_roots: ['.ticket/runtime/execution-setup', '.ticket/runtime/execution-setup/tool-cache'],
    workspace_probes: [{ id: 'workspace', command: 'project test --list', purpose: 'Load the workspace.' }],
    git_hooks: { policy: 'validate_advisory', detected: [], validation_commands: [] },
    steps: [
      {
        id: 'bootstrap-workspace',
        title: 'Bootstrap workspace',
        purpose: 'Prepare the runtime for later coding.',
        commands: ['project bootstrap'],
        required: true,
        rationale: 'Repository-native setup must run before execution can continue.',
        cautions: ['Can take a while on cold cache.'],
      },
    ],
    project_commands: {
      prepare: ['project bootstrap'],
      test_full: ['project test'],
      lint_full: ['project lint'],
      typecheck_full: ['project typecheck'],
    },
    quality_gate_policy: {
      tests: 'bead-test-commands-first',
      lint: 'impacted-or-package',
      typecheck: 'impacted-or-package',
      full_project_fallback: 'never-block-on-unrelated-baseline',
    },
    cautions: ['Repository-native bootstrap may create local dependency caches.'],
  }, null, 2)
}

function buildReportContent(
  source: 'auto' | 'regenerate' = 'auto',
  notes: string[] = ['Prefer the project-native bootstrap command.'],
) {
  return JSON.stringify({
    status: 'draft',
    ready: true,
    generatedAt: '2026-03-25T10:15:00.000Z',
    generatedBy: 'openai/gpt-5',
    summary: 'Prepare the workspace runtime.',
    modelOutput: '<EXECUTION_SETUP_PLAN>\nsummary: generated\n</EXECUTION_SETUP_PLAN>',
    errors: [],
    notes,
    source,
  })
}

vi.mock('@/hooks/useTickets', async () => {
  const actual = await vi.importActual<typeof import('@/hooks/useTickets')>('@/hooks/useTickets')
  return {
    ...actual,
    useTicketUIState: (...args: unknown[]) => mockUseTicketUIState(...args),
    useSaveTicketUIState: () => ({ mutateAsync: mockSaveUiState }),
  }
})

vi.mock('@/hooks/useTicketArtifacts', () => ({
  clearTicketArtifactsCache: (...args: unknown[]) => mockClearTicketArtifactsCache(...args),
  useTicketArtifacts: (...args: unknown[]) => mockUseTicketArtifacts(...args),
}))

vi.mock('../PhaseArtifactsPanel', () => ({
  PhaseArtifactsPanel: () => <div data-testid="phase-artifacts-panel" />,
}))

vi.mock('../CollapsiblePhaseLogSection', () => ({
  CollapsiblePhaseLogSection: mockCollapsiblePhaseLogSection,
}))

vi.mock('../ExecutionSetupPlanEditor', () => ({
  ExecutionSetupPlanEditor: () => <div data-testid="execution-setup-plan-editor" />,
}))

vi.mock('@/components/editor/YamlEditor', () => ({
  YamlEditor: ({
    value,
    onChange,
    className,
  }: {
    value: string
    onChange: (value: string) => void
    className?: string
  }) => (
    <textarea
      aria-label="YAML editor"
      className={className}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

vi.mock('../ArtifactContentViewer', () => ({
  ArtifactContent: ({
    artifactId,
    content,
    reportContent,
  }: {
    artifactId?: string
    content: string
    reportContent?: string | null
  }) => (
    <div data-testid="artifact-content">
      {artifactId}:{reportContent ? 'with-report' : 'without-report'}:{content.includes('execution_setup_plan') ? 'plan' : 'other'}
    </div>
  ),
}))

describe('ExecutionSetupPlanApprovalPane', () => {
  beforeEach(() => {
    mockSaveUiState.mockReset()
    mockUseTicketUIState.mockReset()
    mockClearTicketArtifactsCache.mockReset()
    mockUseTicketArtifacts.mockReset()
    mockCollapsiblePhaseLogSection.mockClear()
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: { scope: 'approval_execution_setup', exists: false, data: null, updatedAt: null },
    })
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [
        {
          id: 11,
          ticketId: TEST.ticketId,
          phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
          artifactType: 'execution_setup_plan_report',
          filePath: null,
          content: buildReportContent(),
          createdAt: '2026-03-25T10:15:00.000Z',
        },
        {
          id: 12,
          ticketId: TEST.ticketId,
          phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
          artifactType: 'approval_receipt',
          filePath: null,
          content: JSON.stringify({
            approved_by: 'user',
            approved_at: '2026-03-25T10:30:00.000Z',
            step_count: 1,
            command_count: 1,
          }),
          createdAt: '2026-03-25T10:30:00.000Z',
        },
      ],
      isLoading: false,
    })

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)

      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan` && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(
          new Response(JSON.stringify({
            exists: true,
            raw: buildRawPlan(),
            contentSha256: 'a'.repeat(64),
            plan: buildPlan(),
            updatedAt: '2026-03-25T10:15:00.000Z',
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      }

      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan?phaseAttempt=1` && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(
          new Response(JSON.stringify({
            exists: true,
            raw: buildRawPlan('Archived rejected draft.'),
            contentSha256: 'b'.repeat(64),
            plan: buildPlan('Archived rejected draft.'),
            updatedAt: '2026-03-25T10:05:00.000Z',
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      }

      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/regenerate-execution-setup-plan` && init?.method === 'POST') {
        return Promise.resolve(
          new Response(JSON.stringify({
            success: true,
            raw: buildRawPlan('Regenerated plan summary.'),
            contentSha256: 'c'.repeat(64),
            plan: buildPlan('Regenerated plan summary.'),
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      }

      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/approve-execution-setup-plan` && init?.method === 'POST') {
        return Promise.resolve(
          new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      }

      throw new Error(`Unhandled fetch: ${url}`)
    })
  })

  afterEach(() => {
    onlineManager.setOnline(true)
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps an initial setup plan read loading while the query is paused offline', () => {
    onlineManager.setOnline(false)
    const view = renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)

    expect(screen.getByText('Loading the setup plan.')).toBeInTheDocument()
    expect(screen.queryByText('No generation report was published. Regenerate the setup plan to start a new version.')).not.toBeInTheDocument()
    view.unmount()
  })

  it('keeps setup logs expanded until the generated plan is displayed', async () => {
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)

    let latestLogProps = mockCollapsiblePhaseLogSection.mock.calls[mockCollapsiblePhaseLogSection.mock.calls.length - 1]?.[0]
    expect(latestLogProps).toMatchObject({
      phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
      defaultExpanded: true,
      variant: 'bottom',
    })

    await waitFor(() => {
      expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    })

    latestLogProps = mockCollapsiblePhaseLogSection.mock.calls[mockCollapsiblePhaseLogSection.mock.calls.length - 1]?.[0]
    expect(latestLogProps).toMatchObject({
      phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
      defaultExpanded: false,
      phaseAttempt: undefined,
      logMode: 'live',
      variant: 'bottom',
    })
  })

  it('shows parser warnings in the approval pane when a hook policy falls back', async () => {
    const raw = buildRawPlan().replace('validate_advisory', 'future_policy')
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan` && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(new Response(JSON.stringify({
          exists: true,
          raw,
          contentSha256: 'a'.repeat(64),
          plan: buildPlan(),
          updatedAt: '2026-03-25T10:15:00.000Z',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      }
      throw new Error(`Unhandled fetch: ${url}`)
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)

    expect(await screen.findByText(/git_hooks\.policy: unknown value/i)).toBeInTheDocument()
    expect(screen.getByText(/safe fallback values/i)).toBeInTheDocument()
  })

  it('treats a missing approval plan as failed generation with diagnostics and regenerate available', async () => {
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [
        {
          id: 41,
          ticketId: TEST.ticketId,
          phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
          phaseAttempt: 1,
          artifactType: 'execution_setup_plan_report',
          filePath: null,
          content: JSON.stringify({
            status: 'failed',
            ready: false,
            errors: ['The model response could not be parsed after structured retries.'],
            rawAttempts: [{ attempt: 1, content: 'invalid output' }],
          }),
          createdAt: '2026-03-25T10:15:00.000Z',
        },
      ],
      isLoading: false,
    })
    vi.mocked(globalThis.fetch).mockImplementation((input) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan`) {
        return Promise.resolve(new Response(JSON.stringify({
          exists: false,
          raw: null,
          contentSha256: null,
          plan: null,
          updatedAt: null,
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      throw new Error(`Unhandled fetch: ${url}`)
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)

    expect(await screen.findByText('Setup plan generation needs another attempt')).toBeInTheDocument()
    expect(screen.getByText('The model response could not be parsed after structured retries.')).toBeInTheDocument()
    expect(screen.getByText('Generation diagnostics')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Regenerate ...' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.queryByText('Building the setup plan.')).not.toBeInTheDocument()
  })

  it('shows draft autosave status beside Save only while editing the active plan', async () => {
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)

    await waitFor(() => {
      expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    })

    expect(screen.queryByText(/Draft autosave on/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    expect(await screen.findByTestId('execution-setup-plan-editor')).toBeInTheDocument()
    expect(screen.getByText(/Draft autosave on/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
  })

  it('saves a dirty draft against its persisted baseline after a background refetch', async () => {
    const baselineHash = 'a'.repeat(64)
    const refetchedHash = 'b'.repeat(64)
    let remoteHash = baselineHash
    let remoteSummary = 'Prepare the workspace runtime.'
    const persistedRawDraft = buildRawPlan('Persisted draft to save.')
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_execution_setup',
        exists: true,
        updatedAt: '2026-03-25T10:15:00.000Z',
        data: {
          isEditMode: true,
          editTab: 'raw',
          rawDraft: persistedRawDraft,
          structuredDraft: buildPlan('Persisted draft to save.'),
          commentary: '',
          contentSha256: baselineHash,
        },
      },
    })
    mockSaveUiState.mockResolvedValue({ success: true })
    const queryClient = createTestQueryClient()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan` && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(new Response(JSON.stringify({
          exists: true,
          raw: buildRawPlan(remoteSummary),
          contentSha256: remoteHash,
          plan: buildPlan(remoteSummary),
          updatedAt: '2026-03-25T10:15:00.000Z',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan` && init?.method === 'PUT') {
        return Promise.resolve(new Response(JSON.stringify({
          raw: persistedRawDraft,
          contentSha256: 'c'.repeat(64),
          plan: buildPlan('Persisted draft to save.'),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      }
      throw new Error(`Unhandled fetch: ${url}`)
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />, {
      queryClient,
    })

    expect(await screen.findByLabelText('YAML editor')).toHaveValue(persistedRawDraft)

    remoteHash = refetchedHash
    remoteSummary = 'Newer remote plan.'
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['artifact', TEST.ticketId, 'execution-setup-plan'] })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      const putCall = vi.mocked(globalThis.fetch).mock.calls.find(([, init]) => init?.method === 'PUT')
      expect(putCall).toBeDefined()
      expect(JSON.parse(String(putCall?.[1]?.body)).expectedContentSha256).toBe(baselineHash)
    })
  })

  describe('raw edits', () => {
    const editedRaw = buildRawPlan('Edited in the Raw tab.')
    let savedPlan = false
    let releaseSave: (() => void) | null = null
    let holdSave = false

    beforeEach(() => {
      savedPlan = false
      releaseSave = null
      holdSave = false
      mockUseTicketUIState.mockReturnValue({
        isSuccess: true,
        data: {
          scope: 'approval_execution_setup',
          exists: true,
          updatedAt: '2026-03-25T10:15:00.000Z',
          data: { isEditMode: true, editTab: 'raw', rawDraft: buildRawPlan(), structuredDraft: buildPlan(), commentary: '', contentSha256: 'a'.repeat(64) },
        },
      })
      mockSaveUiState.mockResolvedValue({ success: true })
      const defaultFetch = vi.mocked(globalThis.fetch).getMockImplementation()!
      vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
        if (!String(input).endsWith('/execution-setup-plan')) return defaultFetch(input, init)
        if (init?.method !== 'PUT' && !savedPlan) return defaultFetch(input, init)
        savedPlan = true
        const respond = () => new Response(JSON.stringify({
          exists: true,
          raw: editedRaw,
          contentSha256: 'c'.repeat(64),
          plan: buildPlan('Edited in the Raw tab.'),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        if (init?.method === 'PUT' && holdSave) {
          return new Promise<Response>((resolve) => { releaseSave = () => resolve(respond()) })
        }
        return Promise.resolve(respond())
      })
    })

    it('regenerates from the saved plan, not the plan from before a raw edit', async () => {
      renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
      fireEvent.change(await screen.findByLabelText('YAML editor'), { target: { value: editedRaw } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByLabelText('YAML editor')).not.toBeInTheDocument())

      fireEvent.click(screen.getByRole('button', { name: 'Regenerate ...' }))
      const dialog = await screen.findByRole('dialog')
      fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Use the project script.' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Regenerate' }))

      await waitFor(() => {
        const call = vi.mocked(globalThis.fetch).mock.calls.find(([input]) => String(input).endsWith('/regenerate-execution-setup-plan'))
        expect(call).toBeDefined()
        expect(String(call?.[1]?.body)).toContain('Use the project script.')
        expect(String(call?.[1]?.body)).not.toContain('Prepare the workspace runtime.')
      })
    })

    it('keeps typed text through an autosave conflict and autosaves again after Save', async () => {
      mockSaveUiState.mockReset()
      mockSaveUiState.mockResolvedValueOnce({ conflict: true, revision: 2 }).mockResolvedValue({ conflict: false })
      renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
      const editor = await screen.findByLabelText('YAML editor')
      const typed = editedRaw
      vi.useFakeTimers({ shouldAdvanceTime: true })
      fireEvent.change(editor, { target: { value: typed } })
      await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_AUTOSAVE_DEBOUNCE_MS) })
      expect(screen.getByText(/Autosave conflict/)).toBeInTheDocument()
      expect(screen.getByLabelText('YAML editor')).toHaveValue(typed)
      expect(mockSaveUiState).toHaveBeenCalledTimes(1)

      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
      await waitFor(() => expect(screen.queryByLabelText('YAML editor')).not.toBeInTheDocument())
      await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_AUTOSAVE_DEBOUNCE_MS) })
      expect(mockSaveUiState).toHaveBeenCalledTimes(2)
    })

    it('keeps text typed while a save is running', async () => {
      holdSave = true
      renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
      fireEvent.change(await screen.findByLabelText('YAML editor'), { target: { value: editedRaw } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(releaseSave).not.toBeNull())

      const later = buildRawPlan('Typed during the save.')
      fireEvent.change(screen.getByLabelText('YAML editor'), { target: { value: later } })
      await act(async () => { releaseSave?.() })
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
      expect(screen.getByLabelText('YAML editor')).toHaveValue(later)
    })
  })

  it('opens regenerate in a modal from the header and submits commentary through the regenerate route', async () => {
    const queryClient = createTestQueryClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />, {
      queryClient,
    })

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan`,
        expect.objectContaining({ signal: expect.anything() }),
      )
    })

    await waitFor(() => {
      expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    })

    const header = screen.getByText('Execution Setup Plan').parentElement
    expect(header).not.toBeNull()

    const headerButtons = within(header!).getAllByRole('button')
    const regenerateIndex = headerButtons.findIndex((button) => button.textContent?.includes('Regenerate ...'))
    const editIndex = headerButtons.findIndex((button) => button.textContent === 'Edit')
    expect(regenerateIndex).toBeGreaterThanOrEqual(0)
    expect(editIndex).toBeGreaterThanOrEqual(0)
    expect(regenerateIndex).toBeLessThan(editIndex)

    fireEvent.click(within(header!).getByRole('button', { name: 'Regenerate ...' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Regenerate setup plan')).toBeInTheDocument()
    expect(within(dialog).getByText(/describe what should change in the readiness assessment or workspace-preparation plan/i)).toBeInTheDocument()

    fireEvent.change(within(dialog).getByRole('textbox'), {
      target: { value: 'Please switch to the project-native bootstrap command.' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Regenerate' }))

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        `/api/tickets/${encodeURIComponent(TEST.ticketId)}/regenerate-execution-setup-plan`,
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: expect.stringContaining('Please switch to the project-native bootstrap command.'),
        }),
      )
    })

    await waitFor(() => {
      expect(screen.queryByText('Regenerate setup plan')).not.toBeInTheDocument()
    })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: getTicketPhaseAttemptsQueryKey(TEST.ticketId, 'WAITING_EXECUTION_SETUP_APPROVAL'),
    })
  })

  it('renders saved setup plan content without mutation controls in read-only mode', async () => {
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'PREPARING_EXECUTION_ENV' })} readOnly />)

    await waitFor(() => {
      expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    })

    expect(screen.getByText('Approved Execution Setup Plan')).toBeInTheDocument()
    expect(screen.getByText('Approved setup contract')).toBeInTheDocument()
    expect(screen.getByText('Approved by user')).toBeInTheDocument()
    expect(screen.getByText('1 step')).toBeInTheDocument()
    expect(screen.getByText('1 command')).toBeInTheDocument()
    expect(screen.getByText('Initial generated draft')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Regenerate ...' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('execution-setup-plan-editor')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('YAML editor')).not.toBeInTheDocument()
  })

  it('shows a rewind warning before editing setup approval during runtime setup', async () => {
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'PREPARING_EXECUTION_ENV' })} />)

    await waitFor(() => {
      expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    })

    expect(screen.getByRole('button', { name: 'Regenerate ...' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    const warning = await screen.findByRole('dialog')
    expect(within(warning).getByText('Return to setup approval?')).toBeInTheDocument()
    expect(within(warning).getByText(/stop Preparing Workspace Runtime/i)).toBeInTheDocument()
    expect(screen.queryByTestId('execution-setup-plan-editor')).not.toBeInTheDocument()

    fireEvent.click(within(warning).getByRole('button', { name: 'Proceed with Edit' }))

    expect(await screen.findByTestId('execution-setup-plan-editor')).toBeInTheDocument()
  })

  it('shows a rewind warning before opening runtime setup regeneration', async () => {
    const queryClient = createTestQueryClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'PREPARING_EXECUTION_ENV' })} />, {
      queryClient,
    })

    await waitFor(() => {
      expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate ...' }))

    const warning = await screen.findByRole('dialog')
    expect(within(warning).getByText('Return to setup approval?')).toBeInTheDocument()
    fireEvent.click(within(warning).getByRole('button', { name: 'Regenerate Plan' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Regenerate setup plan')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByRole('textbox'), {
      target: { value: 'Regenerate after runtime setup started.' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Regenerate' }))

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        `/api/tickets/${encodeURIComponent(TEST.ticketId)}/regenerate-execution-setup-plan`,
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('Regenerate after runtime setup started.'),
        }),
      )
    })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: getTicketPhaseAttemptsQueryKey(TEST.ticketId, 'WAITING_EXECUTION_SETUP_APPROVAL'),
    })
  })

  it('shows regenerate commentary on the active approval draft', async () => {
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [
        {
          id: 31,
          ticketId: TEST.ticketId,
          phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
          phaseAttempt: 2,
          artifactType: 'execution_setup_plan_report',
          filePath: null,
          content: buildReportContent('regenerate', ['Use pnpm install before running the test suite.']),
          createdAt: '2026-03-25T10:20:00.000Z',
        },
      ],
      isLoading: false,
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)

    expect(await screen.findByText('Regeneration Request')).toBeInTheDocument()
    expect(screen.getByText('Use pnpm install before running the test suite.')).toBeInTheDocument()
  })

  it('labels archived setup plan attempts as rejected drafts', async () => {
    mockUseTicketArtifacts.mockImplementation((_ticketId: string, options?: { phase?: string; phaseAttempt?: number }) => ({
      artifacts: options?.phaseAttempt === 1
        ? [
          {
            id: 21,
            ticketId: TEST.ticketId,
            phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
            phaseAttempt: 1,
            artifactType: 'execution_setup_plan_report',
            filePath: null,
            content: buildReportContent('regenerate', ['Please switch to the project-native bootstrap command.']),
            createdAt: '2026-03-25T10:05:00.000Z',
          },
        ]
        : [],
      isLoading: false,
    }))

    renderWithProviders(
      <ExecutionSetupPlanApprovalPane
        ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })}
        readOnly
        phaseAttempt={1}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    })

    expect(screen.getByText('Rejected Execution Setup Draft')).toBeInTheDocument()
    expect(screen.getByText('Rejected setup draft')).toBeInTheDocument()
    expect(screen.getByText('Rejected draft')).toBeInTheDocument()
    expect(screen.getByText('Regenerated before approval')).toBeInTheDocument()
    expect(screen.getByText('Please switch to the project-native bootstrap command.')).toBeInTheDocument()
    expect(screen.getByText(/not handed to Preparing Workspace Runtime/i)).toBeInTheDocument()
    expect(screen.queryByText('Approved setup contract')).not.toBeInTheDocument()
    expect(screen.queryByText('Approved')).not.toBeInTheDocument()
    expect(mockUseTicketArtifacts).toHaveBeenCalledWith(TEST.ticketId, {
      phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
      phaseAttempt: 1,
    })
    const latestLogProps = mockCollapsiblePhaseLogSection.mock.calls[mockCollapsiblePhaseLogSection.mock.calls.length - 1]?.[0]
    expect(latestLogProps).toMatchObject({
      phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
      phaseAttempt: 1,
      logMode: 'snapshot',
    })
  })

  it('labels archived approved setup plan attempts as superseded contracts', async () => {
    mockUseTicketArtifacts.mockImplementation((_ticketId: string, options?: { phase?: string; phaseAttempt?: number }) => ({
      artifacts: options?.phaseAttempt === 1
        ? [
          {
            id: 21,
            ticketId: TEST.ticketId,
            phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
            phaseAttempt: 1,
            artifactType: 'execution_setup_plan_report',
            filePath: null,
            content: buildReportContent('auto'),
            createdAt: '2026-03-25T10:05:00.000Z',
          },
          {
            id: 22,
            ticketId: TEST.ticketId,
            phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
            phaseAttempt: 1,
            artifactType: 'approval_receipt',
            filePath: null,
            content: JSON.stringify({
              approved_by: 'user',
              approved_at: '2026-03-25T10:30:00.000Z',
              step_count: 1,
              command_count: 1,
            }),
            createdAt: '2026-03-25T10:30:00.000Z',
          },
        ]
        : [],
      isLoading: false,
    }))

    renderWithProviders(
      <ExecutionSetupPlanApprovalPane
        ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })}
        readOnly
        phaseAttempt={1}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    })

    expect(screen.getByText('Superseded Execution Setup Contract')).toBeInTheDocument()
    expect(screen.getByText('Superseded approved setup contract')).toBeInTheDocument()
    expect(screen.getByText('Superseded')).toBeInTheDocument()
    expect(screen.getByText(/handed to Preparing Workspace Runtime/i)).toBeInTheDocument()
    expect(screen.queryByText('Rejected setup draft')).not.toBeInTheDocument()
  })

  it('waits for archived setup receipt artifacts before labeling the attempt and retries failures', async () => {
    const refetch = vi.fn(async () => undefined)
    const receipt = {
      id: 23,
      ticketId: TEST.ticketId,
      phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
      phaseAttempt: 1,
      artifactType: 'approval_receipt',
      filePath: null,
      content: JSON.stringify({ approved_by: 'user', approved_at: TEST.timestamp }),
      createdAt: TEST.timestamp,
    }
    let artifactResult: 'loading' | 'error' | 'loaded' = 'loading'
    mockUseTicketArtifacts.mockImplementation((_ticketId: string, options?: { phaseAttempt?: number }) => {
      if (options?.phaseAttempt !== 1) return { artifacts: [], isLoading: false, isError: false, refetch }
      if (artifactResult === 'loading') return { artifacts: undefined, isLoading: true, isError: false, refetch }
      if (artifactResult === 'error') {
        return {
          artifacts: undefined,
          isLoading: false,
          isError: true,
          error: new Error('Archived setup artifacts unavailable.'),
          refetch,
        }
      }
      return { artifacts: [receipt], isLoading: false, isError: false, refetch }
    })

    const ticket = makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })
    const view = renderWithProviders(
      <ExecutionSetupPlanApprovalPane ticket={ticket} readOnly phaseAttempt={1} />,
    )

    expect(await screen.findByText('Loading archived setup plan status…')).toBeInTheDocument()
    expect(screen.getByText('Archived Execution Setup Plan')).toBeInTheDocument()
    expect(screen.queryByText('Rejected Execution Setup Draft')).not.toBeInTheDocument()
    expect(screen.queryByText('Superseded Execution Setup Contract')).not.toBeInTheDocument()

    artifactResult = 'error'
    view.rerender(<ExecutionSetupPlanApprovalPane ticket={ticket} readOnly phaseAttempt={1} />)
    const error = await screen.findByRole('alert')
    expect(error).toHaveTextContent('The archived setup plan status could not be loaded.')
    expect(error).toHaveTextContent('Archived setup artifacts unavailable.')
    expect(screen.queryByText('Rejected Execution Setup Draft')).not.toBeInTheDocument()
    expect(screen.queryByText('Superseded Execution Setup Contract')).not.toBeInTheDocument()

    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }))
    expect(refetch).toHaveBeenCalledOnce()

    artifactResult = 'loaded'
    view.rerender(<ExecutionSetupPlanApprovalPane ticket={ticket} readOnly phaseAttempt={1} />)
    expect(await screen.findByText('Superseded Execution Setup Contract')).toBeInTheDocument()
    expect(screen.getByText('Superseded approved setup contract')).toBeInTheDocument()
    expect(screen.queryByText('Rejected setup draft')).not.toBeInTheDocument()
  })

  it('ignores persisted edit mode while rendering read-only setup plan review', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_execution_setup',
        exists: true,
        updatedAt: '2026-03-25T10:15:00.000Z',
        data: {
          editMode: true,
          editTab: 'raw',
          rawDraft: buildRawPlan('Unsaved persisted draft.'),
          structuredDraft: buildPlan('Unsaved persisted draft.'),
          commentary: 'Regenerate this later.',
        },
      },
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'PREPARING_EXECUTION_ENV' })} readOnly />)

    await waitFor(() => {
      expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    })

    expect(screen.queryByTestId('execution-setup-plan-editor')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('YAML editor')).not.toBeInTheDocument()
    expect(screen.queryByText('Unsaved persisted draft.')).not.toBeInTheDocument()
  })

  /**
   * Opening an archived attempt renders this same pane read-only, and closing
   * it again does not remount it. Read-only forces edit mode off, so the draft
   * the pane restored on the way in is gone by the time it comes back — and the
   * autosave, still armed against the baseline it recorded then, writes that
   * loss to the server five seconds later.
   *
   * The restore is re-armed when read-only ends, so the draft is applied again
   * and the baseline matches what the pane is holding.
   */
  it('restores the draft again after a read-only archived attempt is closed', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_execution_setup',
        exists: true,
        updatedAt: '2026-03-25T10:15:00.000Z',
        data: {
          isEditMode: true,
          editTab: 'raw',
          rawDraft: buildRawPlan('Draft written before the archived attempt.'),
          structuredDraft: buildPlan('Draft written before the archived attempt.'),
          commentary: 'Regenerate this later.',
        },
      },
    })

    const ticket = makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })
    const { rerender } = renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={ticket} />)

    // The draft is in the editor before the archived attempt is opened.
    await waitFor(() => {
      expect(screen.getByLabelText('YAML editor')).toHaveValue(
        buildRawPlan('Draft written before the archived attempt.'),
      )
    })

    rerender(<ExecutionSetupPlanApprovalPane ticket={ticket} readOnly />)
    expect(screen.queryByLabelText('YAML editor')).not.toBeInTheDocument()

    rerender(<ExecutionSetupPlanApprovalPane ticket={ticket} />)

    // The persisted raw draft, not the plan's own raw content.
    await waitFor(() => {
      expect(screen.getByLabelText('YAML editor')).toHaveValue(
        buildRawPlan('Draft written before the archived attempt.'),
      )
    })
    expect(screen.getByLabelText('YAML editor')).not.toHaveValue(buildRawPlan())
  })

  it('falls back to another phase report and tolerates a malformed approval receipt', async () => {
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [
        {
          id: 51,
          ticketId: TEST.ticketId,
          phase: 'GENERATING_EXECUTION_SETUP_PLAN',
          artifactType: 'execution_setup_plan_report',
          filePath: null,
          content: buildReportContent('regenerate', ['Recheck the package-manager choice.']),
          createdAt: '2026-03-25T10:15:00.000Z',
        },
        {
          id: 52,
          ticketId: TEST.ticketId,
          phase: 'WAITING_EXECUTION_SETUP_APPROVAL',
          artifactType: 'approval_receipt',
          filePath: null,
          content: '{ invalid receipt',
          createdAt: '2026-03-25T10:30:00.000Z',
        },
      ],
      isLoading: false,
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'PREPARING_EXECUTION_ENV' })} readOnly />)

    expect(await screen.findByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    expect(screen.getByText('Regeneration Request')).toBeInTheDocument()
    expect(screen.getByText('Recheck the package-manager choice.')).toBeInTheDocument()
    expect(screen.getByText('Approved setup contract')).toBeInTheDocument()
    expect(screen.getAllByText('Approved')).toHaveLength(2)
    expect(screen.queryByText('Approved by user')).not.toBeInTheDocument()
    expect(screen.queryByText('1 step')).not.toBeInTheDocument()
  })

  it('blocks saving raw edits that do not parse as a setup plan', async () => {
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
    await screen.findByTestId('artifact-content')

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await screen.findByTestId('execution-setup-plan-editor')
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }))

    const editor = await screen.findByLabelText<HTMLTextAreaElement>('YAML editor')
    fireEvent.change(editor, { target: { value: '{' } })

    const parseError = parseExecutionSetupPlanContent('{').error
    expect(parseError).not.toBeNull()
    expect(screen.getByText(parseError!)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getAllByText(parseError!)).toHaveLength(2)
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
  })

  it('shows a save conflict while keeping the edited plan open', async () => {
    const planUrl = `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan`
    const defaultFetch = vi.mocked(globalThis.fetch).getMockImplementation()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      if (String(input) === planUrl && init?.method === 'PUT') {
        return Promise.resolve(new Response(JSON.stringify({ error: 'Conflict', message: 'Another editor saved a newer plan.' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      return defaultFetch!(input, init)
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
    await screen.findByTestId('artifact-content')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await screen.findByTestId('execution-setup-plan-editor')
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }))
    fireEvent.change(await screen.findByLabelText('YAML editor'), {
      target: { value: buildRawPlan('A changed setup plan.') },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText(/Another editor saved a newer plan/)).toBeInTheDocument()
    expect(screen.getByLabelText('YAML editor')).toHaveValue(buildRawPlan('A changed setup plan.'))
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('approves the saved plan against its current content hash and invalidates ticket data', async () => {
    const queryClient = createTestQueryClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />, {
      queryClient,
    })
    await screen.findByTestId('artifact-content')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    await waitFor(() => {
      const approveCall = vi.mocked(globalThis.fetch).mock.calls.find(([input, init]) => (
        String(input) === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/approve-execution-setup-plan`
        && init?.method === 'POST'
      ))
      expect(JSON.parse(String(approveCall?.[1]?.body))).toEqual({ expectedContentSha256: 'a'.repeat(64) })
    })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tickets'] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ticket', TEST.ticketId] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['artifact', TEST.ticketId, 'execution-setup-plan'] })
    expect(mockClearTicketArtifactsCache).toHaveBeenCalledWith(queryClient, TEST.ticketId)
  })

  it('shows an approval conflict and sends the plan content hash', async () => {
    const defaultFetch = vi.mocked(globalThis.fetch).getMockImplementation()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      if (String(input) === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/approve-execution-setup-plan` && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ error: 'Conflict', message: 'The setup plan changed before approval.' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      return defaultFetch!(input, init)
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
    await screen.findByTestId('artifact-content')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    expect(await screen.findByText(/The setup plan changed before approval/)).toBeInTheDocument()
    const approveCall = vi.mocked(globalThis.fetch).mock.calls.find(([input, init]) => (
      String(input) === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/approve-execution-setup-plan`
      && init?.method === 'POST'
    ))
    expect(JSON.parse(String(approveCall?.[1]?.body))).toEqual({ expectedContentSha256: 'a'.repeat(64) })
  })

  it('clears a failed approval request after a successful retry', async () => {
    const planUrl = `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan`
    let failRead = true
    let attempts = 0
    const defaultFetch = vi.mocked(globalThis.fetch).getMockImplementation()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      if (String(input) === planUrl && (!init?.method || init.method === 'GET')) {
        attempts += 1
        if (failRead) {
          return Promise.resolve(new Response(JSON.stringify({ error: 'Unavailable', message: 'Temporary plan read failure.' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          }))
        }
      }
      return defaultFetch!(input, init)
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The setup plan could not be loaded.')
    expect(alert).toHaveTextContent('Temporary plan read failure.')

    failRead = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))

    expect(await screen.findByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
    expect(screen.queryByText('The setup plan could not be loaded.')).not.toBeInTheDocument()
    expect(attempts).toBeGreaterThanOrEqual(2)
  })

  it('keeps the loaded plan visible after a failed refresh and lets the user retry', async () => {
    const planUrl = `/api/tickets/${encodeURIComponent(TEST.ticketId)}/execution-setup-plan`
    let failRead = false
    const defaultFetch = vi.mocked(globalThis.fetch).getMockImplementation()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      if (String(input) === planUrl && (!init?.method || init.method === 'GET') && failRead) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'Unavailable', message: 'Refresh did not complete.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      return defaultFetch!(input, init)
    })
    const queryClient = createTestQueryClient()

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />, { queryClient })
    expect(await screen.findByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')

    failRead = true
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['artifact', TEST.ticketId, 'execution-setup-plan'] })
    })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Showing the last setup plan that loaded. The refresh failed.')
    expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')

    failRead = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(screen.queryByText('Showing the last setup plan that loaded. The refresh failed.')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('artifact-content')).toHaveTextContent('execution-setup-plan:with-report:plan')
  })

  it('shows a regeneration request failure without losing the commentary', async () => {
    const regenerateUrl = `/api/tickets/${encodeURIComponent(TEST.ticketId)}/regenerate-execution-setup-plan`
    const defaultFetch = vi.mocked(globalThis.fetch).getMockImplementation()
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      if (String(input) === regenerateUrl && init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ error: 'Unavailable', message: 'The setup generator is busy.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      return defaultFetch!(input, init)
    })

    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
    await screen.findByTestId('artifact-content')
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate ...' }))
    const dialog = await screen.findByRole('dialog')
    const commentary = within(dialog).getByRole('textbox')
    fireEvent.change(commentary, { target: { value: 'Use the repository-native setup path.' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Regenerate' }))

    expect(await screen.findByText(/The setup generator is busy/)).toBeInTheDocument()
    expect(within(screen.getByRole('dialog')).getByRole('textbox')).toHaveValue('Use the repository-native setup path.')
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Regenerate' })).toBeEnabled()
  })

  it('cancels a runtime rewind warning from Escape without entering edit mode', async () => {
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'PREPARING_EXECUTION_ENV' })} />)
    await screen.findByTestId('artifact-content')
    const edit = screen.getByRole('button', { name: 'Edit' })
    await waitFor(() => expect(edit).toBeEnabled())
    fireEvent.click(edit)

    const warning = await screen.findByRole('dialog')
    expect(within(warning).getByText('Return to setup approval?')).toBeInTheDocument()
    fireEvent.keyDown(warning, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByText('Return to setup approval?')).not.toBeInTheDocument())
    expect(screen.queryByTestId('execution-setup-plan-editor')).not.toBeInTheDocument()
  })

  it('closes the regenerate dialog through Escape and its Cancel action', async () => {
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
    await screen.findByTestId('artifact-content')

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate ...' }))
    let dialog = await screen.findByRole('dialog')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('Regenerate setup plan')).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate ...' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByText('Regenerate setup plan')).not.toBeInTheDocument())
  })

  it('keeps dirty edits when Escape closes the discard confirmation', async () => {
    renderWithProviders(<ExecutionSetupPlanApprovalPane ticket={makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} />)
    await screen.findByTestId('artifact-content')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await screen.findByTestId('execution-setup-plan-editor')
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }))

    const editor = await screen.findByLabelText<HTMLTextAreaElement>('YAML editor')
    const draft = buildRawPlan('Keep this unsaved setup plan.')
    fireEvent.change(editor, { target: { value: draft } })
    fireEvent.click(screen.getByRole('button', { name: 'View' }))

    const discardDialog = await screen.findByRole('dialog')
    expect(within(discardDialog).getByText('Discard unsaved setup-plan edits?')).toBeInTheDocument()
    fireEvent.keyDown(discardDialog, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByText('Discard unsaved setup-plan edits?')).not.toBeInTheDocument())
    expect(screen.getByLabelText('YAML editor')).toHaveValue(draft)
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })
})
