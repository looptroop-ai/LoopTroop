import type { QueryClient } from '@tanstack/react-query'
import { focusManager, onlineManager } from '@tanstack/react-query'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DRAFT_AUTOSAVE_DEBOUNCE_MS } from '@/lib/constants'
import { buildPrdDocumentYaml } from '@/lib/prdDocument'
import { makePrdDocument, makeTicket } from '@/test/factories'
import { createTestQueryClient, renderWithProviders } from '@/test/renderHelpers'
import { UI_STATE_READ_TIMEOUT_MS } from '../approvalHooks'

vi.mock('@/hooks/useTicketArtifacts', () => ({
  clearTicketArtifactsCache: vi.fn(),
  useTicketArtifacts: () => ({ artifacts: [], isFetching: false, isError: false }),
}))
vi.mock('@/components/editor/YamlEditor', () => ({
  YamlEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="Draft" value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}))
vi.mock('../CollapsiblePhaseLogSection', () => ({ CollapsiblePhaseLogSection: () => null }))
vi.mock('../PhaseArtifactsPanel', () => ({ PhaseArtifactsPanel: () => null }))

import { ApprovalView } from '../ApprovalView'

const HASH = 'a'.repeat(64)
const interview = {
  schema_version: 1, ticket_id: 'T-1', artifact: 'interview', status: 'draft',
  generated_by: { winner_model: 'test-model', generated_at: '2026-01-01T00:00:00.000Z' },
  questions: [{
    id: 'Q01', phase: 'Foundation', prompt: 'What matters?', source: 'compiled', follow_up_round: null,
    answer_type: 'free_text', options: [],
    answer: { skipped: false, selected_option_ids: [], free_text: 'x', answered_by: 'user', answered_at: '', skip_reason: null },
  }],
  follow_up_rounds: [],
  summary: { goals: [], constraints: [], non_goals: [], final_free_form_answer: '' },
  approval: { approved_by: '', approved_at: '' },
}
const plan = {
  schemaVersion: 1, ticketId: 'T-1', artifact: 'execution_setup_plan', status: 'draft', summary: 'Prepare.',
  readiness: { status: 'ready', actionsRequired: false, evidence: [], gaps: [] },
  tempRoots: [], workspaceInputs: [], workspaceProbes: [],
  gitHooks: { policy: 'validate_advisory', detected: [], validationCommands: [] },
  steps: [], projectCommands: { prepare: [], testFull: [], lintFull: [], typecheckFull: [] },
  qualityGatePolicy: { tests: '', lint: '', typecheck: '', fullProjectFallback: '' }, cautions: [],
}
const PANES = {
  interview: { status: 'WAITING_INTERVIEW_APPROVAL', tab: 'yaml', field: 'yamlDraft' },
  prd: { status: 'WAITING_PRD_APPROVAL', tab: 'yaml', field: 'yamlDraft' },
  beads: { status: 'WAITING_BEADS_APPROVAL', tab: 'jsonl', field: 'jsonlDraft' },
  execution_setup_plan: { status: 'WAITING_EXECUTION_SETUP_APPROVAL', tab: 'raw', field: 'rawDraft' },
} as const
type Pane = keyof typeof PANES

function documentResponse(url: string): Response {
  if (url.endsWith('/interview')) return Response.json({ raw: JSON.stringify(interview), contentSha256: HASH, document: interview })
  if (url.endsWith('/prd')) return Response.json({ content: buildPrdDocumentYaml(makePrdDocument()), contentSha256: HASH })
  if (url.endsWith('/beads/raw')) {
    return Response.json(
      { content: '{"id":"b-1","title":"One"}\n', items: [{ id: 'b-1', title: 'One' }], malformedLines: [], unrepresentableLines: [] },
      { headers: { 'X-Content-Sha256': HASH } },
    )
  }
  if (url.includes('/execution-setup-plan')) return Response.json({ exists: true, raw: 'summary: stored', contentSha256: HASH, plan, updatedAt: null })
  return Response.json([])
}

// The real draft hooks and panes against a stand-in for the server's revision check.
describe.each(Object.keys(PANES) as Pane[])('returning to the %s approval pane', (pane) => {
  const server = { revision: 0, data: null as unknown }
  let read: (signal?: AbortSignal | null) => Promise<Response>
  let conflicts: number
  let client: QueryClient
  let ticketId = 0

  const { status, tab, field } = PANES[pane]
  const draftWith = (text: string) => ({ isEditMode: true, editTab: tab, [field]: text, contentSha256: HASH })
  const answer = () => Promise.resolve(Response.json({ exists: true, ...server, clientRevision: null, updatedAt: null }))
  const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
  const open = () => renderWithProviders(
    <ApprovalView ticket={makeTicket({ id: `refetch-${pane}-${ticketId}`, status })} artifactType={pane} />,
    { queryClient: client },
  )
  const draft = () => screen.getByLabelText<HTMLTextAreaElement>('Draft')
  /** Shows the draft once and leaves, so the next visit finds it cached and stale. */
  const visitOnce = async () => {
    const view = open()
    await settle()
    expect(draft()).toHaveValue('first draft')
    view.unmount()
    await settle(60_000)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    // Remembered revisions outlive a view, so every test uses its own ticket.
    ticketId += 1
    Object.assign(server, { revision: 1, data: draftWith('first draft') })
    conflicts = 0
    read = answer
    client = createTestQueryClient()
    client.setDefaultOptions({ queries: { retry: false, gcTime: Infinity, networkMode: 'always' }, mutations: { networkMode: 'always' } })
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (!url.includes('/ui-state')) return documentResponse(url)
      if (!init?.method) return read(init?.signal)
      const body = JSON.parse(String(init.body)) as { data: unknown; expectedRevision: number }
      if (body.expectedRevision !== server.revision) {
        conflicts += 1
        return Response.json({ conflict: true, exists: true, ...server, updatedAt: null }, { status: 409 })
      }
      server.revision += 1
      server.data = body.data
      return Response.json({ success: true, revision: server.revision, clientRevision: null, updatedAt: null })
    }))
  })

  afterEach(() => {
    cleanup()
    onlineManager.setOnline(true)
    focusManager.setFocused(undefined)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('shows and keeps a draft another tab saved in the meantime', async () => {
    await visitOnce()
    Object.assign(server, { revision: 2, data: draftWith('newer draft') })
    open()
    await settle()
    expect(draft()).toHaveValue('newer draft')

    fireEvent.change(draft(), { target: { value: 'newer draft, continued' } })
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(server.data).toMatchObject({ [field]: 'newer draft, continued' })
  })

  it.each(['fails', 'fails offline', 'never answers'])('still shows the cached draft when its refetch %s', async (how) => {
    await visitOnce()
    // Newer than the cache, which the pane cannot know: its next save must not replace it.
    Object.assign(server, { revision: 2, data: draftWith('newer draft') })
    if (how === 'fails offline') onlineManager.setOnline(false)
    read = how === 'never answers'
      ? (signal) => new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)) })
      : () => Promise.reject(new TypeError('Failed to fetch'))
    open()
    await settle(how === 'never answers' ? UI_STATE_READ_TIMEOUT_MS : 0)
    expect(draft()).toHaveValue('first draft')
    expect(draft()).toBeEnabled()

    fireEvent.change(draft(), { target: { value: 'typed here' } })
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(conflicts).toBe(1)
    expect(draft()).toHaveValue('typed here')
    expect(server.data).toEqual(draftWith('newer draft'))
  })

  it('waits for a refetch whose retry is paused by a hidden tab', async () => {
    await visitOnce()
    Object.assign(server, { revision: 2, data: draftWith('newer draft') })
    client.setDefaultOptions({ queries: { retry: 1, gcTime: Infinity, networkMode: 'always' } })
    read = () => Promise.reject(new TypeError('Failed to fetch'))
    open()
    await settle()
    focusManager.setFocused(false)
    await settle(2_000)
    expect(screen.queryByLabelText('Draft')).not.toBeInTheDocument()
    read = answer
    act(() => { focusManager.setFocused(true) })
    await settle()
    expect(draft()).toHaveValue('newer draft')
  })

  // What the ticket stream does after a gap: it reads everything again.
  const reconnect = async () => {
    act(() => { void client.invalidateQueries() })
    await settle()
  }

  it.each([true, false])('keeps the draft another tab saved when a reconnect finds it (unsaved text here: %s)', async (unsaved) => {
    const view = open()
    await settle()
    if (unsaved) fireEvent.change(draft(), { target: { value: 'typed here' } })
    Object.assign(server, { revision: 2, data: draftWith('newer draft') })
    await reconnect()
    if (!unsaved) fireEvent.change(draft(), { target: { value: 'typed here' } })
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(conflicts).toBe(1)
    expect(server.data).toEqual(draftWith('newer draft'))
    expect(draft()).toHaveValue('typed here')
    expect(draft()).toBeEnabled()

    // Coming back takes over the newer draft, and what is typed on it is saved.
    view.unmount()
    open()
    await settle()
    expect(draft()).toHaveValue('newer draft')
    fireEvent.change(draft(), { target: { value: 'newer draft, continued' } })
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(conflicts).toBe(1)
    expect(server.data).toMatchObject({ [field]: 'newer draft, continued' })
  })

  it('takes over a newer draft from the cache that an earlier visit read without typing', async () => {
    client.setDefaultOptions({ queries: { retry: false, gcTime: Infinity, networkMode: 'always', staleTime: 5_000 } })
    const view = open()
    await settle()
    Object.assign(server, { revision: 2, data: draftWith('newer draft') })
    await reconnect()
    view.unmount()
    open()
    await settle()
    expect(draft()).toHaveValue('newer draft')
    fireEvent.change(draft(), { target: { value: 'newer draft, continued' } })
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(conflicts).toBe(0)
    expect(server.data).toMatchObject({ [field]: 'newer draft, continued' })
  })

  it('takes this pane\'s own save for its own when a reconnect reads it before the reply', async () => {
    renderWithProviders(
      <StrictMode><ApprovalView ticket={makeTicket({ id: `refetch-${pane}-${ticketId}`, status })} artifactType={pane} /></StrictMode>,
      { queryClient: client },
    )
    await settle()
    const respond = vi.mocked(fetch).getMockImplementation()!
    let release = () => {}
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const response = await respond(url, init)
      if (init?.method) await new Promise<void>((resolve) => { release = resolve })
      return response
    })
    fireEvent.change(draft(), { target: { value: 'typed here' } })
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    await reconnect()
    release()
    vi.mocked(fetch).mockImplementation(respond)
    fireEvent.change(draft(), { target: { value: 'typed here too' } })
    await settle(DRAFT_AUTOSAVE_DEBOUNCE_MS)
    expect(conflicts).toBe(0)
    expect(server.data).toMatchObject({ [field]: 'typed here too' })
  })

  it('leaves typed text, focus and controls alone during a later background refetch', async () => {
    open()
    await settle()
    const editor = draft()
    editor.focus()
    fireEvent.change(editor, { target: { value: 'being typed' } })
    let respond = () => {}
    read = () => new Promise((resolve) => { respond = () => resolve(Response.json({ exists: true, ...server, clientRevision: null, updatedAt: null })) })
    act(() => { void client.invalidateQueries({ queryKey: ['ticket-ui-state'] }) })
    await settle()
    expect(client.isFetching({ queryKey: ['ticket-ui-state'] })).toBe(1)
    for (const step of ['refetching', 'answered'] as const) {
      if (step === 'answered') { respond(); await settle() }
      expect(draft()).toBe(editor)
      expect(editor).toHaveFocus()
      expect(editor).toBeEnabled()
      expect(editor).toHaveValue('being typed')
    }
  })

  it.each(['is still being saved', 'could not be saved'])('shows a draft that %s rather than the older one the refetch reads', async (how) => {
    await visitOnce()
    const view = open()
    await settle()
    fireEvent.change(draft(), { target: { value: 'typed before leaving' } })
    const respond = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation((input, init) => {
      if (init?.method !== 'PUT') return respond(input, init)
      return how === 'could not be saved' ? Promise.reject(new TypeError('Failed to fetch')) : new Promise(() => {})
    })
    view.unmount()
    await settle(60_000)
    open()
    await settle()
    expect(draft()).toHaveValue('typed before leaving')
  })
})

describe('regenerate commentary', () => {
  it('keeps what was typed while the saved draft was loading', async () => {
    let respond = () => {}
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input)
      if (!url.includes('/ui-state')) return documentResponse(url)
      return new Promise<Response>((resolve) => {
        respond = () => resolve(Response.json({ exists: true, data: { commentary: '' }, revision: 1, clientRevision: null, updatedAt: null }))
      })
    }))
    renderWithProviders(<ApprovalView ticket={makeTicket({ id: 'commentary', status: 'WAITING_EXECUTION_SETUP_APPROVAL' })} artifactType="execution_setup_plan" />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Regenerate ...' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate ...' }))
    const commentary = screen.getByPlaceholderText(/Describe what should change/)
    fireEvent.change(commentary, { target: { value: 'Use the lockfile.' } })
    await act(async () => { respond(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(commentary).toHaveValue('Use the lockfile.')
    vi.unstubAllGlobals()
  })
})
