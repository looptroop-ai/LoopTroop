import type { ReactNode, Ref } from 'react'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LogEntry } from '@/context/LogContext'
import { getLogEntryIdentity } from '@/context/logUtils'
import { TooltipProvider } from '@/components/ui/tooltip'
import { BACK_TO_BOTTOM_ANCHOR_ATTRIBUTE } from '@/lib/assistantLauncherAnchor'
import type { Ticket } from '@/hooks/useTickets'
import { makeRuntimeBead, TEST, type RuntimeBeadInput } from '@/test/factories'
import { createJsonResponse, createTestQueryClient } from '@/test/renderHelpers'
import { QueryClientProvider } from '@tanstack/react-query'

vi.mock('@/components/ui/scroll-area', () => ({
  ScrollArea: ({
    children,
    viewportRef,
    className,
  }: {
    children: ReactNode
    viewportRef?: Ref<HTMLDivElement>
    className?: string
  }) => (
    <div className={className}>
      <div ref={viewportRef} data-testid="log-viewport">
        {children}
      </div>
    </div>
  ),
}))

const getAllLogsMock = vi.fn(() => [] as LogEntry[])
const getLogsForPhaseMock = vi.fn(() => [] as LogEntry[])
const loadAllLogsMock = vi.fn()
const isLoadingLogScopeMock = vi.fn(() => false)
const { useTicketPhaseAttemptsMock } = vi.hoisted(() => ({ useTicketPhaseAttemptsMock: vi.fn() }))

vi.mock('@/hooks/useTicketPhaseAttempts', () => ({ useTicketPhaseAttempts: useTicketPhaseAttemptsMock }))

vi.mock('@/context/useLogContext', () => ({
  useLogs: () => ({
    logsByPhase: {},
    activePhase: null,
    isLoadingLogs: false,
    addLog: vi.fn(),
    addLogRecord: vi.fn(),
    getLogsForPhase: getLogsForPhaseMock,
    getAllLogs: getAllLogsMock,
    setActivePhase: vi.fn(),
    loadAllLogs: loadAllLogsMock,
    isLoadingLogScope: isLoadingLogScopeMock,
    clearLogs: vi.fn(),
  }),
}))

import { FullLogView } from '../FullLogView'
import * as logFormat from '../logFormat'
import { buildBeadSections } from '../logGroupingHelpers'

const writeTextMock = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve())

function makeLog(id: string, line: string, status: string, overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    id,
    entryId: id,
    line,
    source: 'system',
    status,
    timestamp: TEST.timestamp,
    audience: 'all',
    kind: 'milestone',
    streaming: false,
    op: 'append',
    ...overrides,
  }
}

function makeTicket(overrides: Omit<Partial<Ticket>, 'runtime'> & { runtime?: Omit<Partial<Ticket['runtime']>, 'beads'> & { beads?: RuntimeBeadInput[] } } = {}): Ticket {
  const runtimeOverrides = overrides.runtime ?? {}
  const defaultRuntime: Ticket['runtime'] = {
    baseBranch: 'main',
    currentBead: 1,
    completedBeads: 0,
    totalBeads: 0,
    percentComplete: 0,
    iterationCount: 0,
    maxIterations: null,
    maxIterationsPerBead: null,
    activeBeadId: null,
    activeBeadIteration: null,
    lastFailedBeadId: null,
    artifactRoot: `/tmp/${TEST.externalId}`,
    beads: [],
    candidateCommitSha: null,
    preSquashHead: null,
    finalTestStatus: 'pending',
  }

  return {
    id: TEST.ticketId,
    externalId: TEST.externalId,
    projectId: TEST.projectId,
    isDisplayOnlyMock: false,
    title: 'Ticket title',
    description: null,
    priority: 1,
    status: 'CODING',
    xstateSnapshot: null,
    branchName: null,
    currentBead: 1,
    totalBeads: 0,
    percentComplete: 0,
    errorMessage: null,
    lockedMainImplementer: null,
    lockedMainImplementerVariant: null,
    lockedInterviewQuestions: null,
    lockedCoverageFollowUpBudgetPercent: null,
    lockedMaxCoveragePasses: null,
    lockedCouncilMembers: [],
    lockedCouncilMemberVariants: null,
    availableActions: [],
    previousStatus: null,
    reviewCutoffStatus: null,
    startedAt: null,
    plannedDate: null,
    createdAt: TEST.timestamp,
    updatedAt: TEST.timestamp,
    implementationTiming: {
      activeDurationMs: 0,
      startedAt: null,
      lastPlannedBeadFinishedAt: null,
      manualQaFixDurationMs: 0,
      manualQaFixStartedAt: null,
      workspacePreparationDurationMs: 0,
      workspacePreparationStartedAt: null,
      finalTestingDurationMs: 0,
      finalTestingStartedAt: null,
      questionWaitingMs: 0,
    },
    ...overrides,
    runtime: {
      ...defaultRuntime,
      ...runtimeOverrides,
      beads: runtimeOverrides.beads?.map(makeRuntimeBead) ?? [],
    },
  }
}

async function renderWithTooltipProvider(ui: React.ReactElement) {
  const queryClient = createTestQueryClient()
  const rendered = render(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{children}</TooltipProvider>
      </QueryClientProvider>
    ),
  })
  await waitFor(() => expect(queryClient.isFetching()).toBe(0))
  return rendered
}

beforeAll(() => {
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: writeTextMock },
  })

  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    writable: true,
    value: (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    },
  })

  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    writable: true,
    value: () => {},
  })
})

beforeEach(() => {
  useTicketPhaseAttemptsMock.mockReturnValue({ data: undefined, isSuccess: false })
  getAllLogsMock.mockReset()
  getLogsForPhaseMock.mockReset()
  loadAllLogsMock.mockReset()
  isLoadingLogScopeMock.mockReset()
  isLoadingLogScopeMock.mockReturnValue(false)
  writeTextMock.mockClear()
})

describe('FullLogView', () => {
  it('never mounts every row of a large log, not even for the first render', async () => {
    getAllLogsMock.mockReturnValue(Array.from({ length: 250 }, (_, index) => makeLog(`bulk-${index}`, `[SYS] Bulk row ${index}`, 'CODING')))
    const formatTimestamp = vi.spyOn(logFormat, 'formatTimestamp')
    await renderWithTooltipProvider(<FullLogView />)

    expect(screen.getByTestId('virtualized-log-list')).toBeInTheDocument()
    expect(formatTimestamp.mock.calls.length).toBeLessThan(50)
    formatTimestamp.mockRestore()
  })

  it('loads lifecycle AI details only after its panel is opened', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('ai-1', '[MODEL] Done', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
        variant: 'high',
      }),
    ])
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/ai-details?')) {
        return createJsonResponse({
          scope: 'lifecycle',
          phase: null,
          phaseAttempt: null,
          modelId: null,
          summary: {
            turns: 1,
            sessions: 1,
            costUsd: 0.02,
            tokens: { total: 200, input: 150, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
            timingMs: { total: 2000, average: 2000, longest: 2000 },
            coverage: { costTurns: 1, tokenTurns: 1, timingTurns: 1 },
          },
          updatedAt: null,
        })
      }
      return createJsonResponse({ entries: [], olderCursor: null, hasOlder: false })
    })

    await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^AI/ })))
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('/ai-details?'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'AI details' }))

    expect(await screen.findByText('$0.02')).toBeInTheDocument()
    expect(screen.getByLabelText('AI details').closest('.sticky')).toHaveClass('sticky', 'top-0')
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/ai-details?scope=lifecycle'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    fetchSpy.mockRestore()
  })


  it('loads the skips panel only after it is opened, and counts a bulk action once', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/skips')) {
        return createJsonResponse({
          ticketId: TEST.ticketId,
          events: [
            {
              receiptId: 'skip-parent',
              actionId: 'bulk',
              parentActionId: null,
              surface: 'interview_all',
              itemId: null,
              itemType: 'interview_batch',
              isActionSummary: true,
              phase: 'WAITING_INTERVIEW_ANSWERS',
              phaseAttempt: 1,
              skippedAt: '2026-08-27T10:00:00.000Z',
              reason: 'Shipping before the demo.',
              supersedes: null,
              superseded: false,
            },
            {
              receiptId: 'skip-q01',
              actionId: 'bulk',
              parentActionId: null,
              surface: 'interview_all',
              itemId: 'Q01',
              itemType: 'interview_question',
              isActionSummary: false,
              phase: 'WAITING_INTERVIEW_ANSWERS',
              phaseAttempt: 1,
              skippedAt: '2026-08-27T10:00:00.000Z',
              reason: 'Answered in the ticket description.',
              supersedes: null,
              superseded: false,
            },
            {
              receiptId: 'skip-q02',
              actionId: 'bulk',
              parentActionId: null,
              surface: 'interview_all',
              itemId: 'Q02',
              itemType: 'interview_question',
              isActionSummary: false,
              phase: 'WAITING_INTERVIEW_ANSWERS',
              phaseAttempt: 1,
              skippedAt: '2026-08-27T10:00:00.000Z',
              reason: null,
              supersedes: null,
              superseded: false,
            },
          ],
          counts: { actions: 1, items: 2, itemsWithReason: 1, itemsWithoutReason: 1 },
        })
      }
      return createJsonResponse({ entries: [], olderCursor: null, hasOlder: false })
    })

    await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('/skips'))).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Skips' }))

    expect(await screen.findByText('Answered in the ticket description.')).toBeInTheDocument()
    expect(screen.getByText(/1 action · 2 items skipped · 1 with a reason · 1 without/)).toBeInTheDocument()
    // The bulk reason is stored on the summary row and nowhere else, so the
    // panel has to render that row or the reason is invisible everywhere.
    expect(screen.getByText('Shipping before the demo.')).toBeInTheDocument()
    expect(screen.getByText('2 items')).toBeInTheDocument()
    expect(screen.getByText('No reason given')).toBeInTheDocument()

    fetchSpy.mockRestore()
  })

  it('shows configured effort on lifecycle model tabs', async () => {
    const firstModel = 'openai/gpt-5.4'
    const secondModel = 'anthropic/claude-sonnet-4.6'
    getAllLogsMock.mockReturnValue([
      makeLog('first-ai', '[MODEL] First output', 'CODING', {
        source: `model:${firstModel}`,
        audience: 'ai',
        kind: 'text',
        modelId: firstModel,
        variant: 'medium',
      }),
      makeLog('second-ai', '[MODEL] Second output', 'CODING', {
        source: `model:${secondModel}`,
        audience: 'ai',
        kind: 'text',
        modelId: secondModel,
      }),
    ])

    await renderWithTooltipProvider(
      <FullLogView
        ticket={makeTicket({
          lockedMainImplementer: firstModel,
          lockedMainImplementerVariant: 'xhigh',
          lockedCouncilMembers: [secondModel],
          lockedCouncilMemberVariants: null,
        })}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Show models' }))
    expect(screen.getByTitle(`${firstModel} · Effort: xhigh`)).toBeInTheDocument()
    expect(screen.getByTitle(`${secondModel} · Effort: None (provider default)`)).toBeInTheDocument()
  })

  it('renders empty state when there are no logs', async () => {
    getAllLogsMock.mockReturnValue([])
    await renderWithTooltipProvider(<FullLogView />)
    expect(screen.getByText(/no log entries yet/i)).toBeTruthy()
  })

  it('shows a first-line indicator while loading older lifecycle logs', async () => {
    let resolveOlder!: (response: Response) => void
    const olderResponse = new Promise<Response>((resolve) => {
      resolveOlder = resolve
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => createJsonResponse({
        entries: [{
          type: 'info',
          phase: 'CODING',
          status: 'CODING',
          source: 'system',
          content: 'Newest lifecycle row.',
          entryId: 'lifecycle-newest',
          timestamp: '2026-03-13T10:00:02.000Z',
        }],
        olderCursor: 'lifecycle-older',
        hasOlder: true,
        totalEntries: 2000,
        totalTextLines: 4821,
      }))
      .mockImplementationOnce(() => olderResponse)

    try {
      await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)
      expect(await screen.findByText('Newest lifecycle row.')).toBeInTheDocument()
      const countTrigger = screen.getByRole('button', { name: '2,000 entries' })
      fireEvent.focus(countTrigger)
      await waitFor(() => {
        expect(screen.getAllByText('1 loaded · 1,999 remaining').length).toBeGreaterThan(0)
        expect(screen.getAllByText('4,821 text lines').length).toBeGreaterThan(0)
        expect(screen.getAllByText('Log Colors Legend').length).toBeGreaterThan(0)
      })

      const viewport = screen.getByTestId('log-viewport')
      viewport.scrollTop = 0
      fireEvent.scroll(viewport)

      expect(await screen.findByRole('status')).toHaveTextContent('Loading remaining logs')
      expect(fetchSpy).toHaveBeenNthCalledWith(
        2,
        `/api/tickets/${encodeURIComponent(TEST.ticketId)}/logs?scope=lifecycle&view=overview&limit=250&before=lifecycle-older`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )

      resolveOlder(new Response(JSON.stringify({
        entries: [],
        olderCursor: null,
        hasOlder: false,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      await waitFor(() => expect(screen.queryByText(/Loading remaining logs/)).not.toBeInTheDocument())
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('loads all older pages before going to the true top of Full Log', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => createJsonResponse({
        entries: [{
          type: 'info',
          phase: 'CODING',
          status: 'CODING',
          source: 'system',
          content: 'Newest row.',
          entryId: 'newest',
          timestamp: '2026-03-13T10:00:03.000Z',
        }],
        olderCursor: 'middle-cursor',
        hasOlder: true,
      }))
      .mockImplementationOnce(() => createJsonResponse({
        entries: [{
          type: 'info',
          phase: 'CODING',
          status: 'CODING',
          source: 'system',
          content: 'Middle row.',
          entryId: 'middle',
          timestamp: '2026-03-13T10:00:02.000Z',
        }],
        olderCursor: 'oldest-cursor',
        hasOlder: true,
      }))
      .mockImplementationOnce(() => createJsonResponse({
        entries: [{
          type: 'info',
          phase: 'DRAFT',
          status: 'DRAFT',
          source: 'system',
          content: 'Oldest row.',
          entryId: 'oldest',
          timestamp: '2026-03-13T10:00:01.000Z',
        }],
        olderCursor: null,
        hasOlder: false,
      }))

    try {
      await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)
      expect(await screen.findByText('Newest row.')).toBeInTheDocument()

      const viewport = screen.getByTestId('log-viewport')
      Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1000 })
      Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 100 })
      viewport.scrollTop = 400
      viewport.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
        if (typeof options === 'object' && typeof options.top === 'number') viewport.scrollTop = options.top
      })
      fireEvent.scroll(viewport)
      fireEvent.click(await screen.findByRole('button', { name: 'Go to top' }))

      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3))
      await waitFor(() => expect(screen.getByText('Oldest row.')).toBeInTheDocument())
      expect(viewport.scrollTop).toBe(0)
      expect(fetchSpy.mock.calls.map(([input]) => String(input))).toEqual(expect.arrayContaining([
        expect.stringContaining('before=middle-cursor'),
        expect.stringContaining('before=oldest-cursor'),
      ]))
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('lets a new history scope claim Go to top after the previous walk is canceled', async () => {
    let resolveFirstOlder!: (response: Response) => void
    const firstTicket = makeTicket()
    const secondTicket = makeTicket({ id: 'ticket-2' })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.includes('before=first-older')) {
        return new Promise<Response>((resolve) => { resolveFirstOlder = resolve })
      }
      if (url.includes('ticket-2') && url.includes('before=second-older')) {
        return createJsonResponse({ entries: [], olderCursor: null, hasOlder: false })
      }
      const isSecondTicket = url.includes('ticket-2')
      return createJsonResponse({
        entries: [{
          type: 'info',
          phase: 'CODING',
          status: 'CODING',
          source: 'system',
          content: isSecondTicket ? 'Second ticket row.' : 'First ticket row.',
          entryId: isSecondTicket ? 'second' : 'first',
          timestamp: '2026-03-13T10:00:03.000Z',
        }],
        olderCursor: isSecondTicket ? 'second-older' : 'first-older',
        hasOlder: true,
      })
    })

    try {
      const rendered = await renderWithTooltipProvider(<FullLogView ticket={firstTicket} />)
      expect(await screen.findByText('First ticket row.')).toBeInTheDocument()

      const viewport = screen.getByTestId('log-viewport')
      Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1000 })
      Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 100 })
      viewport.scrollTop = 400
      fireEvent.scroll(viewport)
      fireEvent.click(await screen.findByRole('button', { name: 'Go to top' }))
      await screen.findByRole('status')

      rendered.rerender(<FullLogView ticket={secondTicket} />)
      expect(await screen.findByText('Second ticket row.')).toBeInTheDocument()
      const secondGoToTop = await screen.findByRole('button', { name: 'Go to top' })
      await waitFor(() => expect(secondGoToTop).not.toBeDisabled())
      fireEvent.click(secondGoToTop)

      await waitFor(() => expect(fetchSpy.mock.calls.map(([input]) => String(input))).toEqual(
        expect.arrayContaining([expect.stringContaining('before=second-older')]),
      ))
      resolveFirstOlder(await createJsonResponse({ entries: [], olderCursor: null, hasOlder: false }))
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('shows a recovery error when a populated history cursor keeps expiring', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.includes('before=')) {
        return createJsonResponse({ code: 'LOG_CURSOR_EXPIRED', error: 'LOG_CURSOR_EXPIRED' }, 409)
      }
      const refreshed = fetchSpy.mock.calls.length > 1
      return createJsonResponse({
        entries: [{
          type: 'info',
          phase: 'CODING',
          status: 'CODING',
          source: 'system',
          content: refreshed ? 'Refreshed row.' : 'Initial row.',
          entryId: refreshed ? 'refreshed' : 'initial',
          timestamp: '2026-03-13T10:00:03.000Z',
        }],
        olderCursor: refreshed ? 'fresh-older' : 'initial-older',
        hasOlder: true,
      })
    })

    try {
      await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)
      const viewport = screen.getByTestId('log-viewport')
      Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1000 })
      Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 100 })
      viewport.scrollTop = 400
      fireEvent.scroll(viewport)
      fireEvent.click(await screen.findByRole('button', { name: 'Go to top' }))

      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('complete log history could not be refreshed'))
      expect(screen.getByText('Refreshed row.')).toBeInTheDocument()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('reaches the maximum bottom in Full Log', async () => {
    const scrollTo = vi.spyOn(HTMLElement.prototype, 'scrollTo').mockImplementation(() => {})
    getAllLogsMock.mockReturnValue([
      makeLog('first', '[SYS] First', 'DRAFT'),
      makeLog('last', '[SYS] Last', 'CODING'),
    ])
    await renderWithTooltipProvider(<FullLogView />)
    // The assistant launcher's marker stays mounted whether or not Back to
    // bottom is showing, so the launcher never moves with the scroll position.
    const marker = document.querySelector(`[${BACK_TO_BOTTOM_ANCHOR_ATTRIBUTE}]`)
    expect(marker).not.toBeNull()

    const viewport = screen.getByTestId('log-viewport')
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 100 })
    viewport.scrollTop = 400
    fireEvent.scroll(viewport)
    scrollTo.mockClear()
    expect(document.querySelector(`[${BACK_TO_BOTTOM_ANCHOR_ATTRIBUTE}]`)).toBe(marker)
    fireEvent.click(screen.getByRole('button', { name: 'Back to bottom' }))

    expect(screen.queryByRole('button', { name: 'Back to bottom' })).not.toBeInTheDocument()
    expect(document.querySelector(`[${BACK_TO_BOTTOM_ANCHOR_ATTRIBUTE}]`)).toBe(marker)
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'auto' })
    scrollTo.mockRestore()
  })

  it('shows pending feedback while exporting complete history for Copy all', async () => {
    let resolveExport!: (response: Response) => void
    const exportResponse = new Promise<Response>((resolve) => {
      resolveExport = resolve
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/logs/export?')) return exportResponse
      return createJsonResponse({
        entries: [{
          type: 'info',
          phase: 'CODING',
          status: 'CODING',
          source: 'system',
          content: 'Visible newest row.',
          entryId: 'visible-newest',
          timestamp: '2026-03-13T10:00:03.000Z',
        }],
        olderCursor: 'older-cursor',
        hasOlder: true,
      })
    })

    try {
      await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)
      expect(await screen.findByText('Visible newest row.')).toBeInTheDocument()
      const copyButton = screen.getByRole('button', { name: 'Copy all logs' })

      fireEvent.click(copyButton)
      expect(copyButton).toBeDisabled()
      expect(copyButton.querySelector('.animate-spin')).toBeInTheDocument()
      fireEvent.pointerMove(copyButton)
      expect((await screen.findAllByText('Preparing complete log history…')).length).toBeGreaterThan(0)

      resolveExport(new Response('[complete history]', { status: 200 }))
      await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith('[complete history]'))
      await waitFor(() => expect(copyButton).not.toBeDisabled())
      expect(fetchSpy.mock.calls.filter(([input]) => String(input).includes('/logs/export?'))).toHaveLength(1)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('renders the header with "Full Log" title', async () => {
    getAllLogsMock.mockReturnValue([])
    await renderWithTooltipProvider(<FullLogView />)
    expect(screen.getByText('Full Log')).toBeTruthy()
  })

  it('renders phase delimiters when status changes between entries', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('1', '[SYS] Scanning files', 'SCANNING_RELEVANT_FILES'),
      makeLog('2', '[SYS] Starting council', 'COUNCIL_DELIBERATING'),
      makeLog('3', '[MODEL] Draft output', 'COUNCIL_DELIBERATING'),
    ])
    await renderWithTooltipProvider(<FullLogView />)

    expect(screen.getByText('Scanning Relevant Files')).toBeTruthy()
    expect(screen.getByText('Council Drafting Questions')).toBeTruthy()
  })

  it('renders a second delimiter when the same status reappears after another', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('1', '[SYS] First coding run', 'CODING'),
      makeLog('2', '[ERROR] Blocked', 'BLOCKED_ERROR'),
      makeLog('3', '[SYS] Retry coding', 'CODING'),
    ])
    await renderWithTooltipProvider(<FullLogView />)

    const codingDelimiters = screen.getAllByText(/Implementing/)
    expect(codingDelimiters).toHaveLength(2)
  })

  it('renders completed beads and the active bead as separate sections in coding runs', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('b1-start', '[SYS] Executing bead bead-1: First bead', 'CODING'),
      makeLog('b1-output', '[MODEL] bead 1 output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
      makeLog('b2-start', '[SYS] Executing bead bead-2: Second bead', 'CODING'),
      makeLog('b2-output', '[MODEL] bead 2 output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
      makeLog('b3-start', '[SYS] Executing bead bead-3: Third bead', 'CODING'),
      makeLog('b3-output', '[MODEL] bead 3 output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
      makeLog('b4-start', '[SYS] Executing bead bead-4: Fourth bead', 'CODING'),
      makeLog('b4-output', '[MODEL] bead 4 output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
    ])

    await renderWithTooltipProvider(
      <FullLogView
        ticket={makeTicket({
          currentBead: 3,
          totalBeads: 4,
          runtime: {
            currentBead: 3,
            totalBeads: 4,
            activeBeadId: 'bead-3',
            beads: [
              { id: 'bead-1', title: 'First bead', status: 'done', iteration: 1 },
              { id: 'bead-2', title: 'Second bead', status: 'done', iteration: 1 },
              { id: 'bead-3', title: 'Third bead', status: 'in_progress', iteration: 1 },
              { id: 'bead-4', title: 'Fourth bead', status: 'pending', iteration: 0 },
            ],
          },
        })}
      />,
    )

    expect(screen.getByText('Implementing')).toBeTruthy()
    expect(screen.getByText('Bead 1/4')).toBeTruthy()
    expect(screen.getByText('Bead 2/4')).toBeTruthy()
    expect(screen.getByText('Bead 3/4')).toBeTruthy()
    expect(screen.queryByText('Bead 4/4')).toBeNull()
  })

  it('uses the base implementing label in Full Log for coding runs', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('1', '[SYS] Plain coding entry', 'CODING'),
    ])

    await renderWithTooltipProvider(
      <FullLogView
        ticket={makeTicket({
          currentBead: 3,
          totalBeads: 4,
          runtime: {
            currentBead: 3,
            totalBeads: 4,
            activeBeadId: 'bead-3',
          },
        })}
      />,
    )

    expect(screen.getByText('Implementing')).toBeTruthy()
    expect(screen.queryByText('Implementing (Bead 3/4)')).toBeNull()
  })

  it('renders all filter tabs', async () => {
    getAllLogsMock.mockReturnValue([])
    await renderWithTooltipProvider(<FullLogView />)

    for (const tab of ['ALL', 'SYS', 'AI', 'ERROR', 'DEBUG']) {
      expect(screen.getByRole('button', { name: tab })).toBeTruthy()
    }
  })

  it('loads normal lifecycle logs on open and detail channels only when their tabs are selected', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('sys-1', '[SYS] System event', 'CODING'),
      makeLog('ai-1', '[MODEL] First output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
      makeLog('ai-2', '[MODEL] Second output', 'DRAFTING_PRD', {
        source: 'model:anthropic/claude-sonnet-4',
        audience: 'ai',
        kind: 'text',
        modelId: 'anthropic/claude-sonnet-4',
      }),
    ])
    await renderWithTooltipProvider(<FullLogView />)

    expect(loadAllLogsMock).toHaveBeenCalledWith()
    expect(loadAllLogsMock).not.toHaveBeenCalledWith({ channel: 'debug' })
    expect(loadAllLogsMock).not.toHaveBeenCalledWith({ channel: 'ai' })

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'AI' })))

    expect(loadAllLogsMock).toHaveBeenLastCalledWith({ channel: 'ai' })
    expect(screen.getByText(/First output/i)).toBeTruthy()
    expect(screen.queryByText(/System event/i)).toBeNull()

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'DEBUG' })))

    expect(loadAllLogsMock).toHaveBeenCalledWith({ channel: 'all' })
  })

  it('filters logs when a tab is selected', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('1', '[SYS] System event', 'CODING', { source: 'system', audience: 'all', kind: 'milestone' }),
      makeLog('2', '[ERROR] Something failed', 'CODING', { source: 'error', audience: 'all', kind: 'error' }),
      makeLog('3', '[SYS] Another event', 'CODING', { source: 'system', audience: 'all', kind: 'milestone' }),
    ])
    await renderWithTooltipProvider(<FullLogView />)

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'ERROR' })))
    expect(screen.getByText('1 entry')).toBeTruthy()
  })

  it('shows non-error command chatter in SYS in the full log view', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('probe', '[CMD] $ git rev-parse --abbrev-ref HEAD  →  master', 'DRAFT', {
        source: 'system',
      }),
      makeLog('worktree', '[CMD] $ git worktree add /tmp/wt LTL-5  →  Preparing worktree', 'DRAFT', {
        source: 'system',
      }),
      makeLog('sys', '[SYS] Start requested.', 'DRAFT'),
    ])

    await renderWithTooltipProvider(<FullLogView />)

    expect(screen.queryByText(/rev-parse --abbrev-ref HEAD/i)).toBeNull()
    expect(screen.queryByText(/worktree add/i)).toBeNull()

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'SYS' })))

    expect(screen.getByText(/rev-parse --abbrev-ref HEAD/i)).toBeTruthy()
    expect(screen.getByText(/worktree add/i)).toBeTruthy()
    expect(screen.getByText(/Start requested/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Show commands' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'CMD' })))

    expect(screen.getByText(/rev-parse --abbrev-ref HEAD/i)).toBeTruthy()
    expect(screen.getByText(/worktree add/i)).toBeTruthy()
  })

  it('shows real command failures in ALL and ERROR while keeping benign probe misses out of ERROR in the full log view', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('probe-error', '[CMD] $ git symbolic-ref --quiet --short refs/remotes/origin/HEAD  →  origin/HEAD not set', 'DRAFT', {
        source: 'system',
        kind: 'error',
      }),
      makeLog('real-cmd-error', '[CMD] $ git merge --no-edit LTL-5  →  error: merge conflict', 'DRAFT', {
        source: 'error',
        kind: 'error',
      }),
    ])

    await renderWithTooltipProvider(<FullLogView />)

    expect(screen.getByText(/merge --no-edit/i)).toBeTruthy()
    expect(screen.queryByText(/origin\/HEAD not set/i)).toBeNull()

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'ERROR' })))

    expect(screen.queryByText(/origin\/HEAD not set/i)).toBeNull()
    expect(screen.getByText(/merge --no-edit/i)).toBeTruthy()
  })

  it('keeps staged diff probes out of ERROR even when older logs tagged them as errors', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('probe-error', '[CMD] $ git diff --cached --quiet  →  error: exit code 1', 'CODING', {
        source: 'system',
        kind: 'error',
      }),
      makeLog('real-cmd-error', '[CMD] $ git commit -m test  →  error: author identity unknown', 'CODING', {
        source: 'error',
        kind: 'error',
      }),
    ])

    await renderWithTooltipProvider(<FullLogView />)

    expect(screen.getByText(/commit -m test/i)).toBeTruthy()
    expect(screen.queryByText(/diff --cached --quiet/i)).toBeNull()

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'ERROR' })))

    expect(screen.getByText(/commit -m test/i)).toBeTruthy()
    expect(screen.queryByText(/diff --cached --quiet/i)).toBeNull()
  })

  it('shows model tabs from the AI tab and filters by selected model', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('1', '[MODEL] First output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
      makeLog('2', '[MODEL] Second output', 'DRAFTING_PRD', {
        source: 'model:anthropic/claude-sonnet-4',
        audience: 'ai',
        kind: 'text',
        modelId: 'anthropic/claude-sonnet-4',
      }),
    ])

    await renderWithTooltipProvider(<FullLogView />)

    fireEvent.click(screen.getByRole('button', { name: 'Show models' }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /gpt-5\.4/i })))

    expect(loadAllLogsMock).toHaveBeenLastCalledWith({ channel: 'ai' })
    expect(screen.getByText('1 entry')).toBeTruthy()
    expect(screen.getByText(/First output/)).toBeTruthy()
    expect(screen.queryByText(/Second output/)).toBeNull()
  })

  it('preserves bead section headers in AI view even when bead-start markers are filtered out', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('b1-start', '[SYS] Executing bead bead-1: First bead', 'CODING'),
      makeLog('b1-output', '[MODEL] bead 1 output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
      makeLog('b2-start', '[SYS] Executing bead bead-2: Second bead', 'CODING'),
      makeLog('b2-output', '[MODEL] bead 2 output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
    ])

    await renderWithTooltipProvider(
      <FullLogView
        ticket={makeTicket({
          currentBead: 2,
          totalBeads: 2,
          runtime: {
            currentBead: 2,
            totalBeads: 2,
            activeBeadId: 'bead-2',
            beads: [
              { id: 'bead-1', title: 'First bead', status: 'done', iteration: 1 },
              { id: 'bead-2', title: 'Second bead', status: 'in_progress', iteration: 1 },
            ],
          },
        })}
      />,
    )

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'AI > gpt-5.4' })))

    expect(screen.getByText('Bead 1/2')).toBeTruthy()
    expect(screen.getByText('Bead 2/2')).toBeTruthy()
    expect(screen.queryByText(/Executing bead bead-1/i)).toBeNull()
  })

  it('collapses single-model AI tabs into one combined AI model tab', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('1', '[MODEL] First output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
    ])

    await renderWithTooltipProvider(<FullLogView />)

    expect(screen.getByRole('button', { name: 'AI > gpt-5.4' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Show models' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'AI' })).toBeNull()

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'AI > gpt-5.4' })))
    expect(screen.getByText(/First output/)).toBeTruthy()
  })

  it('shows the correct total entry count', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('1', '[SYS] Event 1', 'CODING'),
      makeLog('2', '[SYS] Event 2', 'CODING'),
      makeLog('3', '[SYS] Event 3', 'DRAFTING_PRD'),
    ])
    await renderWithTooltipProvider(<FullLogView />)

    expect(screen.getByText('3 entries')).toBeTruthy()
  })

  it('keeps coding preamble entries above the first bead section', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('pre', '[SYS] Preparing coding context', 'CODING'),
      makeLog('b1-start', '[SYS] Executing bead bead-1: First bead', 'CODING'),
      makeLog('b1-output', '[MODEL] bead 1 output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
    ])

    await renderWithTooltipProvider(
      <FullLogView
        ticket={makeTicket({
          currentBead: 1,
          totalBeads: 2,
          runtime: {
            currentBead: 1,
            totalBeads: 2,
            activeBeadId: 'bead-1',
            beads: [
              { id: 'bead-1', title: 'First bead', status: 'in_progress', iteration: 1 },
              { id: 'bead-2', title: 'Second bead', status: 'pending', iteration: 0 },
            ],
          },
        })}
      />,
    )

    const preambleNode = screen.getByText(/Preparing coding context/i)
    const beadLabelNode = screen.getByText('Bead 1/2')
    expect(Boolean(preambleNode.compareDocumentPosition(beadLabelNode) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
  })

  it('keeps separate implementing sections across retry runs', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('b1-start', '[SYS] Executing bead bead-1: First bead', 'CODING'),
      makeLog('b1-output', '[MODEL] bead 1 output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
      makeLog('blocked', '[ERROR] Bead failed', 'BLOCKED_ERROR', {
        source: 'error',
        kind: 'error',
      }),
      makeLog('b2-start', '[SYS] Executing bead bead-2: Second bead', 'CODING'),
      makeLog('b2-output', '[MODEL] bead 2 output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
    ])

    await renderWithTooltipProvider(
      <FullLogView
        ticket={makeTicket({
          status: 'CODING',
          currentBead: 2,
          totalBeads: 2,
          runtime: {
            currentBead: 2,
            totalBeads: 2,
            activeBeadId: 'bead-2',
            beads: [
              { id: 'bead-1', title: 'First bead', status: 'done', iteration: 1 },
              { id: 'bead-2', title: 'Second bead', status: 'in_progress', iteration: 1 },
            ],
          },
        })}
      />,
    )

    expect(screen.getAllByText('Implementing')).toHaveLength(2)
    expect(screen.getByText('Bead 1/2')).toBeTruthy()
    expect(screen.getByText('Bead 2/2')).toBeTruthy()
  })

  it('gives repeated bead sections unique attempt-scoped keys', () => {
    const first = makeLog('bead-start', '[SYS] Executing bead bead-1: First attempt', 'CODING', {
      phaseAttempt: 1,
    })
    const retry = makeLog('bead-start', '[SYS] Executing bead bead-1: Retry attempt', 'CODING', {
      phaseAttempt: 2,
    })
    const entries = [first, retry]
    const result = buildBeadSections(entries, new Set(entries.map(getLogEntryIdentity)))

    expect(result?.beadSections).toHaveLength(2)
    expect(new Set(result?.beadSections.map((section) => section.sectionKey)).size).toBe(2)
  })

  it('falls back to an unsplit coding section when no bead-start marker exists', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('plain-1', '[SYS] Running coding without bead marker', 'CODING'),
      makeLog('plain-2', '[MODEL] Plain coding output', 'CODING', {
        source: 'model:openai/gpt-5.4',
        audience: 'ai',
        kind: 'text',
        modelId: 'openai/gpt-5.4',
      }),
    ])

    await renderWithTooltipProvider(
      <FullLogView
        ticket={makeTicket({
          currentBead: 1,
          totalBeads: 2,
          runtime: {
            currentBead: 1,
            totalBeads: 2,
            activeBeadId: 'bead-1',
          },
        })}
      />,
    )

    expect(screen.getByText('Implementing')).toBeTruthy()
    expect(screen.getByText(/Running coding without bead marker/i)).toBeTruthy()
    expect(screen.queryByText(/^Bead \d+\/\d+$/i)).toBeNull()
  })

  it('renders log entries using LogEntryRow with sequential indices', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('a', '[SYS] First', 'SCANNING_RELEVANT_FILES'),
      makeLog('b', '[SYS] Second', 'COUNCIL_DELIBERATING'),
    ])
    await renderWithTooltipProvider(<FullLogView />)

    // LogEntryRow renders index+1 padded to 3 chars
    expect(screen.getByText('1')).toBeTruthy()
    expect(screen.getByText('2')).toBeTruthy()
  })

  it('includes status name in copy text', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('1', '[SYS] Start', 'CODING', { timestamp: TEST.timestamp }),
    ])
    await renderWithTooltipProvider(<FullLogView />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy all logs' }))
      await Promise.resolve()
    })
    expect(writeTextMock).toHaveBeenCalledTimes(1)
    const copiedText = writeTextMock.mock.calls[0]![0] as string
    expect(copiedText).toContain('[CODING]')
    expect(copiedText).toContain('[SYS] Start')
  })

  it('shows the current activity strip below the toolbar and above the full log body', async () => {
    useTicketPhaseAttemptsMock.mockReturnValue({ data: [{ state: 'active', attemptNumber: 1 }], isSuccess: true, isFetching: false })
    const prompt = makeLog('prompt-1', '[PROMPT] openai/gpt-5-codex prompt #1\nImplement bead 2.', 'CODING', {
        source: 'model:openai/gpt-5-codex',
        audience: 'ai',
        kind: 'prompt',
        modelId: 'openai/gpt-5-codex',
        sessionId: 'ses_full_current',
        beadId: 'bead-2',
      })
    getAllLogsMock.mockReturnValue([prompt])
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(input => {
      const url = new URL(String(input), 'http://localhost')
      return createJsonResponse({
        entries: url.searchParams.get('view') === 'activity' ? [{ ...prompt, content: prompt.line }] : [],
        hasOlder: false,
      })
    })

    await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)

    const strip = screen.getByRole('status', { name: 'Current activity' })
    const viewport = screen.getByTestId('log-viewport')

    expect(strip).toHaveTextContent(/Waiting for first model activity/i)
    expect(strip).toHaveTextContent(/session ses_full_current/i)
    expect(strip).toHaveTextContent(/bead bead-2/i)
    expect(Boolean(strip.compareDocumentPosition(viewport) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    fetchSpy.mockRestore()
  })

  it('does not show stale near-timeout activity from older phases in the full log view', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('prompt-old-prd', '[PROMPT] openai/gpt-5-codex prompt #1\nDraft the PRD.', 'DRAFTING_PRD', {
        source: 'model:openai/gpt-5-codex',
        audience: 'ai',
        kind: 'prompt',
        modelId: 'openai/gpt-5-codex',
        sessionId: 'ses_old_prd',
        timeoutMs: 100_000,
        deadlineAt: '2026-03-10T10:01:40.000Z',
        timeoutKind: 'ai_response',
      }),
    ])

    await renderWithTooltipProvider(<FullLogView ticket={makeTicket({ status: 'CODING' })} />)

    expect(screen.queryByRole('status', { name: 'Current activity' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Approaching timeout/i)).not.toBeInTheDocument()
  })

  it('restores current-attempt activity after reload and keeps it when filters change', async () => {
    useTicketPhaseAttemptsMock.mockReturnValue({ data: [{ state: 'active', attemptNumber: 2 }], isSuccess: true })
    getAllLogsMock.mockReturnValue([
      makeLog('archived-prompt', '[PROMPT] An earlier attempt.', 'CODING', {
        source: 'model:provider/old', audience: 'ai', kind: 'prompt', modelId: 'provider/old', sessionId: 'ses_old', phaseAttempt: 1,
      }),
    ])
    const prompt = makeLog('current-prompt', '[PROMPT] Current attempt.', 'CODING', {
      source: 'model:provider/current', audience: 'ai', kind: 'prompt', modelId: 'provider/current', sessionId: 'ses_current', phaseAttempt: 2,
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(input => {
      const url = new URL(String(input), 'http://localhost')
      return createJsonResponse({
        entries: url.searchParams.get('view') === 'activity' ? [{ ...prompt, content: prompt.line }] : [],
        hasOlder: false,
      })
    })
    try {
      await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)
      const strip = screen.getByRole('status', { name: 'Current activity' })
      expect(strip).toHaveTextContent('ses_current')
      expect(strip).not.toHaveTextContent('ses_old')
      for (const name of ['ERROR', 'SYS', 'AI', 'DEBUG']) {
        await act(async () => fireEvent.click(screen.getByRole('button', { name: name === 'AI' ? /^AI(?: >|$)/ : name })))
        expect(screen.getByRole('status', { name: 'Current activity' })).toHaveTextContent('ses_current')
      }
      const activityRequests = fetchSpy.mock.calls.map(([input]) => new URL(String(input), 'http://localhost'))
        .filter(url => url.searchParams.get('view') === 'activity')
      expect(activityRequests).toHaveLength(1)
      const [activityRequest] = activityRequests
      if (!activityRequest) throw new Error('Expected one activity request')
      expect(activityRequest.searchParams.get('scope')).toBe('phase')
      expect(activityRequest.searchParams.get('phase')).toBe('CODING')
      expect(activityRequest.searchParams.get('phaseAttempt')).toBe('2')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('suppresses current activity until the active attempt is known', async () => {
    getAllLogsMock.mockReturnValue([
      makeLog('archived-prompt', '[PROMPT] An earlier attempt.', 'CODING', {
        source: 'model:provider/old', audience: 'ai', kind: 'prompt', modelId: 'provider/old', sessionId: 'ses_old', phaseAttempt: 1,
      }),
    ])
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse({ entries: [], hasOlder: false }))
    try {
      await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)
      expect(screen.queryByRole('status', { name: 'Current activity' })).not.toBeInTheDocument()
      expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('view=activity'))).toBe(false)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('does not reuse a cached active attempt while its current version is refreshing', async () => {
    useTicketPhaseAttemptsMock.mockReturnValue({ data: [{ state: 'active', attemptNumber: 1 }], isSuccess: true, isFetching: true })
    getAllLogsMock.mockReturnValue([
      makeLog('archived-prompt', '[PROMPT] An earlier attempt.', 'CODING', {
        source: 'model:provider/old', audience: 'ai', kind: 'prompt', modelId: 'provider/old', sessionId: 'ses_old', phaseAttempt: 1,
      }),
    ])
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => createJsonResponse({ entries: [], hasOlder: false }))
    try {
      const rendered = await renderWithTooltipProvider(<FullLogView ticket={makeTicket()} />)
      expect(screen.queryByRole('status', { name: 'Current activity' })).not.toBeInTheDocument()
      expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('view=activity'))).toBe(false)
      useTicketPhaseAttemptsMock.mockReturnValue({ data: [{ state: 'active', attemptNumber: 2 }], isSuccess: true, isFetching: false })
      rendered.rerender(<FullLogView ticket={makeTicket()} />)
      await waitFor(() => expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('view=activity'))).toBe(true))
      expect(screen.queryByRole('status', { name: 'Current activity' })).not.toBeInTheDocument()
      expect(fetchSpy.mock.calls.filter(([input]) => String(input).includes('view=activity')).every(([input]) => String(input).includes('phaseAttempt=2'))).toBe(true)
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
