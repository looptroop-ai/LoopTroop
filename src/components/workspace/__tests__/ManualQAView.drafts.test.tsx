import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Fragment, StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DRAFT_AUTOSAVE_DEBOUNCE_MS } from '@/lib/constants'
import { makeTicket } from '@/test/factories'
import type { ManualQaRound } from '@/hooks/useManualQA'

const round = {
  version: 1,
  status: 'waiting',
  checklistHash: 'a'.repeat(64),
  checklist: {
    schemaVersion: 1,
    version: 1,
    items: [{
      id: 'item-1', lineageId: 'checkout', title: 'Submit checkout', source: 'prd', behavior: 'It can be submitted.',
      severity: 'required', prerequisites: [], actions: ['Press submit.'], expectedResult: 'Confirmed.', prdRefs: [],
    }],
  },
  coverage: [],
  coverageSummary: {
    coveredCount: 0, partiallyCoveredCount: 0, uncoveredCount: 0, notApplicableCount: 0,
    sourceItemCounts: { prd: 0, bead: 0, previousQa: 0, implementationDiff: 0 },
  },
  evidence: [],
  draftRevision: 0,
} as unknown as ManualQaRound
let currentRound = round
let index = { activeVersion: 1, versions: [{ version: 1, status: 'waiting', artifactAvailable: true, phaseAttempt: 1 }] }

vi.mock('@/hooks/useTicketArtifacts', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useTicketArtifacts')>(),
  useTicketArtifacts: () => ({ artifacts: [] }),
}))
vi.mock('@/hooks/useProjects', () => ({ useProjects: () => ({ data: [] }) }))
vi.mock('@/hooks/useProfile', () => ({ useProfile: () => ({ data: undefined }) }))
vi.mock('../CollapsiblePhaseLogSection', () => ({ CollapsiblePhaseLogSection: () => null }))
vi.mock('@/hooks/useManualQA', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useManualQA')>(),
  useManualQaIndex: () => ({ data: index, refetch: vi.fn() }),
  useManualQaRound: (_ticketId: string, version: number) => ({
    data: version === currentRound.version ? currentRound : { ...round, version, status: 'complete' },
    refetch: vi.fn(),
  }),
}))

import { UI_STATE_READ_TIMEOUT_MS } from '../approvalHooks'
import { ManualQAView } from '../ManualQAView'

const OTHER_TAB = { results: { 'item-1': { itemId: 'item-1', status: 'fail', observation: 'typed in the other tab' } } }

// The real draft hooks against a stand-in for the server's revision check.
describe('Manual QA drafts shared with another tab', () => {
  const server = { revision: 0, data: null as unknown }
  let requests: string[]
  let submitted: unknown
  let releaseWrites: () => void
  let writesHeld: Promise<void>
  let client: QueryClient
  let ticketId = 0

  const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
  let rerenderView = () => {}
  const open = (Mode: typeof Fragment | typeof StrictMode = Fragment) => {
    const ticket = makeTicket({
      id: `drafts-${ticketId}`,
      status: 'WAITING_MANUAL_QA',
      manualQa: {
        activeVersion: 1, completedRoundCount: 0, latestOutcome: null,
        artifactAvailability: { checklist: true, results: false, coverage: true, summary: false },
      },
    })
    const tree = () => <Mode><QueryClientProvider client={client}><ManualQAView ticket={{ ...ticket }} /></QueryClientProvider></Mode>
    const view = render(tree())
    rerenderView = () => view.rerender(tree())
    return view
  }
  const hold = (read: (signal?: AbortSignal | null) => Promise<Response>) => {
    const respond = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation((url, init) => (init?.method ? respond(url, init) : read(init?.signal)))
  }
  const saveFromOtherTab = () => { server.revision += 1; server.data = OTHER_TAB }

  beforeEach(() => {
    vi.useFakeTimers()
    // Remembered revisions outlive a view, so every test uses its own ticket.
    ticketId += 1
    currentRound = round
    Object.assign(server, { revision: 1, data: { results: {} } })
    requests = []
    writesHeld = Promise.resolve()
    releaseWrites = () => {}
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      const state = () => ({ exists: true, ...server, clientRevision: null, updatedAt: null })
      if (!init?.method) return Response.json(state())
      const body = JSON.parse(String(init.body)) as { data: unknown; draft?: unknown; expectedRevision?: number; expectedDraftRevision?: number }
      if (!String(url).endsWith('/ui-state')) {
        const accepted = body.expectedDraftRevision === server.revision
        requests.push(accepted ? 'submit accepted' : 'submit rejected')
        submitted = body.draft
        return accepted ? Response.json({}) : Response.json({ error: 'Manual QA draft revision conflict; reload the latest state.' }, { status: 409 })
      }
      await writesHeld
      if (body.expectedRevision !== server.revision) {
        requests.push('conflict')
        return Response.json({ conflict: true, ...state() }, { status: 409 })
      }
      server.revision += 1
      server.data = body.data
      requests.push('saved')
      return Response.json({ success: true, revision: server.revision, clientRevision: null, updatedAt: null })
    }))
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it.each(['edits again', 'leaves'])('keeps the other draft when the user %s after a conflict', async (action) => {
    const view = open()
    await settle()
    saveFromOtherTab()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(requests).toEqual(['conflict'])

    fireEvent.click(screen.getByRole('button', { name: 'Fail' }))
    expect(screen.getByRole('button', { name: /reload latest draft/i })).toBeInTheDocument()
    if (action === 'leaves') view.unmount()
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS * 2)

    expect(requests).toEqual(['conflict'])
    expect(server.data).toEqual(OTHER_TAB)
  })

  it('keeps the other draft when the user leaves while the conflicting save is under way', async () => {
    const view = open()
    await settle()
    saveFromOtherTab()
    writesHeld = new Promise((resolve) => { releaseWrites = resolve })
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    fireEvent.click(screen.getByRole('button', { name: 'Fail' }))
    view.unmount()
    releaseWrites()
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)

    expect(requests).toEqual(['conflict'])
    expect(server.data).toEqual(OTHER_TAB)
  })

  it('shows the other draft on return when the save on leaving conflicted', async () => {
    const view = open()
    await settle()
    saveFromOtherTab()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    view.unmount()
    await settle()
    open()
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS * 2)

    expect(requests).toEqual(['conflict'])
    expect(server.data).toEqual(OTHER_TAB)
    expect(screen.getByDisplayValue('typed in the other tab')).toBeInTheDocument()
  })

  it('does not move the revision of a submission when the user edits and leaves while its draft is saved', async () => {
    const view = open()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    writesHeld = new Promise((resolve) => { releaseWrites = resolve })
    fireEvent.click(screen.getByRole('button', { name: 'Submit QA' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Fail' }))
    view.unmount()
    releaseWrites()
    await settle()

    expect(requests).toEqual(['saved', 'submit accepted'])
  })

  it('keeps the results when the user leaves during a submission whose draft save then fails', async () => {
    const view = open()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    writesHeld = new Promise((_, reject) => { releaseWrites = () => { writesHeld = Promise.resolve(); reject(new Error('offline')) } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit QA' }))
    await settle()
    view.unmount()
    releaseWrites()
    await settle()

    expect(requests).toEqual(['saved'])
    expect(server.data).toMatchObject({ results: { 'item-1': { status: 'pass' } } })
  })

  it('protects the other draft when the page stays open after its leave-time save conflicted', async () => {
    open()
    await settle()
    saveFromOtherTab()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    act(() => { window.dispatchEvent(new Event('beforeunload')) })
    await settle()
    expect(screen.getByRole('button', { name: /reload latest draft/i })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Fail' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS * 2)

    expect(requests).toEqual(['conflict'])
    expect(server.data).toEqual(OTHER_TAB)
  })

  it('keeps the results when the user opens an older round during a submission that then fails', async () => {
    const singleRound = index
    index = { activeVersion: 2, versions: [{ ...index.versions[0]!, status: 'complete' }, { ...index.versions[0]!, version: 2 }] }
    currentRound = { ...round, version: 2 }
    let failSubmit = () => {}
    const respond = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation((url, init) => {
      if (!init?.method && String(url).includes('v1')) return Promise.resolve(Response.json({ exists: true, data: { results: {} }, revision: 7, clientRevision: null, updatedAt: null }))
      return init?.method && !String(url).endsWith('/ui-state')
        ? new Promise((_, reject) => { failSubmit = () => reject(new Error('offline')) })
        : respond(url, init)
    })
    try {
      open()
      await settle()
      fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
      fireEvent.click(screen.getByRole('button', { name: 'Submit QA' }))
      await settle()
      fireEvent.click(screen.getByRole('button', { name: 'Fail' }))
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '1' } })
      await settle()
      failSubmit()
      await settle()

      expect(server.data).toMatchObject({ results: { 'item-1': { status: 'fail' } } })
    } finally {
      index = singleRound
    }
  })

  it('does not put back older results when a newer view saved before the submission failed', async () => {
    let failSubmit = () => {}
    const respond = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation((url, init) => (init?.method && !String(url).endsWith('/ui-state')
      ? new Promise((_, reject) => { failSubmit = () => reject(new Error('offline')) })
      : respond(url, init)))
    const view = open()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit QA' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Fail' }))
    view.unmount()

    open()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Fail' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(server.data).toMatchObject({ results: { 'item-1': { status: 'pass' } } })
    failSubmit()
    await settle()

    expect(server.data).toMatchObject({ results: { 'item-1': { status: 'pass' } } })
  })

  it('shows and keeps a draft another tab saved while this view was closed', async () => {
    const view = open()
    await settle()
    view.unmount()
    saveFromOtherTab()
    // Past the query's stale time, so opening again reads the server in the background.
    await settle(60_000)
    open()
    await settle()
    expect(screen.getByDisplayValue('typed in the other tab')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(server.data).toMatchObject({ results: { 'item-1': { status: 'pass', observation: 'typed in the other tab' } } })
  })

  it.each(['fails', 'never answers'])('shows the cached draft, and keeps the other one, when the refetch %s', async (how) => {
    server.data = { results: { 'item-1': { itemId: 'item-1', status: 'fail', observation: 'cached' } } }
    const first = open()
    await settle()
    first.unmount()
    saveFromOtherTab()
    await settle(60_000)
    hold((signal) => how === 'fails'
      ? Promise.reject(new TypeError('Failed to fetch'))
      : new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)) }))
    open()
    await settle(how === 'fails' ? 0 : UI_STATE_READ_TIMEOUT_MS)
    expect(screen.getByDisplayValue('cached')).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(requests).toEqual(['conflict'])
    expect(server.data).toEqual(OTHER_TAB)
  })

  it('does not lock the checklist when the first read of the saved draft never answers', async () => {
    server.data = OTHER_TAB
    hold((signal) => new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)) }))
    open()
    await settle(UI_STATE_READ_TIMEOUT_MS)
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)

    expect(requests).toEqual(['conflict'])
    expect(server.data).toEqual(OTHER_TAB)
    expect(screen.getByRole('button', { name: /reload latest draft/i })).toBeInTheDocument()
  })

  it('leaves typed text, focus and controls alone during a later background refetch', async () => {
    server.data = OTHER_TAB
    open()
    await settle()
    const field = screen.getByDisplayValue('typed in the other tab')
    field.focus()
    fireEvent.change(field, { target: { value: 'being typed' } })
    let respond = () => {}
    hold(() => new Promise((resolve) => { respond = () => resolve(Response.json({ exists: true, ...server, clientRevision: null, updatedAt: null })) }))
    act(() => { void client.invalidateQueries({ queryKey: ['ticket-ui-state'] }) })
    await settle()
    expect(client.isFetching({ queryKey: ['ticket-ui-state'] })).toBe(1)
    const untouched = () => {
      expect(field).toHaveFocus()
      expect(field).toBeEnabled()
      expect(field).toHaveValue('being typed')
    }
    untouched()
    respond()
    await settle()
    untouched()
  })

  // What the ticket stream does after a gap: it reads everything again.
  const reconnect = async () => {
    act(() => { void client.invalidateQueries() })
    await settle()
  }
  /** Renders the view again so that it takes the new round, without reading the draft. */
  const showCurrentRound = async () => {
    act(() => { rerenderView() })
    await settle()
  }
  const reload = () => screen.queryByRole('button', { name: /reload latest draft/i })

  it('keeps unsaved results and the other draft when a reconnect finds one', async () => {
    open()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    saveFromOtherTab()
    await reconnect()
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS * 2)
    expect(server.data).toEqual(OTHER_TAB)
    expect(screen.getByRole('button', { name: 'Pass' })).toHaveAttribute('data-selected', 'true')

    // Reloading ends the conflict for good: the next results are saved and submitted.
    fireEvent.click(reload()!)
    await settle()
    expect(screen.getByDisplayValue('typed in the other tab')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(reload()).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Submit QA' }))
    await settle()
    expect(requests).toEqual(['saved', 'submit accepted'])
  })

  it('shows the other draft after a reconnect when nothing here is unsaved', async () => {
    open()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    saveFromOtherTab()
    await reconnect()
    expect(screen.getByDisplayValue('typed in the other tab')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Submit QA' }))
    await settle()
    expect(requests).toEqual(['saved', 'submit accepted'])
    expect(submitted).toMatchObject({ results: [{ observation: 'typed in the other tab' }] })
  })

  it('reads the draft again when the round reports a newer one', async () => {
    open()
    await settle()
    saveFromOtherTab()
    currentRound = { ...round, draftRevision: server.revision }
    await showCurrentRound()
    expect(screen.getByDisplayValue('typed in the other tab')).toBeInTheDocument()
  })

  it('can resume a submission another tab started from a newer draft', async () => {
    open()
    await settle()
    saveFromOtherTab()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(reload()).toBeInTheDocument()

    currentRound = { ...round, draftRevision: server.revision, operation: { actionId: 'submit-1', operationType: 'submit', state: 'failed', status: 'failed' } } as ManualQaRound
    await showCurrentRound()
    fireEvent.click(screen.getByRole('button', { name: /resume/i }))
    await settle()
    expect(requests).toEqual(['conflict', 'submit accepted'])
    expect(submitted).toMatchObject({ results: [{ observation: 'typed in the other tab' }] })
  })

  it.each(['Submit QA', 'Skip'])('refuses to send older results with %s, then shows the newer ones', async (action) => {
    open()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    saveFromOtherTab()
    const decide = async () => {
      if (action === 'Skip') {
        if (!screen.queryByRole('dialog')) fireEvent.click(screen.getByRole('button', { name: /Skip Manual QA/ }))
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Skip/ }))
      } else fireEvent.click(screen.getByRole('button', { name: action }))
      await settle()
    }
    await decide()
    expect(requests).toEqual(['saved', 'submit rejected'])
    expect(screen.getByDisplayValue('typed in the other tab')).toBeInTheDocument()

    await decide()
    expect(requests).toEqual(['saved', 'submit rejected', 'submit accepted'])
  })

  it.each(['answers', 'is lost'])('takes this view\'s own save for its own when its reply %s after a reconnect', async (reply) => {
    open()
    await settle()
    const respond = vi.mocked(fetch).getMockImplementation()!
    let release = () => {}
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const response = await respond(url, init)
      if (!init?.method) return response
      await new Promise<void>((resolve) => { release = resolve })
      if (reply === 'is lost') throw new TypeError('Failed to fetch')
      return response
    })
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    await reconnect()
    release()
    vi.mocked(fetch).mockImplementation(respond)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Fail' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(requests).toEqual(['saved', 'saved'])
    expect(reload()).not.toBeInTheDocument()
  })

  it('keeps a draft whose save on leaving failed, also under StrictMode', async () => {
    const view = open()
    await settle()
    const respond = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation((url, init) => (init?.method ? Promise.reject(new TypeError('Failed to fetch')) : respond(url, init)))
    fireEvent.click(screen.getByRole('button', { name: 'Pass' }))
    view.unmount()
    await settle()
    vi.mocked(fetch).mockImplementation(respond)
    open(StrictMode)
    await settle()
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(requests).toEqual(['saved'])
    expect(server.data).toMatchObject({ results: { 'item-1': { status: 'pass' } } })

    await reconnect()
    fireEvent.click(screen.getByRole('button', { name: 'Fail' }))
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(requests).toEqual(['saved', 'saved'])
  })

  it('does not accept results before the saved draft has arrived', async () => {
    let answer = () => {}
    const respond = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (!init?.method) await new Promise<void>((resolve) => { answer = resolve })
      return respond(url, init)
    })
    open()
    await settle()
    expect(screen.getByRole('button', { name: 'Pass' })).toBeDisabled()
    answer()
    await settle()
    expect(screen.getByRole('button', { name: 'Pass' })).toBeEnabled()
  })
})
