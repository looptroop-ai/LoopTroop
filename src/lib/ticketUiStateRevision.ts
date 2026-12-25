import { createActionId } from './actionId'

const revisions = new Map<string, number>()

/**
 * What this tab sent while expecting one revision, as serialized body → order of its latest sending.
 *
 * The server refuses every write whose `expectedRevision` is behind, whoever moved it: another tab,
 * or this tab's own write whose answer is late or lost. The refusal carries the stored body, so
 * finding it here tells the two apart.
 */
interface SentWrites {
  expectedRevision: number
  bodies: Map<string, number>
}

const sentWrites = new Map<string, SentWrites>()
let sentWriteOrder = 0
const MAX_SENT_BODIES = 8

/** Scopes an editor has open, with how many. */
const openEditors = new Map<string, number>()

function getRevisionKey(ticketId: string, scope: string): string {
  return `${ticketId}\u0000${scope}`
}

export function getTicketUiStateRevision(ticketId: string, scope: string): number {
  return revisions.get(getRevisionKey(ticketId, scope)) ?? 0
}

export function createTicketUiStateActionId(): string {
  return createActionId()
}

export function rememberTicketUiStateRevision(ticketId: string, scope: string, revision: number | null | undefined): void {
  if (typeof revision !== 'number' || !Number.isFinite(revision)) return
  const key = getRevisionKey(ticketId, scope)
  revisions.set(key, Math.max(revisions.get(key) ?? 0, revision))
  // A request still waiting for its answer keeps its own reference.
  if (revision > (sentWrites.get(key)?.expectedRevision ?? Infinity)) sentWrites.delete(key)
}

/**
 * Call when a write is sent. The returned check says whose write a 409 is about: null for another
 * tab's, otherwise whether the server already holds this body or one this tab sent after it.
 */
export function recordSentTicketUiState(
  ticketId: string,
  scope: string,
  expectedRevision: number,
  data: unknown,
): (refusal: { revision?: unknown; data?: unknown }) => 'stored' | 'behind' | null {
  const key = getRevisionKey(ticketId, scope)
  let sent = sentWrites.get(key)
  if (sent?.expectedRevision !== expectedRevision) {
    sent = { expectedRevision, bodies: new Map() }
    sentWrites.set(key, sent)
  }
  const { bodies } = sent
  const order = ++sentWriteOrder
  const body = JSON.stringify(data)
  bodies.delete(body)
  bodies.set(body, order)
  for (const oldest of bodies.keys()) {
    if (bodies.size <= MAX_SENT_BODIES) break
    bodies.delete(oldest)
  }
  return ({ revision, data: stored }) => {
    if (revision !== expectedRevision + 1) return null
    const storedOrder = bodies.get(JSON.stringify(stored))
    if (storedOrder === undefined) return null
    return storedOrder >= order ? 'stored' : 'behind'
  }
}

/**
 * Call while an editor holds this scope's draft; the returned function ends it. A read that then finds
 * another tab's draft no longer moves the revision, so the server refuses a save based on the older one.
 * An editor that takes over what such a read brought remembers its revision itself.
 */
export function holdTicketUiStateRevision(ticketId: string, scope: string): () => void {
  const key = getRevisionKey(ticketId, scope)
  openEditors.set(key, (openEditors.get(key) ?? 0) + 1)
  return () => {
    const left = (openEditors.get(key) ?? 1) - 1
    if (left > 0) openEditors.set(key, left)
    else openEditors.delete(key)
  }
}

/** Whether a read brought a draft that this tab's own text, in an open editor or an unconfirmed flush, neither wrote nor is based on. */
export function isUnseenTicketUiStateRead(
  ticketId: string,
  scope: string,
  read: { revision: number; data?: unknown },
  hasUnconfirmedDraft = false,
): boolean {
  const key = getRevisionKey(ticketId, scope)
  if ((!openEditors.has(key) && !hasUnconfirmedDraft) || !(read.revision > getTicketUiStateRevision(ticketId, scope))) return false
  const sent = sentWrites.get(key)
  return !(sent && read.revision === sent.expectedRevision + 1 && sent.bodies.has(JSON.stringify(read.data)))
}

/**
 * Forgets every scope's revision for one ticket.
 *
 * This map only ever climbs — `Math.max` is what stops a stale read lowering a
 * revision a save has already moved past. That makes it wrong to carry across
 * identities: a ticket id can be issued again, and the new ticket starts at
 * revision 0 while this still remembers 4, so its first autosave claims to be
 * replacing a revision that never existed and the server refuses it as a
 * conflict. Deletion is the one moment the identity is known to be gone.
 */
export function clearTicketUiStateRevisions(ticketId: string): void {
  const prefix = getRevisionKey(ticketId, '')
  for (const key of revisions.keys()) {
    if (key.startsWith(prefix)) revisions.delete(key)
  }
  for (const key of sentWrites.keys()) {
    if (key.startsWith(prefix)) sentWrites.delete(key)
  }
}
