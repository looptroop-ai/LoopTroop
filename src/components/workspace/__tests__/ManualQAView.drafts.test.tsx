import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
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

vi.mock('@/hooks/useTicketArtifacts', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useTicketArtifacts')>(),
  useTicketArtifacts: () => ({ artifacts: [] }),
}))
vi.mock('@/hooks/useProjects', () => ({ useProjects: () => ({ data: [] }) }))
vi.mock('@/hooks/useProfile', () => ({ useProfile: () => ({ data: undefined }) }))
vi.mock('../CollapsiblePhaseLogSection', () => ({ CollapsiblePhaseLogSection: () => null }))
vi.mock('@/hooks/useManualQA', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useManualQA')>(),
  useManualQaIndex: () => ({
    data: { activeVersion: 1, versions: [{ version: 1, status: 'waiting', artifactAvailable: true, phaseAttempt: 1 }] },
    refetch: vi.fn(),
  }),
  useManualQaRound: () => ({ data: round, refetch: vi.fn() }),
}))

import { ManualQAView } from '../ManualQAView'

const OTHER_TAB = { results: { 'item-1': { itemId: 'item-1', status: 'fail', observation: 'typed in the other tab' } } }

// The real draft hooks against a stand-in for the server's revision check.
describe('Manual QA drafts shared with another tab', () => {
  const server = { revision: 0, data: null as unknown }
  let requests: string[]
  let releaseWrites: () => void
  let writesHeld: Promise<void>
  let client: QueryClient
  let ticketId = 0

  const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
  const open = () => render(
    <QueryClientProvider client={client}>
      <ManualQAView
        ticket={makeTicket({
          id: `drafts-${ticketId}`,
          status: 'WAITING_MANUAL_QA',
          manualQa: {
            activeVersion: 1, completedRoundCount: 0, latestOutcome: null,
            artifactAvailability: { checklist: true, results: false, coverage: true, summary: false },
          },
        })}
      />
    </QueryClientProvider>,
  )
  const saveFromOtherTab = () => { server.revision += 1; server.data = OTHER_TAB }

  beforeEach(() => {
    vi.useFakeTimers()
    // Remembered revisions outlive a view, so every test uses its own ticket.
    ticketId += 1
    Object.assign(server, { revision: 1, data: { results: {} } })
    requests = []
    writesHeld = Promise.resolve()
    releaseWrites = () => {}
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      const state = () => ({ exists: true, ...server, clientRevision: null, updatedAt: null })
      if (!init?.method) return Response.json(state())
      const body = JSON.parse(String(init.body)) as { data: unknown; expectedRevision?: number; expectedDraftRevision?: number }
      if (!String(url).endsWith('/ui-state')) {
        requests.push(body.expectedDraftRevision === server.revision ? 'submit accepted' : 'submit rejected')
        return Response.json({})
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
})
