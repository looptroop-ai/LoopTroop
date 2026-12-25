import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearTicketCaches } from '../useTickets'
import {
  hasTicketRendered,
  markTicketRendered,
  getTicketQuestionsCollapsedStorageKey,
  getTicketSseLastEventIdStorageKey,
  __renderedTicketsForTests,
} from '@/components/ticket/renderedTickets'
import {
  clearTicketUiStateRevisions,
  getTicketUiStateRevision,
  rememberTicketUiStateRevision,
} from '@/lib/ticketUiStateRevision'

const ticketId = '1:DEL-1'
const otherTicketId = '1:DEL-2'

afterEach(() => {
  vi.unstubAllGlobals()
  __renderedTicketsForTests.reset()
  clearTicketUiStateRevisions(ticketId)
  clearTicketUiStateRevisions(otherTicketId)
})

/** One entry per query family that keys on a ticket id, as of this change. */
function seedCache(client: QueryClient) {
  client.setQueryData(['ticket', ticketId], { id: ticketId })
  client.setQueryData(['interview', ticketId], { raw: '' })
  client.setQueryData(['ticket-ui-state', ticketId, 'approval_prd'], { revision: 1 })
  client.setQueryData(['ticket-artifacts', ticketId, '__all__', 'active'], [])
  client.setQueryData(['ticket-phase-attempts', ticketId, 'CODING'], [])
  client.setQueryData(['manual-qa', ticketId, 'index'], {})
  client.setQueryData(['ticket-ai-details', ticketId, 'phase', '', '', ''], {})
  client.setQueryData(['ticket-beads', ticketId], [])
  client.setQueryData(['bead-diff', ticketId, 'bead-1'], {})
  client.setQueryData(['bead-commit-metadata', ticketId], [])
  client.setQueryData(['artifact', ticketId, 'prd', 'live'], '')
  client.setQueryData(['ticket-skips', ticketId], { events: [] })
}

describe('clearTicketCaches', () => {
  it('removes every family that names the ticket, not an enumerated few', async () => {
    // The enumerated version cleared six of these twelve. The six it missed
    // survived under an id the server can hand out again.
    const client = new QueryClient()
    seedCache(client)

    await clearTicketCaches(client, ticketId)

    const remaining = client.getQueryCache().getAll()
      .filter((query) => query.queryKey.includes(ticketId))
    expect(remaining).toEqual([])
  })

  it('leaves another ticket alone', async () => {
    const client = new QueryClient()
    seedCache(client)
    client.setQueryData(['ticket', otherTicketId], { id: otherTicketId })
    client.setQueryData(['manual-qa', otherTicketId, 'index'], {})

    await clearTicketCaches(client, ticketId)

    expect(client.getQueryData(['ticket', otherTicketId])).toEqual({ id: otherTicketId })
    expect(client.getQueryData(['manual-qa', otherTicketId, 'index'])).toEqual({})
  })

  it('leaves the ticket lists in place, which the caller filters itself', async () => {
    const client = new QueryClient()
    client.setQueryData(['tickets'], [{ id: ticketId }, { id: otherTicketId }])
    client.setQueryData(['tickets', { projectId: 1 }], [{ id: ticketId }])

    await clearTicketCaches(client, ticketId)

    expect(client.getQueryData(['tickets'])).toHaveLength(2)
    expect(client.getQueryData(['tickets', { projectId: 1 }])).toHaveLength(1)
  })
})

describe('clearTicketCaches module-scope stores', () => {
  it('forgets the ticket\'s UI-state revisions', async () => {
    // The revision map only ever climbs, so a revision left behind makes the
    // next ticket issued under the same id send an `expectedRevision` from a
    // ticket that no longer exists — and every autosave is refused as a
    // conflict against the new ticket's revision 0.
    const client = new QueryClient()
    rememberTicketUiStateRevision(ticketId, 'approval_prd', 4)
    rememberTicketUiStateRevision(otherTicketId, 'approval_prd', 9)

    await clearTicketCaches(client, ticketId)

    expect(getTicketUiStateRevision(ticketId, 'approval_prd')).toBe(0)
    expect(getTicketUiStateRevision(otherTicketId, 'approval_prd')).toBe(9)
  })

  it('finishes the cleanup when the browser refuses access to local storage', async () => {
    const client = new QueryClient()
    rememberTicketUiStateRevision(ticketId, 'approval_prd', 4)
    vi.stubGlobal('window', { dispatchEvent: vi.fn() })
    vi.stubGlobal('localStorage', new Proxy({}, {
      get() { throw new DOMException('Access is denied', 'SecurityError') },
    }))

    await expect(clearTicketCaches(client, ticketId)).resolves.toBeUndefined()

    expect(getTicketUiStateRevision(ticketId, 'approval_prd')).toBe(0)
  })

  it('matches an id nested inside an object key part', async () => {
    // Every family names the id directly today. A future
    // `['artifact', { ticketId }]` would slip past a flat comparison, which is
    // the silent escape the enumerated list this predicate replaced allowed.
    const client = new QueryClient()
    client.setQueryData(['artifact', { ticketId }], 'content')

    await clearTicketCaches(client, ticketId)

    expect(client.getQueryData(['artifact', { ticketId }])).toBeUndefined()
  })

  it('clears rendered, cursor, and question-collapse state without touching another ticket', async () => {
    const client = new QueryClient()
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    }
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('window', { localStorage: storage, dispatchEvent: vi.fn() })
    markTicketRendered(ticketId)
    markTicketRendered(otherTicketId)
    storage.setItem(getTicketSseLastEventIdStorageKey(ticketId), '12')
    storage.setItem(getTicketQuestionsCollapsedStorageKey(ticketId), '1')
    storage.setItem(getTicketSseLastEventIdStorageKey(otherTicketId), '8')
    storage.setItem(getTicketQuestionsCollapsedStorageKey(otherTicketId), '1')

    await clearTicketCaches(client, ticketId)

    expect(hasTicketRendered(ticketId)).toBe(false)
    expect(hasTicketRendered(otherTicketId)).toBe(true)
    expect(storage.getItem(getTicketSseLastEventIdStorageKey(ticketId))).toBeNull()
    expect(storage.getItem(getTicketQuestionsCollapsedStorageKey(ticketId))).toBeNull()
    expect(storage.getItem(getTicketSseLastEventIdStorageKey(otherTicketId))).toBe('8')
    expect(storage.getItem(getTicketQuestionsCollapsedStorageKey(otherTicketId))).toBe('1')
  })
})
