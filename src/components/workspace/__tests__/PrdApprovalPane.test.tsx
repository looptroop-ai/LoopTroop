import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { onlineManager } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildPrdDocumentYaml, type PrdApprovalDraft } from '@/lib/prdDocument'
import { DRAFT_AUTOSAVE_DEBOUNCE_MS } from '@/lib/constants'
import { makeTicket, makePrdDocument, TEST } from '@/test/factories'
import { createTestQueryClient, renderWithProviders } from '@/test/renderHelpers'
import type { TicketArtifact } from '@/hooks/useTicketArtifacts'
import { PrdApprovalPane } from '../PrdApprovalPane'

const mockSaveUiState = vi.fn()
const mockClearTicketArtifactsCache = vi.fn()
const mockUseTicketArtifacts = vi.fn()
const INITIAL_CONTENT_HASH = 'a'.repeat(64)
const SAVED_CONTENT_HASH = 'b'.repeat(64)
let coverageFixRequestHandler: (() => Promise<Response>) | null = null
let persistedUiStateData: unknown = null
let persistedUiStateMeta: Record<string, unknown> = {}
let holdPrdSave: ((resolve: (response: Response) => void) => void) | null = null
let holdPrdLoad: ((resolve: (response: Response) => void) => void) | null = null

function buildPrdCoverageArtifact(content: Record<string, unknown>): TicketArtifact {
  return {
    id: 901,
    ticketId: TEST.ticketId,
    phase: 'WAITING_PRD_APPROVAL',
    phaseAttempt: 1,
    artifactType: 'prd_coverage',
    filePath: null,
    createdAt: '2026-04-03T14:22:00.000Z',
    updatedAt: '2026-04-03T14:22:00.000Z',
    content: JSON.stringify(content),
  }
}

vi.mock('@/hooks/useTickets', async () => {
  const actual = await vi.importActual<typeof import('@/hooks/useTickets')>('@/hooks/useTickets')
  return {
    ...actual,
    useTicketUIState: () => ({
      isSuccess: true,
      data: { scope: 'approval_prd', exists: false, data: null, updatedAt: null, ...persistedUiStateMeta, ...(persistedUiStateData ? { data: persistedUiStateData } : {}) },
    }),
    useSaveTicketUIState: () => ({ mutate: mockSaveUiState, mutateAsync: mockSaveUiState }),
  }
})

vi.mock('@/hooks/useTicketArtifacts', () => ({
  clearTicketArtifactsCache: (...args: unknown[]) => mockClearTicketArtifactsCache(...args),
  useTicketArtifacts: (...args: unknown[]) => mockUseTicketArtifacts(...args),
}))

vi.mock('../PrdApprovalEditor', () => ({
  PrdApprovalEditor: ({
    draft,
    disabled,
    onChange,
  }: {
    draft: PrdApprovalDraft
    disabled?: boolean
    onChange: (draft: PrdApprovalDraft) => void
  }) => (
    <textarea
      aria-label="structured-prd-editor"
      disabled={disabled}
      value={draft.product.problem_statement}
      onChange={(event) => onChange({
        ...draft,
        product: {
          ...draft.product,
          problem_statement: event.target.value,
        },
      })}
    />
  ),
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

vi.mock('../CollapsiblePhaseLogSection', () => ({
  CollapsiblePhaseLogSection: () => <div data-testid="phase-log-section" />,
}))


describe('PrdApprovalPane', () => {
  let currentContent = buildPrdDocumentYaml(makePrdDocument())
  let currentContentSha256 = INITIAL_CONTENT_HASH

  beforeEach(() => {
    currentContent = buildPrdDocumentYaml(makePrdDocument())
    currentContentSha256 = INITIAL_CONTENT_HASH
    mockSaveUiState.mockReset()
    mockClearTicketArtifactsCache.mockReset()
    mockUseTicketArtifacts.mockReset()
    mockUseTicketArtifacts.mockReturnValue({ artifacts: [], isLoading: false })
    coverageFixRequestHandler = null
    persistedUiStateData = null
    persistedUiStateMeta = {}
    holdPrdSave = null
    holdPrdLoad = null

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)

      if (url === `/api/files/${encodeURIComponent(TEST.ticketId)}/prd` && (!init?.method || init.method === 'GET')) {
        if (holdPrdLoad) return new Promise<Response>((resolve) => holdPrdLoad?.(resolve))
        return Promise.resolve(
          new Response(JSON.stringify({ content: currentContent, contentSha256: currentContentSha256 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      }

      if (url === `/api/files/${encodeURIComponent(TEST.ticketId)}/prd` && init?.method === 'PUT') {
        if (holdPrdSave) return new Promise<Response>((resolve) => holdPrdSave?.(resolve))
        const body = JSON.parse(String(init.body)) as { content?: string; document?: ReturnType<typeof makePrdDocument> }
        currentContent = body.document ? buildPrdDocumentYaml(body.document) : body.content ?? currentContent
        currentContentSha256 = SAVED_CONTENT_HASH
        return Promise.resolve(
          new Response(JSON.stringify({ content: currentContent, contentSha256: currentContentSha256 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      }

      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/ui-state` && init?.method === 'PUT') {
        return Promise.resolve(new Response(JSON.stringify({ success: true, conflict: false, updatedAt: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }))
      }

      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/approve-prd` && init?.method === 'POST') {
        return Promise.resolve(
          new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      }

      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/coverage/fix-gaps` && init?.method === 'POST') {
        if (coverageFixRequestHandler) return coverageFixRequestHandler()
        return Promise.resolve(
          new Response(JSON.stringify({ result: { status: 'gaps', remainingGaps: [] } }), {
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

  it('keeps an initial PRD read loading while the query is paused offline', () => {
    onlineManager.setOnline(false)
    const view = renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    expect(screen.getByText('Fetching the latest PRD artifact.')).toBeInTheDocument()
    expect(screen.queryByText('No PRD artifact available yet.')).not.toBeInTheDocument()
    view.unmount()
  })

  it('renders the dedicated PRD approval view and focuses PRD anchors on demand', async () => {
    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    await waitFor(() => {
      expect(document.getElementById('prd-product')).not.toBeNull()
    })

    expect(screen.queryByRole('button', { name: /Interview Summary/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Foundation Answers/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Structure Answers/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Full Answers/i })).not.toBeInTheDocument()
  })

  it('keeps a restored dirty YAML draft tied to its original content hash', async () => {
    const originalRaw = currentContent
    currentContent = originalRaw.replace('Test problem statement.', 'Remote changed statement.')
    currentContentSha256 = SAVED_CONTENT_HASH
    persistedUiStateData = {
      isEditMode: true,
      editTab: 'yaml',
      yamlDraft: originalRaw.replace('Test problem statement.', 'Local edit based on A.'),
      contentSha256: INITIAL_CONTENT_HASH,
    }

    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)
    await screen.findByLabelText('YAML editor')

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      const call = vi.mocked(fetch).mock.calls.find((entry) => entry[1]?.method === 'PUT')
      expect(call).toBeDefined()
      expect(JSON.parse(String(call?.[1]?.body)).expectedContentSha256).toBe(INITIAL_CONTENT_HASH)
    })
  })

  it('shows a failed unmount flush in the real approval editor', async () => {
    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)
    await screen.findByText('Test problem statement.')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await screen.findByLabelText('structured-prd-editor')

    act(() => {
      window.dispatchEvent(new CustomEvent('looptroop:ui-state-flush-error', {
        detail: {
          ticketId: TEST.ticketId,
          scope: 'approval_prd',
          message: 'The latest draft could not be saved while leaving the ticket.',
        },
      }))
    })

    await waitFor(() => expect(screen.getByText(/Autosave failed/)).toBeInTheDocument())
  })

  it('restores a failed retained flush as recoverable dirty state', async () => {
    persistedUiStateMeta = { flushFailed: true }
    persistedUiStateData = {
      isEditMode: true,
      editTab: 'yaml',
      yamlDraft: currentContent.replace('Test problem statement.', 'Retained after leaving.'),
      contentSha256: INITIAL_CONTENT_HASH,
    }

    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)
    await screen.findByLabelText('YAML editor')

    await waitFor(() => expect(screen.getByText(/Autosave failed/)).toBeInTheDocument())
    expect(mockSaveUiState).not.toHaveBeenCalled()
  })

  it('restores a failed retained draft after the PRD artifact finishes loading', async () => {
    persistedUiStateMeta = { flushFailed: true }
    persistedUiStateData = {
      isEditMode: true,
      editTab: 'yaml',
      yamlDraft: currentContent.replace('Test problem statement.', 'Retained while the artifact loads.'),
      contentSha256: INITIAL_CONTENT_HASH,
    }
    let releasePrdLoad!: (response: Response) => void
    holdPrdLoad = (resolve) => { releasePrdLoad = resolve }

    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)
    await waitFor(() => expect(releasePrdLoad).toBeDefined())
    expect(screen.queryByLabelText('YAML editor')).not.toBeInTheDocument()

    holdPrdLoad = null
    releasePrdLoad(new Response(JSON.stringify({ content: currentContent, contentSha256: INITIAL_CONTENT_HASH }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const editor = await screen.findByLabelText<HTMLTextAreaElement>('YAML editor')
    expect(editor.value).toContain('Retained while the artifact loads.')
    await waitFor(() => expect(screen.getByText(/Autosave failed/)).toBeInTheDocument())
    expect(mockSaveUiState).not.toHaveBeenCalled()
  })

  it('keeps later PRD YAML edits visible when the earlier save resolves', async () => {
    persistedUiStateData = {
      isEditMode: true,
      editTab: 'yaml',
      yamlDraft: currentContent.replace('Test problem statement.', 'First local text.'),
      contentSha256: INITIAL_CONTENT_HASH,
    }
    let release: ((response: Response) => void) | undefined
    holdPrdSave = (resolve) => { release = resolve }

    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)
    const editor = await screen.findByLabelText('YAML editor')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(release).toBeDefined())

    const later = currentContent.replace('Test problem statement.', 'Later local text.')
    fireEvent.change(editor, { target: { value: later } })
    release?.(new Response(JSON.stringify({ content: currentContent, contentSha256: SAVED_CONTENT_HASH }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>('YAML editor').value).toContain('Later local text.'))
  })

  it('keeps typed text through an autosave conflict and autosaves again after Save', async () => {
    persistedUiStateData = { isEditMode: true, editTab: 'yaml', yamlDraft: currentContent, contentSha256: INITIAL_CONTENT_HASH }
    mockSaveUiState.mockResolvedValueOnce({ conflict: true, revision: 2 }).mockResolvedValue({ conflict: false })
    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)
    const editor = await screen.findByLabelText('YAML editor')
    const typed = currentContent.replace('Test problem statement.', 'Typed here.')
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

  it('approves the PRD on screen after a refresh brought a newer one', async () => {
    const queryClient = createTestQueryClient()
    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />, { queryClient })
    await screen.findByText('Test problem statement.')

    currentContent = currentContent.replace('Test problem statement.', 'Rewritten problem statement.')
    currentContentSha256 = SAVED_CONTENT_HASH
    await act(async () => { await queryClient.refetchQueries({ queryKey: ['artifact', TEST.ticketId, 'prd'] }) })
    await screen.findByText('Rewritten problem statement.')

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => {
      const call = vi.mocked(fetch).mock.calls.find((entry) => String(entry[0]).endsWith('/approve-prd'))
      expect(JSON.parse(String(call?.[1]?.body)).expectedContentSha256).toBe(SAVED_CONTENT_HASH)
    })
  })

  it('shows the winning model full answers artifact as a compact read-only chip', async () => {
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [
        {
          id: 910,
          ticketId: TEST.ticketId,
          phase: 'DRAFTING_PRD',
          phaseAttempt: 1,
          artifactType: 'prd_full_answers',
          filePath: null,
          createdAt: '2026-04-03T14:21:00.000Z',
          updatedAt: '2026-04-03T14:21:00.000Z',
          content: JSON.stringify({
            drafts: [
              {
                memberId: 'openai/gpt-5.2',
                outcome: 'completed',
                content: [
                  'schema_version: 1',
                  `ticket_id: "${TEST.externalId}"`,
                  'artifact: "interview"',
                  'status: "draft"',
                  'generated_by:',
                  '  winner_model: "openai/gpt-5.2"',
                  '  generated_at: "2026-04-03T14:20:00.000Z"',
                  'questions:',
                  '  - id: "Q01"',
                  '    phase: "Foundation"',
                  '    prompt: "Which user-owned constraint matters?"',
                  '    source: "compiled"',
                  '    follow_up_round: null',
                  '    answer_type: "free_text"',
                  '    options: []',
                  '    answer:',
                  '      skipped: false',
                  '      selected_option_ids: []',
                  '      free_text: "User selected strict validation."',
                  '      answered_by: "user"',
                  '      answered_at: "2026-04-03T14:19:00.000Z"',
                  '  - id: "Q02"',
                  '    phase: "Foundation"',
                  '    prompt: "Which fallback path should the PRD assume?"',
                  '    source: "compiled"',
                  '    follow_up_round: null',
                  '    answer_type: "free_text"',
                  '    options: []',
                  '    answer:',
                  '      skipped: false',
                  '      selected_option_ids: []',
                  '      free_text: "Use the archive fallback path."',
                  '      answered_by: "ai_skip"',
                  '      answered_at: "2026-04-03T14:20:00.000Z"',
                  'follow_up_rounds: []',
                  'summary:',
                  '  goals: []',
                  '  constraints: []',
                  '  non_goals: []',
                  '  final_free_form_answer: ""',
                  'approval:',
                  '  approved_by: ""',
                  '  approved_at: ""',
                ].join('\n'),
                questionCount: 2,
              },
            ],
            memberOutcomes: {
              'openai/gpt-5.2': 'completed',
            },
          }),
        },
        {
          id: 911,
          ticketId: TEST.ticketId,
          phase: 'REFINING_PRD',
          phaseAttempt: 1,
          artifactType: 'prd_winner',
          filePath: null,
          createdAt: '2026-04-03T14:22:00.000Z',
          updatedAt: '2026-04-03T14:22:00.000Z',
          content: JSON.stringify({ winnerId: 'openai/gpt-5.2' }),
        },
      ],
      isLoading: false,
    })

    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    await waitFor(() => {
      expect(screen.getByText('Test problem statement.')).toBeInTheDocument()
    })

    const chip = screen.getByRole('button', { name: /Full Answers/i })
    expect(chip).toHaveTextContent('2')

    fireEvent.click(chip)

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveClass('flex', 'flex-col', 'overflow-y-auto', 'overflow-x-hidden', 'max-h-[min(80vh,calc(100dvh-2rem))]')
    expect(dialog.querySelector('h2')?.parentElement).toHaveClass('shrink-0')
    expect(dialog.querySelector('.min-h-24.flex-1.overflow-auto')).not.toBeNull()
    expect(screen.getByText('Produced by')).toBeInTheDocument()
    expect(screen.getByText('openai/gpt-5.2')).toBeInTheDocument()
    expect(screen.getByText('Which user-owned constraint matters?')).toBeInTheDocument()
    expect(screen.getByText('User selected strict validation.')).toBeInTheDocument()
    expect(screen.getByText('Which fallback path should the PRD assume?')).toBeInTheDocument()
    expect(screen.getByText('Use the archive fallback path.')).toBeInTheDocument()
    expect(screen.getByText(/Answered automatically by AI in Drafting specs status/i)).toBeInTheDocument()
  })

  it('lets approval summary sections collapse and re-open', async () => {
    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    await waitFor(() => {
      expect(screen.getByText('Test problem statement.')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Product/i }))
    expect(screen.queryByText('Test problem statement.')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Product/i }))
    expect(screen.getByText('Test problem statement.')).toBeInTheDocument()
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
  })

  it('defaults to structured editing, saves through the PRD route, and approves through approve-prd', async () => {
    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    await waitFor(() => {
      expect(screen.getByText('Test problem statement.')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    await waitFor(() => {
      expect(screen.getByLabelText('structured-prd-editor')).toBeInTheDocument()
    })
    expect(screen.getByText(/Draft autosave on/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('structured-prd-editor'), {
      target: { value: 'Updated problem statement.' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        `/api/files/${encodeURIComponent(TEST.ticketId)}/prd`,
        expect.objectContaining({ method: 'PUT' }),
      )
    })

    await waitFor(() => {
      expect(screen.getByText('Updated problem statement.')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        `/api/tickets/${encodeURIComponent(TEST.ticketId)}/approve-prd`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ expectedContentSha256: SAVED_CONTENT_HASH }),
        }),
      )
    })
  })

  it('shows a cascade warning before editing when beads work has already started', async () => {
    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'DRAFTING_BEADS' })} />)

    await waitFor(() => {
      expect(screen.getByText('Test problem statement.')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    expect(screen.getByText('Cascading Edit Warning')).toBeInTheDocument()
    expect(screen.getByText('Saving this PRD edit will restart Beads/blueprint planning from the edited PRD. Previous Beads versions will be archived and remain available read-only.')).toBeInTheDocument()
    expect(screen.queryByLabelText('structured-prd-editor')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Proceed with Edit' }))

    await waitFor(() => {
      expect(screen.getByLabelText('structured-prd-editor')).toBeInTheDocument()
    })
  })

  it('confirms before discarding dirty structured edits when switching to YAML', async () => {
    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    await waitFor(() => {
      expect(screen.getByText('Test problem statement.')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    await screen.findByLabelText('structured-prd-editor')

    fireEvent.change(screen.getByLabelText('structured-prd-editor'), {
      target: { value: 'Unsaved PRD draft.' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'YAML' }))

    expect(screen.getByText('Discard unsaved PRD edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' }))

    const yamlEditor = await screen.findByLabelText('YAML editor')
    expect(yamlEditor).toHaveValue(buildPrdDocumentYaml(makePrdDocument()))
    expect(screen.queryByDisplayValue('Unsaved PRD draft.')).not.toBeInTheDocument()
  })

  it('shows unresolved PRD coverage gaps as a collapsible warning during approval', async () => {
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [
        buildPrdCoverageArtifact({
          status: 'gaps',
          summary: 'Coverage gaps remain after the final PRD audit.',
          finalCandidateVersion: 3,
          hasRemainingGaps: true,
          remainingGaps: [
            'Missing explicit approval guidance when coverage reaches the retry cap.',
          ],
          auditNotes: 'status: gaps\ngaps:\n  - Missing explicit approval guidance when coverage reaches the retry cap.',
        }),
      ],
      isLoading: false,
    })

    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    await waitFor(() => {
      expect(screen.getByText('Test problem statement.')).toBeInTheDocument()
    })

    const warningToggle = screen.getByRole('button', { name: /Coverage Warning/i })
    expect(warningToggle).toBeInTheDocument()
    expect(warningToggle.closest('.overflow-auto')).not.toBeNull()
    expect(screen.queryByText('Remaining Gaps')).not.toBeInTheDocument()

    fireEvent.click(warningToggle)

    expect(screen.getByText('Coverage gaps remain after the final PRD audit.')).toBeInTheDocument()
    expect(screen.getByText('PRD Candidate v3')).toBeInTheDocument()
    expect(screen.getByText('Missing explicit approval guidance when coverage reaches the retry cap.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Fix gaps with AI' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve with gaps' })).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Fix gaps with AI' }))

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        `/api/tickets/${encodeURIComponent(TEST.ticketId)}/coverage/fix-gaps`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ domain: 'prd' }),
        }),
      )
    })
  })

  it('waits for PRD coverage refresh before approval, then uses its latest gaps', async () => {
    const refetch = vi.fn(async () => undefined)
    const coverageArtifact = buildPrdCoverageArtifact({
      status: 'gaps',
      summary: 'The loaded PRD report still has a coverage gap.',
      finalCandidateVersion: 4,
      hasRemainingGaps: true,
      remainingGaps: ['State how the fallback path is tested.'],
    })
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: undefined,
      isLoading: true,
      isFetching: true,
      isError: false,
      refetch,
    })

    const ticket = makeTicket({ status: 'WAITING_PRD_APPROVAL' })
    const view = renderWithProviders(<PrdApprovalPane ticket={ticket} />)

    expect(await screen.findByText('Checking PRD coverage before approval…')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled())
    await waitFor(() => expect(screen.getByRole('button', { name: /^Approve$/ })).toBeDisabled())

    const previousCleanReport = buildPrdCoverageArtifact({ status: 'clean', finalCandidateVersion: 3, hasRemainingGaps: false, remainingGaps: [] })
    mockUseTicketArtifacts.mockReturnValue({ artifacts: [previousCleanReport], isLoading: false, isFetching: false, isError: false, refetch })
    view.rerender(<PrdApprovalPane ticket={ticket} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Approve$/ })).toBeEnabled())

    mockUseTicketArtifacts.mockReturnValue({ artifacts: [previousCleanReport], isLoading: false, isFetching: true, isError: false, refetch })
    view.rerender(<PrdApprovalPane ticket={ticket} />)
    expect(await screen.findByText('Checking PRD coverage before approval…')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Approve$/ })).toBeDisabled())

    mockUseTicketArtifacts.mockReturnValue({ artifacts: [coverageArtifact], isLoading: false, isFetching: false, isError: false, refetch })
    view.rerender(<PrdApprovalPane ticket={ticket} />)

    fireEvent.click(await screen.findByRole('button', { name: /Coverage Warning/i }))
    expect(await screen.findByText('The loaded PRD report still has a coverage gap.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve with gaps' })).toBeEnabled())
    expect(screen.queryByText('Checking PRD coverage before approval…')).not.toBeInTheDocument()
  })

  it('keeps cached PRD coverage gaps when refreshing the report fails', async () => {
    const refetch = vi.fn(async () => undefined)
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [buildPrdCoverageArtifact({
        status: 'gaps',
        summary: 'Cached PRD coverage still has a gap.',
        finalCandidateVersion: 2,
        hasRemainingGaps: true,
        remainingGaps: ['Add the missing fallback check.'],
      })],
      isLoading: false,
      isError: true,
      error: new Error('Coverage refresh unavailable.'),
      refetch,
    })

    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    expect(await screen.findByText('The last coverage result is still shown, but its refresh failed, so approval stays blocked.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve with gaps' })).toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: /Coverage Warning/i }))
    expect(screen.getByText('Cached PRD coverage still has a gap.')).toBeInTheDocument()
  })

  it('disables approval during extra fixes, refreshes gaps, and removes the warning when clean', async () => {
    let coverageArtifacts: TicketArtifact[] = [
      buildPrdCoverageArtifact({
        status: 'gaps',
        summary: 'Coverage gaps remain after the final PRD audit.',
        finalCandidateVersion: 3,
        hasRemainingGaps: true,
        remainingGaps: ['Initial approval gap.'],
      }),
    ]
    mockUseTicketArtifacts.mockImplementation(() => ({ artifacts: coverageArtifacts, isLoading: false }))

    let resolveFirstFix!: (response: Response) => void
    let fixCalls = 0
    coverageFixRequestHandler = () => {
      fixCalls += 1
      if (fixCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstFix = resolve
        })
      }

      coverageArtifacts = [
        buildPrdCoverageArtifact({
          status: 'clean',
          summary: 'No remaining coverage gaps found in PRD Candidate v4.',
          finalCandidateVersion: 4,
          hasRemainingGaps: false,
          remainingGaps: [],
          transitions: [
            {
              source: 'ai_fix_button',
              extraFixNumber: 1,
              summary: 'Extra Fix 1 revised PRD Candidate v3 into PRD Candidate v4; 1 gap remains.',
            },
            {
              source: 'ai_fix_button',
              extraFixNumber: 2,
              summary: 'Extra Fix 2 revised PRD Candidate v4 into PRD Candidate v4 and cleared all coverage gaps.',
              noChange: true,
            },
          ],
        }),
      ]
      return Promise.resolve(
        new Response(JSON.stringify({ result: { status: 'clean', remainingGaps: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    }

    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    await waitFor(() => {
      expect(screen.getByText('Test problem statement.')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Coverage Warning/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Fix gaps with AI' }))

    expect(screen.getByRole('button', { name: 'Fixing gaps...' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Approve with gaps' })).toBeDisabled()

    coverageArtifacts = [
      buildPrdCoverageArtifact({
        status: 'gaps',
        summary: 'PRD Candidate v4 still has 1 gap.',
        finalCandidateVersion: 4,
        hasRemainingGaps: true,
        remainingGaps: ['Remaining approval gap after Extra Fix 1.'],
        latestExtraFixSummary: 'Extra Fix 1 revised PRD Candidate v3 into PRD Candidate v4; 1 gap remains.',
        transitions: [
          {
            fromVersion: 3,
            toVersion: 4,
            source: 'ai_fix_button',
            extraFixNumber: 1,
            summary: 'Extra Fix 1 revised PRD Candidate v3 into PRD Candidate v4; 1 gap remains.',
            gaps: ['Initial approval gap.'],
            auditNotes: 'status: gaps',
            fromContent: currentContent,
            toContent: currentContent,
            gapResolutions: [],
            resolutionNotes: [],
          },
        ],
      }),
    ]
    resolveFirstFix(
      new Response(JSON.stringify({ result: { status: 'gaps', remainingGaps: ['Remaining approval gap after Extra Fix 1.'] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    await waitFor(() => {
      expect(screen.getByText('Remaining approval gap after Extra Fix 1.')).toBeInTheDocument()
    })
    expect(screen.getByText('Extra Fix 1 revised PRD Candidate v3 into PRD Candidate v4; 1 gap remains.')).toBeInTheDocument()
    expect(screen.getByText('1 extra fix attempted')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Fix remaining gaps with AI' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve with gaps' })).not.toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Fix remaining gaps with AI' }))

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Coverage Warning/i })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Approve' })).not.toBeDisabled()
    expect(fixCalls).toBe(2)
    expect(mockClearTicketArtifactsCache).toHaveBeenCalledWith(
      expect.anything(),
      TEST.ticketId,
    )
  })

  it('will not approve while the coverage answer is unknown', async () => {
    // Coverage gaps live in the artifacts, so a failed artifact request makes
    // the warning absent — which reads exactly like "no gaps".
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: undefined,
      isLoading: false,
      isError: true,
      error: new Error('Failed to load ticket artifacts (HTTP 503: busy)'),
      refetch: vi.fn(),
    })

    renderWithProviders(<PrdApprovalPane ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} />)

    expect(await screen.findByText('Coverage could not be checked, so this PRD cannot be approved yet.')).toBeInTheDocument()
    // The PRD itself has to have loaded, or the button is disabled for that
    // reason instead and this proves nothing.
    await waitFor(() => expect(document.getElementById('prd-product')).not.toBeNull())
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled()
  })
})
