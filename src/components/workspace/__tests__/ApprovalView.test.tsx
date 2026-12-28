import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { onlineManager } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ticket } from '@/hooks/useTickets'
import type { InterviewDocument } from '@shared/interviewArtifact'
import { DRAFT_AUTOSAVE_DEBOUNCE_MS } from '@/lib/constants'
import { makeTicket, TEST } from '@/test/factories'
import { createJsonResponse, createTestQueryClient, renderWithProviders } from '@/test/renderHelpers'
import { ApprovalView } from '../ApprovalView'

const mockUseInterviewQuestions = vi.fn()
const mockUseTicketUIState = vi.fn()
const mockSaveUiState = vi.fn()
const mockClearTicketArtifactsCache = vi.fn()
const mockUseTicketArtifacts = vi.fn()

vi.mock('@/hooks/useTickets', async () => {
  const actual = await vi.importActual<typeof import('@/hooks/useTickets')>('@/hooks/useTickets')
  return {
    ...actual,
    useInterviewQuestions: (...args: unknown[]) => mockUseInterviewQuestions(...args),
    useTicketUIState: (...args: unknown[]) => mockUseTicketUIState(...args),
    useSaveTicketUIState: () => ({ mutate: mockSaveUiState, mutateAsync: mockSaveUiState }),
  }
})

vi.mock('@/hooks/useTicketArtifacts', () => ({
  clearTicketArtifactsCache: (...args: unknown[]) => mockClearTicketArtifactsCache(...args),
  useTicketArtifacts: (...args: unknown[]) => mockUseTicketArtifacts(...args),
}))

vi.mock('../PhaseArtifactsPanel', () => ({
  PhaseArtifactsPanel: ({ prefixElement }: { prefixElement?: React.ReactNode }) => (
    <div data-testid="phase-artifacts-panel">{prefixElement}</div>
  ),
}))

vi.mock('../PrdApprovalPane', () => ({
  PrdApprovalPane: ({ ticket }: { ticket: Ticket }) => <div data-testid="prd-approval-pane">{ticket.id}</div>,
}))

vi.mock('../ExecutionSetupPlanApprovalPane', () => ({
  ExecutionSetupPlanApprovalPane: ({
    ticket,
    logPhaseAttempt,
    logMode,
  }: {
    ticket: Ticket
    logPhaseAttempt?: number
    logMode?: string
  }) => (
    <div
      data-testid="execution-setup-plan-approval-pane"
      data-phase-attempt={logPhaseAttempt ?? 'active'}
      data-log-mode={logMode ?? 'live'}
    >
      {ticket.id}
    </div>
  ),
}))

vi.mock('../PhaseLogPanel', () => ({
  PhaseLogPanel: () => <div data-testid="phase-log-panel" />,
}))

vi.mock('../VerticalResizeHandle', () => ({
  VerticalResizeHandle: () => <div data-testid="resize-handle" />,
}))

vi.mock('../CollapsiblePhaseLogSection', () => ({
  CollapsiblePhaseLogSection: ({
    phaseAttempt,
    logMode,
  }: {
    phaseAttempt?: number
    logMode?: string
  }) => (
    <div
      data-testid="collapsible-log-section"
      data-phase-attempt={phaseAttempt ?? 'active'}
      data-log-mode={logMode ?? 'live'}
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

/**
 * The beads approval pane reads `/beads/raw`: the file as stored, the records
 * that parsed, and the lines that did not. Rebuilding the file from the records
 * is what the route stopped doing, so the fixture keeps them separate too.
 */
function createBeadsRawResponse(
  items: unknown[],
  options: {
    content?: string
    malformedLines?: number[]
    unrepresentableLines?: number[]
    contentSha256?: string
  } = {},
) {
  const content = options.content ?? (items.length > 0 ? `${items.map((item) => JSON.stringify(item)).join('\n')}\n` : '')
  return Promise.resolve(new Response(
    JSON.stringify({
      content,
      items,
      malformedLines: options.malformedLines ?? [],
      unrepresentableLines: options.unrepresentableLines ?? [],
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'X-Content-Sha256': options.contentSha256 ?? 'sha-for-tests',
      },
    },
  ))
}

function createBeadsSaveResponse(
  beads: unknown[],
  options: { rawContent?: string; contentSha256?: string } = {},
) {
  const rawContent = options.rawContent ?? (beads.length > 0
    ? `${beads.map((item) => JSON.stringify(item)).join('\n')}\n`
    : '')
  const contentSha256 = options.contentSha256 ?? 'saved-hash'
  return Promise.resolve(new Response(
    JSON.stringify({
      success: true,
      beads,
      rawContent,
      contentSha256,
      malformedLines: [],
      unrepresentableLines: [],
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'X-Content-Sha256': contentSha256,
      },
    },
  ))
}

function createBeadsSaveResponseFromRequest(init?: RequestInit) {
  const body = JSON.parse(String(init?.body ?? '{}')) as { beads?: unknown[] }
  return createBeadsSaveResponse(Array.isArray(body.beads) ? body.beads : [])
}

function renderApprovalView(ticket: Ticket, artifactType: 'interview' | 'prd' | 'beads' | 'execution_setup_plan' = 'interview') {
  return renderWithProviders(<ApprovalView ticket={ticket} artifactType={artifactType} />)
}

function buildInterviewDocument(answer: string): InterviewDocument {
  return {
    schema_version: 1,
    ticket_id: TEST.externalId,
    artifact: 'interview',
    status: 'draft',
    generated_by: {
      winner_model: 'openai/gpt-5',
      generated_at: '2026-03-17T10:00:00.000Z',
      canonicalization: 'server_normalized',
    },
    questions: [
      {
        id: 'Q01',
        phase: 'Foundation',
        prompt: 'What outcome matters most?',
        source: 'compiled',
        follow_up_round: null,
        answer_type: 'free_text',
        options: [],
        answer: {
          skipped: false,
          selected_option_ids: [],
          free_text: answer,
          answered_by: 'user',
          answered_at: '2026-03-17T10:05:00.000Z', skip_reason: null,
        },
      },
    ],
    follow_up_rounds: [],
    summary: {
      goals: ['Protect imports'],
      constraints: ['No duplicate records'],
      non_goals: ['Bulk reprocessing'],
      final_free_form_answer: '',
    },
    approval: {
      approved_by: '',
      approved_at: '',
    },
  }
}

function buildInterviewYaml(answer: string): string {
  return [
    'schema_version: 1',
    `ticket_id: ${TEST.externalId}`,
    'artifact: interview',
    'status: draft',
    'generated_by:',
    '  winner_model: openai/gpt-5',
    '  generated_at: 2026-03-17T10:00:00.000Z',
    'questions:',
    '  - id: Q01',
    '    phase: Foundation',
    '    prompt: What outcome matters most?',
    '    source: compiled',
    '    follow_up_round: null',
    '    answer_type: free_text',
    '    options: []',
    '    answer:',
    '      skipped: false',
    '      selected_option_ids: []',
    `      free_text: ${JSON.stringify(answer)}`,
    '      answered_by: user',
    '      answered_at: 2026-03-17T10:05:00.000Z',
    'follow_up_rounds: []',
    'summary:',
    '  goals: [Protect imports]',
    '  constraints: [No duplicate records]',
    '  non_goals: [Bulk reprocessing]',
    '  final_free_form_answer: ""',
    'approval:',
    '  approved_by: ""',
    '  approved_at: ""',
  ].join('\n')
}

function buildInterviewPayload(answer: string) {
  return {
    winnerId: 'openai/gpt-5',
    raw: buildInterviewYaml(answer),
    document: buildInterviewDocument(answer),
    session: null,
    questions: [],
  }
}

function buildSkippedInterviewPayload() {
  const document = buildInterviewDocument('')
  document.questions = [{
    ...document.questions[0]!,
    answer: {
      skipped: true,
      selected_option_ids: [],
      free_text: '',
      answered_by: 'ai_skip',
      answered_at: '', skip_reason: null,
    },
  }]

  return {
    winnerId: 'openai/gpt-5',
    raw: [
      'schema_version: 1',
      `ticket_id: ${TEST.externalId}`,
      'artifact: interview',
      'status: draft',
      'generated_by:',
      '  winner_model: openai/gpt-5',
      '  generated_at: 2026-03-17T10:00:00.000Z',
      'questions:',
      '  - id: Q01',
      '    phase: Foundation',
      '    prompt: What outcome matters most?',
      '    source: compiled',
      '    follow_up_round: null',
      '    answer_type: free_text',
      '    options: []',
      '    answer:',
      '      skipped: true',
      '      selected_option_ids: []',
      '      free_text: ""',
      '      answered_by: ai_skip',
      '      answered_at: ""',
      'follow_up_rounds: []',
      'summary:',
      '  goals: [Protect imports]',
      '  constraints: [No duplicate records]',
      '  non_goals: [Bulk reprocessing]',
      '  final_free_form_answer: ""',
      'approval:',
      '  approved_by: ""',
      '  approved_at: ""',
    ].join('\n'),
    document,
    session: null,
    questions: [],
  }
}

const READ_ONLY_ARTIFACT_CASES = [
  {
    artifactType: 'interview',
    phase: 'WAITING_INTERVIEW_APPROVAL',
    marker: 'Loaded interview answer.',
    emptyLabel: 'No interview artifact available.',
  },
  {
    artifactType: 'prd',
    phase: 'WAITING_PRD_APPROVAL',
    marker: 'Loaded PRD content.',
    emptyLabel: 'No PRD artifact available.',
  },
  {
    artifactType: 'beads',
    phase: 'WAITING_BEADS_APPROVAL',
    marker: 'Loaded beads content.',
    emptyLabel: 'No beads artifact available.',
  },
] as const

function readOnlyContentResponse(artifactType: typeof READ_ONLY_ARTIFACT_CASES[number]['artifactType'], marker?: string) {
  if (artifactType === 'prd') return createJsonResponse({ content: marker ?? '' })
  if (artifactType === 'beads') {
    return createJsonResponse(marker ? [{ id: 'loaded-bead', title: marker, status: 'pending' }] : [])
  }
  return createJsonResponse(marker ? buildInterviewPayload(marker) : {
    winnerId: null,
    raw: '',
    document: null,
    session: null,
    questions: [],
  })
}

function readOnlyEndpoint(artifactType: typeof READ_ONLY_ARTIFACT_CASES[number]['artifactType']) {
  return artifactType === 'prd'
    ? `/api/files/${encodeURIComponent(TEST.ticketId)}/prd`
    : `/api/tickets/${encodeURIComponent(TEST.ticketId)}/${artifactType}`
}

async function expectReadOnlyContent(artifactType: typeof READ_ONLY_ARTIFACT_CASES[number]['artifactType'], marker: string) {
  if (artifactType === 'interview') {
    await screen.findByText('Foundation')
    const foundations = screen.getAllByText('Foundation')
    fireEvent.click(foundations[foundations.length - 1]!.closest('button')!)
  }
  expect(await screen.findByText(marker)).toBeInTheDocument()
}

describe('Interview approval UI', () => {
  let interviewPayload = buildInterviewPayload('Protect the import pipeline.')

  function openFoundationSection() {
    const foundationLabels = screen.getAllByText('Foundation')
    fireEvent.click(foundationLabels[foundationLabels.length - 1]!.closest('button')!)
  }

  function clickHeaderEditButton() {
    fireEvent.click(screen.getAllByRole('button', { name: /^Edit$/ })[0]!)
  }

  beforeEach(() => {
    interviewPayload = buildInterviewPayload('Protect the import pipeline.')
    mockUseInterviewQuestions.mockImplementation(() => ({
      data: interviewPayload,
      isLoading: false,
    }))
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: { scope: 'approval_interview', exists: false, data: null, updatedAt: null },
    })
    mockSaveUiState.mockReset()
    mockClearTicketArtifactsCache.mockReset()
    mockUseTicketArtifacts.mockReset()
    mockUseTicketArtifacts.mockReturnValue({ artifacts: [], isLoading: false })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('opens edit mode on the friendly Answers tab and saves answer-only edits', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) {
        return createJsonResponse([])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/interview-answers` && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as {
          questions: Array<{ id: string; answer: { free_text: string } }>
        }
        const nextAnswer = body.questions.find((question) => question.id === 'Q01')?.answer.free_text ?? ''
        interviewPayload = buildInterviewPayload(nextAnswer)
        return createJsonResponse({ success: true, ...interviewPayload })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_INTERVIEW_APPROVAL' }))

    openFoundationSection()
    expect(screen.getByText('Protect the import pipeline.')).toBeInTheDocument()

    clickHeaderEditButton()

    expect(screen.getByText('Answer-only editor')).toBeInTheDocument()
    expect(screen.getByText(/Draft autosave on/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(screen.queryByLabelText('YAML editor')).not.toBeInTheDocument()
    openFoundationSection()
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Update the recorded answer.')).toBeInTheDocument()
    })

    fireEvent.change(screen.getByPlaceholderText('Update the recorded answer.'), {
      target: { value: 'Protect the import pipeline and keep logs reversible.' },
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        `/api/tickets/${encodeURIComponent(TEST.ticketId)}/interview-answers`,
        expect.objectContaining({ method: 'PUT' }),
      )
    })
    expect(mockClearTicketArtifactsCache).toHaveBeenCalledWith(
      expect.anything(),
      TEST.ticketId,
    )
  }, 30_000)

  it('strips selected option IDs from skipped answer drafts before saving', async () => {
    let submittedBody: { questions: Array<{ id: string; answer: { skipped: boolean; selected_option_ids: string[]; free_text: string } }> } | null = null
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_interview',
        exists: true,
        updatedAt: '2026-03-17T10:20:00.000Z',
        data: {
          isEditMode: true,
          editTab: 'answers',
          answerDrafts: {
            Q01: {
              skipped: true,
              selected_option_ids: ['stale-choice'],
              free_text: 'stale notes',
            },
          },
        },
      },
    })

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) {
        return createJsonResponse([])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/interview-answers` && init?.method === 'PUT') {
        submittedBody = JSON.parse(String(init.body)) as typeof submittedBody
        return createJsonResponse({ success: true, ...interviewPayload })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_INTERVIEW_APPROVAL' }))

    await waitFor(() => {
      expect(screen.getByText('Answer-only editor')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(submittedBody?.questions[0]).toEqual({
        id: 'Q01',
        answer: {
          skip_reason: null,
          skipped: true,
          selected_option_ids: [],
          free_text: '',
        },
      })
    })
  })

  it('explains skipped answers using the actual PRD drafting behavior', async () => {
    interviewPayload = buildSkippedInterviewPayload()

    renderApprovalView(makeTicket({ status: 'WAITING_INTERVIEW_APPROVAL' }))

    const notice = screen.getByRole('note')
    expect(notice).toHaveTextContent('Some interview questions were skipped. That is OK')
    expect(notice).toHaveTextContent('PRD drafting will first create per-model Full Answers artifacts')
    expect(notice).toHaveTextContent('fills only those skipped answers using the ticket details, relevant files, and the rest of the interview')
    expect(notice).toHaveTextContent('edit the interview before approving')
    expect(screen.queryByText(/isApproving/)).not.toBeInTheDocument()
  })

  it('routes PRD approvals to the dedicated pane', async () => {
    renderApprovalView(makeTicket({ status: 'WAITING_PRD_APPROVAL' }), 'prd')

    expect(screen.getByTestId('prd-approval-pane')).toBeInTheDocument()
  })

  it('routes execution setup plan approvals to the dedicated pane', async () => {
    renderApprovalView(makeTicket({ status: 'WAITING_EXECUTION_SETUP_APPROVAL' }), 'execution_setup_plan')

    expect(screen.getByTestId('execution-setup-plan-approval-pane')).toBeInTheDocument()
  })

  it('waits for phase history before choosing a read-only approval version', async () => {
    let resolveAttempts!: (response: Response) => void
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) {
        return new Promise<Response>((resolve) => { resolveAttempts = resolve })
      }
      if (url.endsWith('/interview')) return createJsonResponse(buildInterviewPayload('Protect the import pipeline.'))
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderWithProviders(
      <ApprovalView
        ticket={makeTicket({ status: 'WAITING_INTERVIEW_APPROVAL' })}
        artifactType="interview"
        readOnly
      />,
    )

    expect(screen.getByRole('status')).toHaveTextContent('Loading phase version')
    expect(screen.queryByText('Protect the import pipeline.')).not.toBeInTheDocument()

    await act(async () => resolveAttempts(await createJsonResponse([{
      ticketId: TEST.ticketId,
      phase: 'WAITING_INTERVIEW_APPROVAL',
      attemptNumber: 1,
      state: 'active',
      archivedReason: null,
      createdAt: TEST.timestamp,
      archivedAt: null,
    }])))

    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    openFoundationSection()
    expect(await screen.findByText('Protect the import pipeline.')).toBeInTheDocument()
  })

  it('shows the Interview cascade warning copy after PRD and Beads planning have started', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) {
        return createJsonResponse([])
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }))

    clickHeaderEditButton()

    expect(screen.getByText('Cascading Edit Warning')).toBeInTheDocument()
    expect(screen.getByText('Saving this Interview edit will restart PRD/specs planning and Beads planning from the edited Interview. Previous PRD and Beads versions will be archived and remain available read-only.')).toBeInTheDocument()
    expect(screen.queryByText('Answer-only editor')).not.toBeInTheDocument()
  })

  it('defaults the version selector to the active Interview approval version and routes archived versions to read-only history', async () => {
    mockUseTicketArtifacts.mockImplementation((_ticketId: string, options?: { phaseAttempt?: number }) => ({
      artifacts: options?.phaseAttempt === 1
        ? [
          {
            id: 301,
            ticketId: TEST.ticketId,
            phase: 'WAITING_INTERVIEW_APPROVAL',
            artifactType: 'approval_snapshot:interview',
            filePath: null,
            createdAt: TEST.timestamp,
            content: JSON.stringify({ raw: buildInterviewYaml('Archived approved answer.') }),
          },
        ]
        : [],
      isLoading: false,
    }))

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/phases/WAITING_INTERVIEW_APPROVAL/attempts`) {
        return createJsonResponse([
          {
            ticketId: TEST.ticketId,
            phase: 'WAITING_INTERVIEW_APPROVAL',
            attemptNumber: 1,
            state: 'archived',
            archivedReason: 'superseded_by_edit',
            createdAt: TEST.timestamp,
            archivedAt: TEST.timestamp,
          },
          {
            ticketId: TEST.ticketId,
            phase: 'WAITING_INTERVIEW_APPROVAL',
            attemptNumber: 2,
            state: 'active',
            archivedReason: null,
            createdAt: TEST.timestamp,
            archivedAt: null,
          },
        ])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) {
        return createJsonResponse([])
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_INTERVIEW_APPROVAL' }))

    const selector = await screen.findByRole('combobox', { name: /version/i })
    expect(selector).toHaveValue('2')
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByTestId('collapsible-log-section')).toHaveAttribute('data-phase-attempt', '2')
    expect(screen.getByTestId('collapsible-log-section')).toHaveAttribute('data-log-mode', 'live')

    fireEvent.change(selector, { target: { value: '1' } })

    expect(await screen.findByText('This archived attempt is read-only. You can inspect and copy its content, but it can no longer be used by the workflow.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.getByTestId('collapsible-log-section')).toHaveAttribute('data-phase-attempt', '1')
    expect(screen.getByTestId('collapsible-log-section')).toHaveAttribute('data-log-mode', 'snapshot')

    openFoundationSection()
    expect(screen.getByText('Archived approved answer.')).toBeInTheDocument()
    expect(mockUseTicketArtifacts).toHaveBeenCalledWith(TEST.ticketId, expect.objectContaining({ phaseAttempt: 1 }))
  }, 30_000)

  it('lets the interview summary collapse and reopen in approval view', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) {
        return createJsonResponse([])
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_INTERVIEW_APPROVAL' }))

    expect(screen.getByText('Final Free-Form Answer')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Interview Summary/i }))
    expect(screen.queryByText('Final Free-Form Answer')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Interview Summary/i }))
    expect(screen.getByText('Final Free-Form Answer')).toBeInTheDocument()
  })

  it('confirms before switching from dirty answer edits to the YAML tab and resets to the last saved artifact', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) {
        return createJsonResponse([])
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_INTERVIEW_APPROVAL' }))

    clickHeaderEditButton()
    openFoundationSection()
    fireEvent.change(screen.getByPlaceholderText('Update the recorded answer.'), {
      target: { value: 'Unsaved answer draft.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'YAML' }))

    expect(screen.getByText('Discard unsaved interview edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' }))

    const editor = await screen.findByLabelText('YAML editor')
    expect(editor).toHaveValue(buildInterviewYaml('Protect the import pipeline.'))
    expect(screen.queryByDisplayValue('Unsaved answer draft.')).not.toBeInTheDocument()
  }, 30_000)

  it('shows local YAML validation feedback and saves valid YAML edits', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) {
        return createJsonResponse([])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/phases/WAITING_INTERVIEW_APPROVAL/attempts`) {
        return createJsonResponse([{
          ticketId: TEST.ticketId,
          phase: 'WAITING_INTERVIEW_APPROVAL',
          attemptNumber: 1,
          state: 'active',
          archivedReason: null,
          createdAt: TEST.timestamp,
          archivedAt: null,
        }])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/interview` && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { content: string }
        interviewPayload = body.content.includes('Updated from YAML.')
          ? buildInterviewPayload('Updated from YAML.')
          : interviewPayload
        return createJsonResponse({ success: true, ...interviewPayload })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_INTERVIEW_APPROVAL' }))
    fetchSpy.mockClear()

    clickHeaderEditButton()
    fireEvent.click(screen.getByRole('button', { name: 'YAML' }))

    const editor = await screen.findByLabelText('YAML editor')
    fireEvent.change(editor, { target: { value: 'artifact: interview\nquestions: [' } })

    expect(screen.getByText(/unexpected end of the stream|could not be parsed/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(fetchSpy).not.toHaveBeenCalled()

    fireEvent.change(editor, { target: { value: buildInterviewYaml('Updated from YAML.') } })
    expect(screen.getByText(/YAML looks structurally valid/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
    })
    openFoundationSection()
    await waitFor(() => {
      expect(screen.getByText('Updated from YAML.')).toBeInTheDocument()
    })
  }, 30_000)

  it('shows a loading state instead of briefly rendering raw YAML while interview data is refetching', async () => {
    mockUseInterviewQuestions.mockImplementation(() => ({
      data: {
        winnerId: 'openai/gpt-5',
        raw: 'questions:\n  - id: Q01\n    question: Old compiled question',
        document: null,
        session: null,
        questions: [],
      },
      isLoading: false,
      isFetching: true,
    }))

    renderApprovalView(makeTicket({ status: 'WAITING_INTERVIEW_APPROVAL' }))

    expect(screen.getByText('Building the structured approval view.')).toBeInTheDocument()
    expect(screen.queryByText(/schema_version: 1/i)).not.toBeInTheDocument()
  }, 30_000)

  it('uses the shared bead renderer with nested metadata in beads approval view', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse([
          {
            id: 'proj-1-review-approval-metadata',
            title: 'Review approval metadata',
            status: 'pending',
            targetFiles: ['src/components/workspace/ApprovalView.tsx'],
          },
        ])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) {
        return createJsonResponse([])
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(screen.queryByText(/^pending$/i)).not.toBeInTheDocument()

    fireEvent.click((await screen.findByText('Review approval metadata')).closest('button')!)

    expect(screen.getByText('Target Files')).toBeInTheDocument()
    expect(screen.getByText('src/components/workspace/ApprovalView.tsx')).toBeInTheDocument()
    const metadataButton = screen.getByRole('button', { name: /^Metadata$/i })
    expect(metadataButton).toBeInTheDocument()
    expect(screen.queryByText('Issue Type')).not.toBeInTheDocument()

    fireEvent.click(metadataButton)

    expect(screen.getByText('Issue Type')).toBeInTheDocument()
    expect(screen.getByText('Lifecycle')).toBeInTheDocument()
    expect(screen.getByText(/^pending$/i)).toBeInTheDocument()
  }, 30_000)

  it('explains why approval is blocked when a bead has no command or reason', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse([
          { id: 'B-1', title: 'Missing test rationale', status: 'pending', testCommands: [] },
        ], { contentSha256: 'r'.repeat(64) })
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(await screen.findByText(/no planned test command or reason/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Approve$/ })).toBeDisabled()
  }, 30_000)

  it('shows draft autosave status and retains Save in beads edit mode', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_beads',
        exists: true,
        data: { isEditMode: true, editTab: 'structured' },
        updatedAt: TEST.timestamp,
      },
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse([{ id: 'bead-1', title: 'Autosaved bead', status: 'pending' }])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(await screen.findByText(/Draft autosave on/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
  })

  /**
   * The beads pane restored as soon as the beads themselves arrived, without
   * waiting for the UI-state query. `data` is undefined while that query is in
   * flight *and* when there is no draft, so the pane latched on defaults and
   * discarded the draft that landed a moment later — then autosaved those
   * defaults over it.
   *
   * A failed request counts as fetched, so the gate is `isSuccess`: a UI-state
   * request that errored must not latch the pane either.
   */
  it('waits for the beads draft query to succeed before restoring', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: false,
      data: undefined,
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse([{ id: 'bead-1', title: 'Autosaved bead', status: 'pending' }])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const ticket = makeTicket({ status: 'WAITING_BEADS_APPROVAL' })
    const { rerender } = renderApprovalView(ticket, 'beads')

    expect(await screen.findByText('Autosaved bead')).toBeInTheDocument()
    // Not restored, so the autosave stays disarmed and cannot overwrite the
    // draft this pane has not read yet.
    expect(screen.queryByText(/Draft autosave on/)).not.toBeInTheDocument()

    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_beads',
        exists: true,
        data: { isEditMode: true, editTab: 'structured' },
        updatedAt: TEST.timestamp,
      },
    })
    rerender(<ApprovalView ticket={ticket} artifactType="beads" />)

    expect(await screen.findByText(/Draft autosave on/)).toBeInTheDocument()
  })

  it('keeps editing disabled until the artifact hash loads even when optional UI state fails', async () => {
    mockUseTicketUIState.mockReturnValue({ isSuccess: false, isError: true, data: undefined })
    let finishRead!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => { finishRead = resolve })
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) return pending
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })
    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')
    expect(screen.getByRole('button', { name: /^Edit$/ })).toBeDisabled()
    finishRead(await createBeadsRawResponse([{ id: 'one', title: 'Loaded bead', status: 'pending' }]))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Edit$/ })).not.toBeDisabled())
  })

  it('can approve the loaded beads when the optional UI-state request fails', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: false,
      data: undefined,
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse([{
          id: 'bead-1',
          title: 'Ready to approve',
          status: 'pending',
          testCommands: [{ mode: 'process', program: 'npm', args: ['test'], cwd: '.', env: {} }],
        }], { contentSha256: 'current-hash' })
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/approve-beads` && init?.method === 'POST') {
        return createJsonResponse({ success: true })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    await screen.findByText('Ready to approve')
    const approve = await screen.findByRole('button', { name: /^Approve$/ })
    expect(approve).not.toBeDisabled()
    fireEvent.click(approve)

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        `/api/tickets/${encodeURIComponent(TEST.ticketId)}/approve-beads`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ expectedContentSha256: 'current-hash' }),
        }),
      )
    })
  })

  it('shows unresolved beads coverage gaps as a collapsible warning during approval', async () => {
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [
        {
          id: 902,
          ticketId: TEST.ticketId,
          phase: 'WAITING_BEADS_APPROVAL',
          artifactType: 'beads_coverage',
          filePath: null,
          createdAt: '2026-04-03T14:25:00.000Z',
          content: JSON.stringify({
            status: 'gaps',
            summary: 'Coverage gaps remain after the final implementation-plan audit.',
            finalCandidateVersion: 3,
            hasRemainingGaps: true,
            remainingGaps: [
              'Missing a bead that verifies the approval warning behavior when gaps remain.',
            ],
            auditNotes: 'status: gaps\ngaps:\n  - Missing a bead that verifies the approval warning behavior when gaps remain.',
          }),
        },
      ],
      isLoading: false,
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse(
          [{
            id: 'proj-1-coverage-warning',
            title: 'Render coverage warning state',
            testCommands: [],
            testCommandReason: 'Coverage warning is verified manually in the browser.',
          }],
          { contentSha256: 'a'.repeat(64) },
        )
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) {
        return createJsonResponse([])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/coverage/fix-gaps` && init?.method === 'POST') {
        return createJsonResponse({ result: { status: 'gaps', remainingGaps: ['Still missing beads coverage.'] } })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    const warningToggle = await screen.findByRole('button', { name: /Coverage Warning/i })
    expect(warningToggle).toBeInTheDocument()
    expect(warningToggle.closest('.overflow-auto')).not.toBeNull()
    expect(screen.queryByText('Remaining Gaps')).not.toBeInTheDocument()

    fireEvent.click(warningToggle)

    expect(screen.getByText('Coverage gaps remain after the final implementation-plan audit.')).toBeInTheDocument()
    expect(screen.getByText('Implementation Plan v3')).toBeInTheDocument()
    expect(screen.getByText('Missing a bead that verifies the approval warning behavior when gaps remain.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Fix gaps with AI' })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Approve with gaps/i })).not.toBeDisabled()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Fix gaps with AI' }))

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        `/api/tickets/${encodeURIComponent(TEST.ticketId)}/coverage/fix-gaps`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ domain: 'beads' }),
        }),
      )
    })
    // The fetch having been *called* is not the fetch having settled, and the
    // button stays disabled for as long as the request is in flight. Asserting
    // synchronously here reads whichever render happens to be current.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Approve with gaps/i })).not.toBeDisabled()
    })
  }, 30_000)
})

describe('Read-only approval attempts', () => {
  beforeEach(() => {
    mockUseInterviewQuestions.mockReset()
    mockUseInterviewQuestions.mockImplementation(() => ({ data: undefined, isLoading: false }))
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: { scope: 'approval_prd', exists: false, data: null, updatedAt: null },
    })
    mockUseTicketArtifacts.mockReset()
    mockUseTicketArtifacts.mockReturnValue({ artifacts: [], isLoading: false })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('does not ask the interview endpoint about a PRD attempt', async () => {
    // The interview query says nothing about a PRD or a bead plan, so leaving it
    // enabled cost a request per open and surfaced an interview failure on the
    // wrong artifact.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/files/${encodeURIComponent(TEST.ticketId)}/prd`) {
        return createJsonResponse({ content: 'problem: keep it steady' })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderWithProviders(
      <ApprovalView ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} artifactType="prd" readOnly />,
    )

    await waitFor(() => expect(mockUseInterviewQuestions).toHaveBeenCalled())
    expect(mockUseInterviewQuestions).toHaveBeenCalledWith(TEST.ticketId, { enabled: false })
    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/interview'))).toBe(false)
    })
  })

  it('shows server-classified external targets in the live read-only beads view', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads`) {
        return createJsonResponse([{
          id: 'B-1',
          title: 'Check linked configuration',
          targetFiles: ['linked/config.json'],
          externalTargetFiles: ['linked/config.json'],
        }])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderWithProviders(
      <ApprovalView ticket={makeTicket({ status: 'WAITING_BEADS_APPROVAL' })} artifactType="beads" readOnly />,
    )

    expect(await screen.findByText('External files')).toBeInTheDocument()
  })

  it('says the PRD request failed instead of drawing an empty artifact', async () => {
    let prdReads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/files/${encodeURIComponent(TEST.ticketId)}/prd`) {
        prdReads += 1
        if (prdReads > 1) return createJsonResponse({ content: '# Recovered PRD' })
        return Promise.resolve(new Response(JSON.stringify({ error: 'Artifact store unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderWithProviders(
      <ApprovalView ticket={makeTicket({ status: 'WAITING_PRD_APPROVAL' })} artifactType="prd" readOnly />,
    )

    expect(await screen.findByText('This artifact could not be loaded.')).toBeInTheDocument()
    expect(screen.getByText('Failed to load PRD (HTTP 503: Artifact store unavailable)')).toBeInTheDocument()
    expect(screen.queryByText('No PRD artifact available.')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(prdReads).toBe(2))
    expect(screen.queryByText('This artifact could not be loaded.')).not.toBeInTheDocument()
  })
})

describe('Approval surfaces on a failed request', () => {
  beforeEach(() => {
    mockUseInterviewQuestions.mockReset()
    mockUseInterviewQuestions.mockImplementation(() => ({ data: undefined, isLoading: false }))
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: { scope: 'approval_beads', exists: false, data: null, updatedAt: null },
    })
    mockUseTicketArtifacts.mockReset()
    mockUseTicketArtifacts.mockReturnValue({ artifacts: [], isLoading: false })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('says the version history failed instead of showing one attempt', async () => {
    // Resolving to `[]` hid the selector and silently scoped every artifact and
    // log to the live attempt — the wrong version, with nothing saying so.
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'Database is locked' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) return createBeadsRawResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(await screen.findByText('The version history for this phase could not be loaded.')).toBeInTheDocument()
    expect(screen.getByText('Unable to load phase attempts (HTTP 500: Database is locked)')).toBeInTheDocument()
  })

  it('says the beads request failed instead of "no beads artifact available yet"', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'Ticket not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(await screen.findByText('The beads artifact could not be loaded.')).toBeInTheDocument()
    expect(screen.getByText('Failed to load beads (HTTP 404: Ticket not found)')).toBeInTheDocument()
    expect(screen.queryByText('No beads artifact available yet.')).not.toBeInTheDocument()
  })

  it('will not approve while the coverage answer is unknown', async () => {
    // Coverage gaps live in the artifacts. A failed request made the warning
    // absent, which reads exactly like "no gaps" — so the button said "Approve"
    // and the operator approved without the question having been answered.
    const refetchArtifacts = vi.fn()
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: undefined,
      isLoading: false,
      isError: true,
      error: new Error('Failed to load ticket artifacts (HTTP 503: busy)'),
      refetch: refetchArtifacts,
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        // With the content hash present the button would otherwise be enabled,
        // so the assertion below is about coverage and nothing else.
        return createBeadsRawResponse(
          [{ id: 'b1', title: 'One', status: 'pending', iteration: 0 }],
          { contentSha256: 'abc' },
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(await screen.findByText('Coverage could not be checked, so this plan cannot be approved yet.')).toBeInTheDocument()
    // The beads have to have arrived before the button means anything: an empty
    // list disables it too, which would make this assertion pass for the wrong
    // reason.
    await waitFor(() => expect(screen.queryByText('No beads artifact available yet.')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.queryByText('Loading beads…')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetchArtifacts).toHaveBeenCalledTimes(1)
  })
  it('does not wait for coverage on a Fast Track plan, which never runs it', async () => {
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: undefined,
      isLoading: false,
      isError: true,
      error: new Error('Failed to load ticket artifacts (HTTP 503: busy)'),
      refetch: vi.fn(),
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse(
          [{ id: 'b1', title: 'One', status: 'pending', testCommands: [{ mode: 'process', program: 'npm', args: ['test'], cwd: '.', env: {} }] }],
          { contentSha256: 'abc' },
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL', effectiveFastTrackEnabled: true }), 'beads')

    await waitFor(() => expect(screen.getByRole('button', { name: /^Approve/ })).toBeEnabled())
    expect(screen.queryByText(/coverage/i)).not.toBeInTheDocument()
  })
  /**
   * A tracker with a line nobody could read.
   *
   * The route stopped rejecting the whole file, which is what made this screen
   * work again — and made it dangerous: the structured editor holds only the
   * records that parsed, so writing it back deletes the rest. The damaged text
   * has to be visible, the save that would drop it has to be refused, and
   * approval has to wait until the file parses.
   */
  describe('a beads tracker with damaged lines', () => {
    const DAMAGED = ['{"id":"B-1","title":"Intact","status":"pending"}', '{"id": "B-2", ', ''].join('\n')

    function stubDamagedTracker(init: { malformedLines?: number[] } = {}) {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, requestInit) => {
        const url = String(input)
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
          return createBeadsRawResponse(
            [{ id: 'B-1', title: 'Intact', status: 'pending' }],
            { content: DAMAGED, malformedLines: init.malformedLines ?? [2], contentSha256: 'b'.repeat(64) },
          )
        }
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
        if (url.endsWith('/attempts')) return createJsonResponse([])
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads` && requestInit?.method === 'PUT') {
          return createBeadsSaveResponseFromRequest(requestInit)
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })
      renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')
      return fetchSpy
    }

    it('names the damaged lines and blocks approval until the file parses', async () => {
      stubDamagedTracker()

      expect(await screen.findByText(/Line 2 could not be read as JSON/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^Approve$/ })).toBeDisabled()
    })

    it('keeps the damaged text in the JSONL editor rather than the beads it could parse', async () => {
      stubDamagedTracker()

      // Opened the way a person opens it — Edit, then the JSONL tab — so the
      // draft comes from the file the pane read, not from a persisted draft.
      // The Edit button stays disabled until the draft state has been restored.
      await screen.findByText(/Line 2 could not be read as JSON/)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      fireEvent.click(await screen.findByRole('button', { name: 'JSONL' }))

      // The line the parser rejected: only here can anyone repair it, and a tab
      // rebuilt from the parsed records would not contain it at all.
      await waitFor(() => {
        expect((screen.getByLabelText('YAML editor') as HTMLTextAreaElement).value).toContain('{"id": "B-2", ')
      })
    })

    it('restores a saved draft from the file too, not from the parsed records', async () => {
      // The other way in: the pane restores an interrupted edit from its
      // persisted UI state, and that path builds its own copy of the draft.
      mockUseTicketUIState.mockReturnValue({
        isSuccess: true,
        data: {
          scope: 'approval_beads',
          exists: true,
          data: { isEditMode: true, editTab: 'jsonl' },
          updatedAt: TEST.timestamp,
        },
      })
      stubDamagedTracker()

      await waitFor(() => {
        expect((screen.getByLabelText('YAML editor') as HTMLTextAreaElement).value).toContain('{"id": "B-2", ')
      })
    })

    it('does not offer the structured editor, whose save would be a deletion', async () => {
      mockUseTicketUIState.mockReturnValue({
        isSuccess: true,
        data: {
          scope: 'approval_beads',
          exists: true,
          data: { isEditMode: true, editTab: 'structured' },
          updatedAt: TEST.timestamp,
        },
      })
      const fetchSpy = stubDamagedTracker()

      expect(await screen.findByText(/The structured editor is unavailable while the tracker holds rows it cannot represent/))
        .toBeInTheDocument()
      // And nothing wrote: the previous behaviour was a PUT of the parsed
      // subset over the whole file.
      expect(fetchSpy.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')).toBe(false)
    })
  })

  it('sends the hash of the file a save was built on', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_beads',
        exists: true,
        data: { isEditMode: true, editTab: 'jsonl' },
        updatedAt: TEST.timestamp,
      },
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse(
          [{ id: 'B-1', title: 'One', status: 'pending' }],
          { contentSha256: 'c'.repeat(64) },
        )
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads` && init?.method === 'PUT') {
        return createBeadsSaveResponseFromRequest(init)
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })
    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    // Save stays disabled until the draft differs from the file.
    const editor = await screen.findByLabelText('YAML editor')
    fireEvent.change(editor, {
      target: { value: '{"id":"B-1","title":"Edited","status":"pending"}\n' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    await waitFor(() => {
      const put = fetchSpy.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')
      expect(put).toBeDefined()
      // Without it the route refuses the write: a save built on a stale read
      // would otherwise overwrite whatever landed in between.
      expect((put![1] as RequestInit).headers).toMatchObject({ 'X-Content-Sha256': 'c'.repeat(64) })
    })
  })

  it('caches the canonical bead response when save normalization changes the draft', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_beads',
        exists: true,
        data: { isEditMode: true, editTab: 'jsonl' },
        updatedAt: TEST.timestamp,
      },
    })
    const submittedRaw = '{"id":"B-1","title":"Submitted","status":"pending","acceptanceCriteria":["keep"],"acceptance_criteria":[]}\n'
    const canonicalBead = {
      id: 'B-1',
      title: 'Canonical',
      status: 'pending',
      acceptanceCriteria: [],
    }
    const canonicalRaw = `${JSON.stringify(canonicalBead)}\n`
    let stored = false
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse(
          stored ? [canonicalBead] : [{ id: 'B-1', title: 'Original', status: 'pending' }],
          {
            content: stored ? canonicalRaw : '{"id":"B-1","title":"Original","status":"pending"}\n',
            contentSha256: stored ? 'canonical-hash' : 'initial-hash',
          },
        )
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads` && init?.method === 'PUT') {
        stored = true
        return createBeadsSaveResponse([canonicalBead], {
          rawContent: canonicalRaw,
          contentSha256: 'canonical-hash',
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const { queryClient } = renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')
    const editor = await screen.findByLabelText('YAML editor')
    fireEvent.change(editor, { target: { value: submittedRaw } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([, requestInit]) => (requestInit as RequestInit | undefined)?.method === 'PUT'))
        .toBe(true)
      expect(queryClient.getQueryData(['artifact', TEST.ticketId, 'beads', 'approval'])).toMatchObject({
        beads: [canonicalBead],
        rawContent: canonicalRaw,
        contentSha256: 'canonical-hash',
      })
    })
  })

  it('sends original JSONL positions when a blank line precedes an invalid row', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_beads',
        exists: true,
        data: { isEditMode: true, editTab: 'jsonl' },
        updatedAt: TEST.timestamp,
      },
    })
    const source = [
      '{"id":"B-1","title":"One","status":"pending"}',
      '',
      '{"id":"B-2","title":"Two","status":"pending"}',
      '{"id":"B-3","title":"Three","status":"pending","priority":1}',
      '',
    ].join('\n')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        return createBeadsRawResponse(
          [
            { id: 'B-1', title: 'One', status: 'pending' },
            { id: 'B-2', title: 'Two', status: 'pending' },
            { id: 'B-3', title: 'Three', status: 'pending', priority: 1 },
          ],
          { content: source, contentSha256: 'l'.repeat(64) },
        )
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads` && init?.method === 'PUT') {
        return createJsonResponse({ error: 'Invalid bead item(s)', details: 'Line 4: priority: Expected number' }, 400)
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })
    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    const editor = await screen.findByLabelText('YAML editor')
    fireEvent.change(editor, {
      target: {
        value: source.replace('"priority":1', '"priority":"high"'),
      },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    expect(await screen.findByText('Failed to save beads (HTTP 400: Invalid bead item(s): Line 4: priority: Expected number)')).toBeInTheDocument()
    const put = fetchSpy.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')
    expect(put).toBeDefined()
    expect(JSON.parse(String((put![1] as RequestInit).body))).toMatchObject({ sourceLines: [1, 3, 4] })
  })
  /**
   * The other two shapes the structured editor cannot hold.
   *
   * A row that *parses* and is not a bead, and guidance stored as something
   * other than pattern lists: both are dropped by the editor's own readers, so
   * saving from it writes them out of the file exactly the way an unparseable
   * line was.
   */
  describe('a tracker the structured editor cannot represent', () => {
    function stub(payload: Parameters<typeof createBeadsRawResponse>[1], items: unknown[]) {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
        const url = String(input)
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
          return createBeadsRawResponse(items, { contentSha256: 'd'.repeat(64), ...payload })
        }
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
        if (url.endsWith('/attempts')) return createJsonResponse([])
        throw new Error(`Unexpected fetch: ${url}`)
      })
      renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')
    }

    it('names a row that parsed but is not a bead, and blocks approval', async () => {
      stub(
        { content: '{"id":"B-1"}\nnull\n', unrepresentableLines: [2] },
        [{ id: 'B-1', title: 'Intact', status: 'pending' }],
      )

      expect(await screen.findByText(/Line 2 holds valid JSON that is not a bead/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^Approve$/ })).toBeDisabled()
    })

    it('refuses the structured editor for a command it cannot read', async () => {
      mockUseTicketUIState.mockReturnValue({
        isSuccess: true,
        data: {
          scope: 'approval_beads',
          exists: true,
          data: { isEditMode: true, editTab: 'structured' },
          updatedAt: TEST.timestamp,
        },
      })
      // The bare-string form older trackers carry. Neither approval nor the
      // structured editor can identify its shell, so it must be repaired in
      // the JSONL tab rather than guessed or dropped.
      stub({}, [{ id: 'B-1', title: 'Legacy commands', status: 'pending', testCommands: ['npm test'] }])

      expect(await screen.findByText(/cannot read every test command on B-1/)).toBeInTheDocument()
    })

    it.each([
      ['free text', 'Patterns: do X; avoid Y'],
      ['a list of strings', ['do X', 'avoid Y']],
    ])('refuses the structured editor for guidance stored as %s', async (_, guidance) => {
      mockUseTicketUIState.mockReturnValue({
        isSuccess: true,
        data: {
          scope: 'approval_beads',
          exists: true,
          data: { isEditMode: true, editTab: 'structured' },
          updatedAt: TEST.timestamp,
        },
      })
      stub({}, [{ id: 'B-1', title: 'Guided', status: 'pending', contextGuidance: guidance }])

      // Without this the editor shows empty pattern lists and the save writes
      // them over the stored value.
      expect(await screen.findByText(/The structured editor has no field for context guidance/))
        .toBeInTheDocument()
    })
  })
  it('keeps typed text through an autosave conflict and autosaves again after Save', async () => {
    mockSaveUiState.mockReset()
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: { scope: 'approval_beads', exists: true, data: { isEditMode: true, editTab: 'jsonl' }, updatedAt: TEST.timestamp },
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{ id: 'B-1', title: 'One', status: 'pending' }], { contentSha256: 'c'.repeat(64) })
      }
      if (url.endsWith('/beads') && init?.method === 'PUT') return createBeadsSaveResponseFromRequest(init)
      return createJsonResponse([])
    })
    mockSaveUiState.mockResolvedValueOnce({ conflict: true, revision: 2 }).mockResolvedValue({ conflict: false })
    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')
    const editor = await screen.findByLabelText('YAML editor')
    const typed = '{"id":"B-1","title":"Typed here","status":"pending"}\n'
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

  it('keeps JSONL typed while a beads save is running', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: { scope: 'approval_beads', exists: true, data: { isEditMode: true, editTab: 'jsonl' }, updatedAt: TEST.timestamp },
    })
    let release: (() => void) | null = null
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{ id: 'B-1', title: 'One', status: 'pending' }], { contentSha256: 'c'.repeat(64) })
      }
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      if (url.endsWith('/beads') && init?.method === 'PUT') {
        return new Promise<Response>((resolve) => { release = () => { void createBeadsSaveResponseFromRequest(init).then(resolve) } })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })
    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    const editor = await screen.findByLabelText('YAML editor')
    fireEvent.change(editor, { target: { value: '{"id":"B-1","title":"Edited","status":"pending"}\n' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(release).not.toBeNull())
    const later = '{"id":"B-1","title":"Typed later","status":"pending"}\n'
    fireEvent.change(editor, { target: { value: later } })
    await act(async () => { release?.() })

    await waitFor(() => expect(screen.getByRole('button', { name: /^Save$/ })).toBeEnabled())
    expect(screen.getByLabelText('YAML editor')).toHaveValue(later)
  })

  it('waits for the refetch of a cached draft, which another tab may have replaced', async () => {
    const state = (jsonlDraft: string, query: object) => ({
      ...query,
      data: { scope: 'approval_beads', exists: true, data: { isEditMode: true, editTab: 'jsonl', jsonlDraft, contentSha256: 'e'.repeat(64) }, updatedAt: TEST.timestamp },
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => (String(input).endsWith('/beads/raw')
      ? createBeadsRawResponse([{ id: 'B-1', title: 'One', status: 'pending' }], { contentSha256: 'e'.repeat(64) })
      : createJsonResponse([])))
    mockUseTicketUIState.mockReturnValue(state('cached', { isSuccess: true, isFetching: true }))
    const ticket = makeTicket({ status: 'WAITING_BEADS_APPROVAL' })
    const { rerender } = renderApprovalView(ticket, 'beads')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(screen.queryByLabelText('YAML editor')).not.toBeInTheDocument()

    // Even a refetch that failed: the cached copy is then the best one there is.
    mockUseTicketUIState.mockReturnValue(state('latest', { isSuccess: false, isError: true, isFetching: false }))
    rerender(<ApprovalView ticket={{ ...ticket }} artifactType="beads" />)
    expect(await screen.findByLabelText('YAML editor')).toHaveValue('latest')
  })

  it('keeps the refused beads draft when reloading the file fails', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: { scope: 'approval_beads', exists: true, data: { isEditMode: true, editTab: 'jsonl' }, updatedAt: TEST.timestamp },
    })
    let reads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        reads += 1
        return reads === 1
          ? createBeadsRawResponse([{ id: 'B-1', title: 'One', status: 'pending' }], { contentSha256: 'e'.repeat(64) })
          : Promise.resolve(new Response(JSON.stringify({ error: 'Read failed' }), { status: 500 }))
      }
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      if (url.endsWith('/beads') && init?.method === 'PUT') {
        return Promise.resolve(new Response(JSON.stringify({ error: 'Conflict', currentContentSha256: 'f'.repeat(64) }), { status: 409 }))
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })
    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    const draft = '{"id":"B-1","title":"Edited","status":"pending"}\n'
    fireEvent.change(await screen.findByLabelText('YAML editor'), { target: { value: draft } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    const reload = await screen.findByRole('button', { name: 'Reload file' })
    const readsBefore = reads
    fireEvent.click(reload)
    await waitFor(() => expect(reads).toBeGreaterThan(readsBefore))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

    expect(screen.getByLabelText('YAML editor')).toHaveValue(draft)
    expect(screen.getByRole('button', { name: 'Reload file' })).toBeInTheDocument()
  })

  it('keeps the draft and offers no reload when a save is refused because a coverage fix is running', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: { scope: 'approval_beads', exists: true, data: { isEditMode: true, editTab: 'jsonl' }, updatedAt: TEST.timestamp },
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{ id: 'B-1', title: 'One', status: 'pending' }], { contentSha256: 'e'.repeat(64) })
      }
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      if (url.endsWith('/beads') && init?.method === 'PUT') {
        return Promise.resolve(new Response(JSON.stringify({ error: 'Coverage gap fix is in progress' }), { status: 409 }))
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })
    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    const draft = '{"id":"B-1","title":"Edited","status":"pending"}\n'
    fireEvent.change(await screen.findByLabelText('YAML editor'), { target: { value: draft } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    expect(await screen.findByText('Failed to save beads (HTTP 409: Coverage gap fix is in progress)')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reload file' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('YAML editor')).toHaveValue(draft)
  })

  it('offers a way back when the server refuses a save built on a stale read', async () => {
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_beads',
        exists: true,
        data: { isEditMode: true, editTab: 'jsonl' },
        updatedAt: TEST.timestamp,
      },
    })
    let reads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
        reads += 1
        // The second read is the file that won the race.
        return reads === 1
          ? createBeadsRawResponse([{ id: 'B-1', title: 'One', status: 'pending' }], { contentSha256: 'e'.repeat(64) })
          : createBeadsRawResponse([{ id: 'B-1', title: 'Repaired by someone else', status: 'pending' }], { contentSha256: 'f'.repeat(64) })
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads` && init?.method === 'PUT') {
        return Promise.resolve(new Response(
          JSON.stringify({ error: 'Conflict', details: 'A newer beads revision is already stored.', currentContentSha256: 'f'.repeat(64) }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ))
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })
    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    const editor = await screen.findByLabelText('YAML editor')
    fireEvent.change(editor, { target: { value: '{"id":"B-1","title":"Edited","status":"pending"}\n' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    // Refusing the write is only half of it: the screen is still showing the
    // file the draft was built on, and there was no way to see the other one.
    expect(await screen.findByText(/Reload to work from the file that is there now/)).toBeInTheDocument()
    const readsBeforeReload = reads
    fireEvent.click(screen.getByRole('button', { name: 'Reload file' }))

    await waitFor(() => expect(reads).toBeGreaterThan(readsBeforeReload))
    // Rebased, not merely refetched: left holding the refused bytes, the
    // autosave re-anchors them to the new hash and the next save passes the
    // guard and overwrites the file this reload just fetched.
    await waitFor(() => {
      expect((screen.getByLabelText('YAML editor') as HTMLTextAreaElement).value)
        .toContain('Repaired by someone else')
    })
  })
  /**
   * A draft belongs to the file it was typed against.
   *
   * The tracker can change between one visit and the next — damaged by another
   * writer, or repaired by one. Restoring a draft over those bytes shows the
   * old file as "stored", and saving it sends the hash of a read the draft
   * never saw, so the concurrency guard passes and the change is overwritten.
   */
  describe('restoring a draft after the file changed', () => {
    function stubFile(contentSha256: string) {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
        const url = String(input)
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
          return createBeadsRawResponse(
            [{ id: 'B-1', title: 'On disk', status: 'pending' }],
            { content: '{"id":"B-1","title":"On disk","status":"pending"}\n', contentSha256 },
          )
        }
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
        if (url.endsWith('/attempts')) return createJsonResponse([])
        throw new Error(`Unexpected fetch: ${url}`)
      })
    }

    function persistDraft(contentSha256: string | undefined) {
      mockUseTicketUIState.mockReturnValue({
        isSuccess: true,
        data: {
          scope: 'approval_beads',
          exists: true,
          data: {
            isEditMode: true,
            editTab: 'jsonl',
            jsonlDraft: '{"id":"B-1","title":"From an older visit","status":"pending"}\n',
            ...(contentSha256 ? { contentSha256 } : {}),
          },
          updatedAt: TEST.timestamp,
        },
      })
    }

    it('restores a draft typed against the file that is there now', async () => {
      persistDraft('f'.repeat(64))
      stubFile('f'.repeat(64))
      renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

      await waitFor(() => {
        expect((screen.getByLabelText('YAML editor') as HTMLTextAreaElement).value).toContain('From an older visit')
      })
    })

    it.each([
      ['the file has changed since', 'a'.repeat(64)],
      ['the draft does not say which file it belongs to', undefined],
    ])('shows the file instead when %s', async (_, persistedSha) => {
      persistDraft(persistedSha)
      stubFile('f'.repeat(64))
      renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

      await waitFor(() => {
        expect((screen.getByLabelText('YAML editor') as HTMLTextAreaElement).value).toContain('On disk')
      })
      expect((screen.getByLabelText('YAML editor') as HTMLTextAreaElement).value)
        .not.toContain('From an older visit')
    })

    it('keeps the draft base hash when the live query refetches another writer\'s file', async () => {
      mockUseTicketUIState.mockReturnValue({
        isSuccess: true,
        data: {
          scope: 'approval_beads',
          exists: true,
          data: {
            isEditMode: true,
            editTab: 'jsonl',
            jsonlDraft: '{"id":"B-1","title":"Draft from H1","status":"pending"}\n',
            contentSha256: 'h'.repeat(64),
          },
          updatedAt: TEST.timestamp,
        },
      })
      let reads = 0
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = String(input)
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads/raw`) {
          reads += 1
          return reads === 1
            ? createBeadsRawResponse(
              [{ id: 'B-1', title: 'On H1', status: 'pending' }],
              { content: '{"id":"B-1","title":"On H1","status":"pending"}\n', contentSha256: 'h'.repeat(64) },
            )
            : createBeadsRawResponse(
              [{ id: 'B-2', title: 'Other writer', status: 'pending' }],
              { content: '{"id":"B-2","title":"Other writer","status":"pending"}\n', contentSha256: 'j'.repeat(64) },
            )
        }
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/artifacts`) return createJsonResponse([])
        if (url.endsWith('/attempts')) return createJsonResponse([])
        if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads` && init?.method === 'PUT') {
          return createBeadsSaveResponseFromRequest(init)
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })

      const { queryClient } = renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')
      const editor = await screen.findByLabelText('YAML editor')
      expect(editor).toHaveValue('{"id":"B-1","title":"Draft from H1","status":"pending"}\n')

      await queryClient.invalidateQueries({ queryKey: ['artifact', TEST.ticketId, 'beads', 'approval'] })
      await waitFor(() => expect(reads).toBe(2))
      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))

      await waitFor(() => {
        const put = fetchSpy.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')
        expect(put).toBeDefined()
        expect((put![1] as RequestInit).headers).toMatchObject({ 'X-Content-Sha256': 'h'.repeat(64) })
        expect(String((put![1] as RequestInit).body)).toContain('Draft from H1')
      })
    })
  })
})

describe('read-only approval artifact content states', () => {
  beforeEach(() => {
    mockUseInterviewQuestions.mockReset().mockReturnValue({ data: undefined, isLoading: false })
    mockUseTicketUIState.mockReturnValue({ isSuccess: true, data: undefined })
    mockUseTicketArtifacts.mockReset().mockReturnValue({ artifacts: [], isLoading: false })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it.each(READ_ONLY_ARTIFACT_CASES)('waits for the first live $artifactType result', async ({ artifactType, phase, marker, emptyLabel }) => {
    let finishRead: ((response: Response) => void) | undefined
    if (artifactType === 'interview') {
      mockUseInterviewQuestions.mockReturnValue({ data: undefined, isLoading: true })
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (artifactType !== 'interview' && url === readOnlyEndpoint(artifactType)) {
        return new Promise<Response>((resolve) => { finishRead = resolve })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const ticket = makeTicket({ status: phase })
    const view = renderWithProviders(<ApprovalView ticket={ticket} artifactType={artifactType} readOnly />)

    expect(await screen.findByText('Loading artifact…')).toBeInTheDocument()
    expect(screen.queryByText(emptyLabel)).not.toBeInTheDocument()
    expect(screen.queryByText(marker)).not.toBeInTheDocument()

    if (artifactType === 'interview') {
      mockUseInterviewQuestions.mockReturnValue({ data: buildInterviewPayload(marker), isLoading: false })
      view.rerender(<ApprovalView ticket={ticket} artifactType={artifactType} readOnly />)
    } else {
      await act(async () => finishRead!(await readOnlyContentResponse(artifactType, marker)))
    }

    await expectReadOnlyContent(artifactType, marker)
  })

  it.each(READ_ONLY_ARTIFACT_CASES)('waits for the archived $artifactType snapshot result', async ({ artifactType, phase, marker }) => {
    const ticket = makeTicket({ status: phase })
    const activeMarker = artifactType === 'interview' ? 'Active attempt answer.' : 'Active attempt content.'
    let snapshotLoaded = false
    const snapshotRaw = artifactType === 'interview'
      ? buildInterviewYaml(marker)
      : artifactType === 'prd'
        ? marker
        : JSON.stringify({ id: 'archived-bead', title: marker, status: 'pending' })
    const snapshot = {
      id: 1,
      ticketId: ticket.id,
      phase,
      artifactType: `approval_snapshot:${artifactType}`,
      filePath: null,
      createdAt: TEST.timestamp,
      content: JSON.stringify({ raw: snapshotRaw }),
    }
    mockUseTicketArtifacts.mockImplementation((_ticketId: string, options?: { phaseAttempt?: number }) => ({
      artifacts: options?.phaseAttempt === 1
        ? (snapshotLoaded ? [snapshot] : undefined)
        : [],
      isLoading: options?.phaseAttempt === 1 && !snapshotLoaded,
    }))
    if (artifactType === 'interview') {
      mockUseInterviewQuestions.mockReturnValue({ data: buildInterviewPayload('Active attempt answer.'), isLoading: false })
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([
        {
          ticketId: ticket.id,
          phase,
          attemptNumber: 1,
          state: 'archived',
          archivedReason: 'superseded_by_edit',
          createdAt: TEST.timestamp,
          archivedAt: TEST.timestamp,
        },
        {
          ticketId: ticket.id,
          phase,
          attemptNumber: 2,
          state: 'active',
          archivedReason: null,
          createdAt: TEST.timestamp,
          archivedAt: null,
        },
      ])
      if (artifactType !== 'interview' && url === readOnlyEndpoint(artifactType)) {
        return readOnlyContentResponse(artifactType, 'Active attempt content.')
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const view = renderWithProviders(<ApprovalView ticket={ticket} artifactType={artifactType} readOnly />)
    const selector = await screen.findByRole('combobox', { name: /version/i })
    fireEvent.change(selector, { target: { value: '1' } })

    expect(await screen.findByText('Loading artifact…')).toBeInTheDocument()
    expect(screen.queryByText(marker)).not.toBeInTheDocument()
    const foundations = artifactType === 'interview' ? screen.queryAllByText('Foundation') : []
    if (foundations.length > 0) fireEvent.click(foundations[foundations.length - 1]!.closest('button')!)
    expect(screen.queryByText(activeMarker)).not.toBeInTheDocument()

    snapshotLoaded = true
    view.rerender(<ApprovalView ticket={ticket} artifactType={artifactType} readOnly />)
    await expectReadOnlyContent(artifactType, marker)
  })

  it.each(READ_ONLY_ARTIFACT_CASES)('shows a successful empty $artifactType result as empty', async ({ artifactType, phase, emptyLabel }) => {
    if (artifactType === 'interview') {
      mockUseInterviewQuestions.mockReturnValue({ data: { raw: '', document: null }, isLoading: false })
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (artifactType !== 'interview' && url === readOnlyEndpoint(artifactType)) {
        return readOnlyContentResponse(artifactType)
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderWithProviders(<ApprovalView ticket={makeTicket({ status: phase })} artifactType={artifactType} readOnly />)

    expect(await screen.findByText(emptyLabel)).toBeInTheDocument()
    expect(screen.queryByText('Loading artifact…')).not.toBeInTheDocument()
  })

  it.each(READ_ONLY_ARTIFACT_CASES)('retries an initial $artifactType read failure', async ({ artifactType, phase, marker, emptyLabel }) => {
    const ticket = makeTicket({ status: phase })
    let reads = 0
    const refetch = vi.fn(async () => {
      mockUseInterviewQuestions.mockReturnValue({ data: buildInterviewPayload(marker), isLoading: false, isError: false, refetch })
      view.rerender(<ApprovalView ticket={ticket} artifactType={artifactType} readOnly />)
    })
    if (artifactType === 'interview') {
      mockUseInterviewQuestions.mockReturnValue({
        data: undefined,
        isLoading: false,
        isError: true,
        error: new Error('Artifact store unavailable.'),
        refetch,
      })
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (artifactType !== 'interview' && url === readOnlyEndpoint(artifactType)) {
        reads += 1
        return reads === 1
          ? createJsonResponse({ error: 'Artifact store unavailable.' }, 503)
          : readOnlyContentResponse(artifactType, marker)
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const view = renderWithProviders(<ApprovalView ticket={ticket} artifactType={artifactType} readOnly />)

    expect(await screen.findByText('This artifact could not be loaded.')).toBeInTheDocument()
    expect(screen.queryByText(emptyLabel)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await expectReadOnlyContent(artifactType, marker)
    if (artifactType === 'interview') expect(refetch).toHaveBeenCalledOnce()
    else expect(reads).toBe(2)
  })

  it.each(READ_ONLY_ARTIFACT_CASES)('keeps cached $artifactType content visible after a refresh failure', async ({ artifactType, phase, marker }) => {
    const ticket = makeTicket({ status: phase })
    let reads = 0
    if (artifactType === 'interview') {
      mockUseInterviewQuestions.mockReturnValue({
        data: buildInterviewPayload(marker),
        isLoading: false,
        isError: true,
        error: new Error('Refresh unavailable.'),
        refetch: vi.fn(),
      })
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (artifactType !== 'interview' && url === readOnlyEndpoint(artifactType)) {
        reads += 1
        return reads === 1
          ? readOnlyContentResponse(artifactType, marker)
          : createJsonResponse({ error: 'Refresh unavailable.' }, 503)
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const view = renderWithProviders(<ApprovalView ticket={ticket} artifactType={artifactType} readOnly />)
    if (artifactType === 'interview') {
      await expectReadOnlyContent(artifactType, marker)
    } else {
      await expectReadOnlyContent(artifactType, marker)
      await view.queryClient.invalidateQueries({ queryKey: ['artifact', ticket.id, artifactType, 'live'] })
    }

    expect(await screen.findByText('Artifact refresh failed. Previously loaded content remains available.')).toBeInTheDocument()
    expect(screen.getByText(marker)).toBeInTheDocument()
  })

  it.each([
    { artifactType: 'interview' as const, phase: 'WAITING_INTERVIEW_APPROVAL', emptyLabel: 'No interview artifact available.' },
    { artifactType: 'prd' as const, phase: 'WAITING_PRD_APPROVAL', emptyLabel: 'No PRD artifact available.' },
  ])('treats whitespace-only $artifactType content as empty', async ({ artifactType, phase, emptyLabel }) => {
    if (artifactType === 'interview') {
      mockUseInterviewQuestions.mockReturnValue({ data: { raw: ' \n\t ', document: null }, isLoading: false })
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (artifactType === 'prd' && url === readOnlyEndpoint(artifactType)) {
        return readOnlyContentResponse(artifactType, ' \n\t ')
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderWithProviders(<ApprovalView ticket={makeTicket({ status: phase })} artifactType={artifactType} readOnly />)

    expect(await screen.findByText(emptyLabel)).toBeInTheDocument()
  })

  it.each(READ_ONLY_ARTIFACT_CASES)('keeps the empty $artifactType result visible after a refresh failure', async ({ artifactType, phase, emptyLabel }) => {
    const ticket = makeTicket({ status: phase })
    if (artifactType === 'interview') {
      mockUseInterviewQuestions.mockReturnValue({
        data: { raw: '', document: null },
        isLoading: false,
        isError: true,
        error: new Error('Refresh unavailable.'),
        refetch: vi.fn(),
      })
    }
    let reads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) return createJsonResponse([])
      if (artifactType !== 'interview' && url === readOnlyEndpoint(artifactType)) {
        reads += 1
        return reads === 1
          ? readOnlyContentResponse(artifactType)
          : createJsonResponse({ error: 'Refresh unavailable.' }, 503)
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const view = renderWithProviders(<ApprovalView ticket={ticket} artifactType={artifactType} readOnly />)
    expect(await screen.findByText(emptyLabel)).toBeInTheDocument()
    if (artifactType !== 'interview') {
      await view.queryClient.invalidateQueries({ queryKey: ['artifact', ticket.id, artifactType, 'live'] })
    }

    expect(await screen.findByText('Artifact refresh failed. The last result contained no content.')).toBeInTheDocument()
    expect(screen.getByText(emptyLabel)).toBeInTheDocument()
  })
})

describe('additional beads approval paths', () => {
  beforeEach(() => {
    mockUseInterviewQuestions.mockReset().mockReturnValue({ data: undefined, isLoading: false })
    mockUseTicketUIState.mockReset().mockReturnValue({
      isSuccess: true,
      data: { scope: 'approval_beads', exists: false, data: null, updatedAt: null },
    })
    mockSaveUiState.mockReset()
    mockClearTicketArtifactsCache.mockReset()
    mockUseTicketArtifacts.mockReset().mockReturnValue({ artifacts: [], isLoading: false })
  })

  afterEach(() => {
    onlineManager.setOnline(true)
    cleanup()
    vi.restoreAllMocks()
  })

  it('waits for beads coverage refresh before approval, then uses its latest gaps', async () => {
    const refetch = vi.fn(async () => undefined)
    const coverageArtifact = {
      id: 944,
      ticketId: TEST.ticketId,
      phase: 'WAITING_BEADS_APPROVAL',
      artifactType: 'beads_coverage',
      filePath: null,
      createdAt: TEST.timestamp,
      content: JSON.stringify({
        status: 'gaps',
        summary: 'The loaded beads report still has a coverage gap.',
        finalCandidateVersion: 2,
        hasRemainingGaps: true,
        remainingGaps: ['Add a check for the retry path.'],
      }),
    }
    const previousCleanReport = {
      id: 943,
      ticketId: TEST.ticketId,
      phase: 'WAITING_BEADS_APPROVAL',
      artifactType: 'beads_coverage',
      filePath: null,
      createdAt: TEST.timestamp,
      content: JSON.stringify({ status: 'clean', finalCandidateVersion: 1, hasRemainingGaps: false, remainingGaps: [] }),
    }
    mockUseTicketArtifacts.mockReturnValue({ artifacts: undefined, isLoading: true, isFetching: true, isError: false, refetch })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{ id: 'b1', title: 'One', testCommands: [], testCommandReason: 'Reviewed manually.' }], { contentSha256: 'beads-hash' })
      }
      if (url.endsWith('/attempts') || url.endsWith('/artifacts')) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const ticket = makeTicket({ status: 'WAITING_BEADS_APPROVAL' })
    const view = renderApprovalView(ticket, 'beads')

    expect(await screen.findByText('Checking beads coverage before approval…')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled())
    await waitFor(() => expect(screen.getByRole('button', { name: /^Approve$/ })).toBeDisabled())

    mockUseTicketArtifacts.mockReturnValue({ artifacts: [previousCleanReport], isLoading: false, isFetching: false, isError: false, refetch })
    view.rerender(<ApprovalView ticket={ticket} artifactType="beads" />)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Approve$/ })).toBeEnabled())

    mockUseTicketArtifacts.mockReturnValue({ artifacts: [previousCleanReport], isLoading: false, isFetching: true, isError: false, refetch })
    view.rerender(<ApprovalView ticket={ticket} artifactType="beads" />)
    expect(await screen.findByText('Checking beads coverage before approval…')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Approve$/ })).toBeDisabled())

    mockUseTicketArtifacts.mockReturnValue({ artifacts: [coverageArtifact], isLoading: false, isFetching: false, isError: false, refetch })
    view.rerender(<ApprovalView ticket={ticket} artifactType="beads" />)

    fireEvent.click(await screen.findByRole('button', { name: /Coverage Warning/i }))
    expect(await screen.findByText('The loaded beads report still has a coverage gap.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve with gaps' })).toBeEnabled())
    expect(screen.queryByText('Checking beads coverage before approval…')).not.toBeInTheDocument()
    expect(fetchSpy.mock.calls.some(([input]) => String(input).endsWith('/beads/raw'))).toBe(true)
  })

  it('keeps cached beads coverage gaps when refreshing the report fails', async () => {
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [{
        id: 945,
        ticketId: TEST.ticketId,
        phase: 'WAITING_BEADS_APPROVAL',
        artifactType: 'beads_coverage',
        filePath: null,
        createdAt: TEST.timestamp,
        content: JSON.stringify({
          status: 'gaps',
          summary: 'Cached beads coverage still has a gap.',
          finalCandidateVersion: 2,
          hasRemainingGaps: true,
          remainingGaps: ['Add the missing retry check.'],
        }),
      }],
      isLoading: false,
      isError: true,
      error: new Error('Coverage refresh unavailable.'),
      refetch: vi.fn(async () => undefined),
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{ id: 'b1', title: 'One', testCommands: [], testCommandReason: 'Reviewed manually.' }], { contentSha256: 'beads-hash' })
      }
      if (url.endsWith('/attempts') || url.endsWith('/artifacts')) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(await screen.findByText('The last coverage result is still shown, but its refresh failed, so approval stays blocked.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve with gaps' })).toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: /Coverage Warning/i }))
    expect(screen.getByText('Cached beads coverage still has a gap.')).toBeInTheDocument()
  })

  it('keeps the initial beads read pending while offline and restores its draft after reconnecting', async () => {
    onlineManager.setOnline(false)
    const testCommand = { mode: 'process', program: 'npm', args: ['test'], cwd: '.', env: {} }
    const loadedRaw = `${JSON.stringify({ id: 'B-1', title: 'Original', testCommands: [testCommand] })}\n`
    const savedDraft = `${JSON.stringify({ id: 'B-1', title: 'Saved edit', testCommands: [testCommand] })}\n`
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_beads',
        exists: true,
        data: {
          isEditMode: true,
          editTab: 'jsonl',
          jsonlDraft: savedDraft,
          contentSha256: 'offline-hash',
        },
        updatedAt: TEST.timestamp,
      },
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{ id: 'B-1', title: 'Original', testCommands: [testCommand] }], {
          content: loadedRaw,
          contentSha256: 'offline-hash',
        })
      }
      if (url.endsWith('/attempts') || url.endsWith('/artifacts')) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const view = renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(await screen.findByText('Loading beads…')).toBeInTheDocument()
    expect(screen.queryByText('No beads artifact available yet.')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('YAML editor')).not.toBeInTheDocument()
    expect(fetchSpy.mock.calls.some(([input]) => String(input).endsWith('/beads/raw'))).toBe(false)

    onlineManager.setOnline(true)
    expect(await screen.findByLabelText('YAML editor')).toHaveValue(savedDraft)
    await waitFor(() => expect(fetchSpy.mock.calls.some(([input]) => String(input).endsWith('/beads/raw'))).toBe(true))
    expect(screen.queryByText('No beads artifact available yet.')).not.toBeInTheDocument()
    view.unmount()
  })

  it('restores a beads draft typed just before leaving when the pane is opened again', async () => {
    const raw = '{"id":"B-1","title":"Original","status":"pending"}\n'
    const edited = '{"id":"B-1","title":"Typed before leaving","status":"pending"}\n'
    const contentSha256 = 'k'.repeat(64)
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{ id: 'B-1', title: 'Original', status: 'pending' }], { content: raw, contentSha256 })
      }
      if (url.endsWith('/ui-state') && init?.method === 'PUT') return new Promise<Response>(() => undefined)
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })
    const ticket = makeTicket({ status: 'WAITING_BEADS_APPROVAL' })
    const queryClient = createTestQueryClient()
    const uiStateKey = ['ticket-ui-state', ticket.id, 'approval_beads']
    queryClient.setQueryData(uiStateKey, {
      scope: 'approval_beads',
      exists: true,
      data: { isEditMode: true, editTab: 'jsonl', jsonlDraft: raw, contentSha256 },
      updatedAt: TEST.timestamp,
    })
    // The query answers from its cache first, which is what a remounted pane restores from.
    mockUseTicketUIState.mockImplementation(() => ({ isSuccess: true, data: queryClient.getQueryData(uiStateKey) }))

    const first = renderWithProviders(<ApprovalView ticket={ticket} artifactType="beads" />, { queryClient })
    fireEvent.change(await screen.findByLabelText('YAML editor'), { target: { value: edited } })
    first.unmount()

    renderWithProviders(<ApprovalView ticket={ticket} artifactType="beads" />, { queryClient })
    expect(await screen.findByLabelText('YAML editor')).toHaveValue(edited)
  })

  it('validates JSONL rows before sending a beads save', async () => {
    const raw = '{"id":"B-1","title":"Original","status":"pending"}\n'
    const contentSha256 = 'j'.repeat(64)
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_beads',
        exists: true,
        data: { isEditMode: true, editTab: 'jsonl', jsonlDraft: raw, contentSha256 },
        updatedAt: TEST.timestamp,
      },
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{ id: 'B-1', title: 'Original', status: 'pending' }], {
          content: raw,
          contentSha256,
        })
      }
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    const editor = await screen.findByLabelText('YAML editor')
    fireEvent.change(editor, { target: { value: '[]\n' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Line 1: expected a JSON object, got array')

    fireEvent.change(editor, { target: { value: '\n{"title":"Missing id","status":"pending"}\n' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Line 2: every bead needs a non-empty "id"')
    expect(fetchSpy.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')).toBe(false)
  })

  it('saves structured edits while retaining dependency metadata and canonical fields', async () => {
    const initialBead = {
      id: 'B-1',
      title: 'Original title',
      status: 'pending',
      acceptanceCriteria: ['Canonical criterion'],
      acceptance_criteria: ['Old alias'],
      prdRefs: ['PRD-1'],
      prd_refs: ['OLD-PRD-1'],
      contextGuidance: { patterns: ['preserve pattern'], anti_patterns: ['preserve caution'] },
      dependencies: { blocked_by: [], blocks: [], custom_policy: 'preserve this metadata' },
      testCommands: [],
      testCommandReason: 'Reviewed manually.',
    }
    let storedBeads: unknown[] = [initialBead]
    let submittedBeads: Array<Record<string, unknown>> = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse(storedBeads, { contentSha256: 'structured-hash' })
      }
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      if (url.endsWith('/beads') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { beads: Array<Record<string, unknown>> }
        submittedBeads = body.beads
        storedBeads = body.beads
        return createBeadsSaveResponse(storedBeads)
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    const editButton = await screen.findByRole('button', { name: 'Edit' })
    await waitFor(() => expect(editButton).toBeEnabled())
    fireEvent.click(editButton)
    fireEvent.click(screen.getByRole('button', { name: /Original title/ }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Updated title' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    await waitFor(() => expect(submittedBeads).toHaveLength(1))
    expect(submittedBeads[0]).toMatchObject({
      id: 'B-1',
      title: 'Updated title',
      acceptanceCriteria: ['Canonical criterion'],
      prdRefs: ['PRD-1'],
      contextGuidance: { patterns: ['preserve pattern'], anti_patterns: ['preserve caution'] },
      dependencies: { blocked_by: [], blocks: [], custom_policy: 'preserve this metadata' },
    })
    expect(submittedBeads[0]).not.toHaveProperty('acceptance_criteria')
    expect(submittedBeads[0]).not.toHaveProperty('prd_refs')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument())
    expect(fetchSpy.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')).toBe(true)
  })

  it('keeps the editor open when a beads save omits its canonical response', async () => {
    const raw = '{"id":"B-1","title":"Original","status":"pending"}\n'
    const contentSha256 = 'm'.repeat(64)
    mockUseTicketUIState.mockReturnValue({
      isSuccess: true,
      data: {
        scope: 'approval_beads',
        exists: true,
        data: {
          isEditMode: true,
          editTab: 'jsonl',
          jsonlDraft: '{"id":"B-1","title":"Changed","status":"pending"}\n',
          contentSha256,
        },
        updatedAt: TEST.timestamp,
      },
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{ id: 'B-1', title: 'Original', status: 'pending' }], { content: raw, contentSha256 })
      }
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      if (url.endsWith('/beads') && init?.method === 'PUT') return createJsonResponse({ success: true })
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(await screen.findByLabelText('YAML editor')).toHaveValue('{"id":"B-1","title":"Changed","status":"pending"}\n')
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Save succeeded but did not return canonical bead content; reload to verify the saved tracker.',
    )
    expect(screen.getByLabelText('YAML editor')).toBeInTheDocument()
    expect(fetchSpy.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')).toBe(true)
  })

  it('recovers from initial and refresh beads read failures with Retry', async () => {
    let beadsReads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        beadsReads += 1
        if (beadsReads === 1 || beadsReads === 3) {
          return Promise.resolve(new Response(JSON.stringify({ error: 'Temporary beads read failure.' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          }))
        }
        return createBeadsRawResponse([{
          id: `B-${beadsReads}`,
          title: `Beads loaded on read ${beadsReads}`,
          status: 'pending',
          testCommandReason: 'Reviewed manually.',
        }], { contentSha256: `read-${beadsReads}` })
      }
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })
    const { queryClient } = renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    expect(await screen.findByText('The beads artifact could not be loaded.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Beads loaded on read 2')).toBeInTheDocument()

    await queryClient.invalidateQueries({ queryKey: ['artifact', TEST.ticketId, 'beads', 'approval'] })
    expect(await screen.findByText('Showing the last beads that loaded. The refresh failed.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Beads loaded on read 4')).toBeInTheDocument()
    expect(screen.queryByText('Showing the last beads that loaded. The refresh failed.')).not.toBeInTheDocument()
  })

  it('reports failures from approving beads and repairing coverage gaps', async () => {
    mockUseTicketArtifacts.mockReturnValue({
      artifacts: [{
        id: 903,
        ticketId: TEST.ticketId,
        phase: 'WAITING_BEADS_APPROVAL',
        artifactType: 'beads_coverage',
        filePath: null,
        createdAt: TEST.timestamp,
        content: JSON.stringify({
          status: 'gaps',
          summary: 'Some planned coverage remains open.',
          finalCandidateVersion: 2,
          hasRemainingGaps: true,
          remainingGaps: ['Add one more regression case.'],
        }),
      }],
      isLoading: false,
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{
          id: 'B-1',
          title: 'Ready bead',
          status: 'pending',
          testCommands: [{ mode: 'process', program: 'npm', args: ['test'], cwd: '.', env: {} }],
        }], { contentSha256: 'approval-hash' })
      }
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      if (url.endsWith('/coverage/fix-gaps') || url.endsWith('/approve-beads')) {
        const message = url.endsWith('/coverage/fix-gaps') ? 'Coverage repair unavailable.' : 'Approval service unavailable.'
        return Promise.resolve(new Response(JSON.stringify({ error: message }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }))
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    fireEvent.click(await screen.findByRole('button', { name: /Coverage Warning/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Fix gaps with AI' }))
    expect(await screen.findByText(/Coverage repair unavailable\./)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Approve with gaps/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Approval service unavailable.')
    expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith('/coverage/fix-gaps'))).toBe(true)
    expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith('/approve-beads'))).toBe(true)
  })

  it('keeps a dirty beads draft while users close or cancel the discard prompt', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/beads/raw')) {
        return createBeadsRawResponse([{
          id: 'B-1', title: 'Original title', status: 'pending', testCommandReason: 'Reviewed manually.',
        }], { contentSha256: 'dialog-hash' })
      }
      if (url.endsWith('/artifacts') || url.endsWith('/attempts')) return createJsonResponse([])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderApprovalView(makeTicket({ status: 'WAITING_BEADS_APPROVAL' }), 'beads')

    const editButton = await screen.findByRole('button', { name: 'Edit' })
    await waitFor(() => expect(editButton).toBeEnabled())
    fireEvent.click(editButton)
    fireEvent.click(screen.getByRole('button', { name: /Original title/ }))
    const title = screen.getByLabelText('Title')
    fireEvent.change(title, { target: { value: 'Unsaved title' } })
    fireEvent.click(screen.getByRole('button', { name: 'JSONL' }))
    expect(await screen.findByText('Discard unsaved beads edits?')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('Discard unsaved beads edits?')).not.toBeInTheDocument())
    expect(screen.getByLabelText('Title')).toHaveValue('Unsaved title')

    fireEvent.click(screen.getByRole('button', { name: 'JSONL' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Keep Editing' }))
    expect(screen.queryByText('Discard unsaved beads edits?')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Title')).toHaveValue('Unsaved title')

    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard Changes' }))
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Title')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Original title/ })).toBeInTheDocument()
  })

  it('renders live beads and safely falls back for a malformed archived snapshot', async () => {
    mockUseTicketArtifacts.mockImplementation((_ticketId: string, options?: { phaseAttempt?: number }) => ({
      artifacts: options?.phaseAttempt === 1 ? [{
        id: 904,
        ticketId: TEST.ticketId,
        phase: 'WAITING_BEADS_APPROVAL',
        artifactType: 'approval_snapshot:beads',
        filePath: null,
        createdAt: TEST.timestamp,
        content: '{malformed snapshot',
      }] : [],
      isLoading: false,
    }))
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.endsWith('/attempts')) {
        return createJsonResponse([
          {
            ticketId: TEST.ticketId,
            phase: 'WAITING_BEADS_APPROVAL',
            attemptNumber: 1,
            state: 'archived',
            archivedReason: 'superseded_by_edit',
            createdAt: TEST.timestamp,
            archivedAt: TEST.timestamp,
          },
          {
            ticketId: TEST.ticketId,
            phase: 'WAITING_BEADS_APPROVAL',
            attemptNumber: 2,
            state: 'active',
            archivedReason: null,
            createdAt: TEST.timestamp,
            archivedAt: null,
          },
        ])
      }
      if (url === `/api/tickets/${encodeURIComponent(TEST.ticketId)}/beads`) {
        return createJsonResponse([{ id: 'B-1', title: 'Current bead', status: 'pending' }])
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    renderWithProviders(
      <ApprovalView ticket={makeTicket({ status: 'WAITING_BEADS_APPROVAL' })} artifactType="beads" readOnly />,
    )

    expect(await screen.findByText('Current bead')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: /version/i }), { target: { value: '1' } })
    expect(await screen.findByText('No beads artifact available.')).toBeInTheDocument()
    expect(screen.getByText(/This archived attempt is read-only/)).toBeInTheDocument()
  })
})
