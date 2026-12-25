import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { createInitializedTestTicket, createTestRepoManager, resetTestDb } from '../../test/integration'
import { getTicketContext } from '../ticketQueries'
import { ensureActivePhaseAttempt, listPhaseAttempts, replaceActivePhaseAttempts } from '../ticketPhaseAttempts'

const repoManager = createTestRepoManager('phase-attempts-')

describe('replaceActivePhaseAttempts', () => {
  beforeEach(() => resetTestDb())
  afterAll(() => {
    resetTestDb()
    repoManager.cleanup()
  })

  it('archives the active attempts and opens the requested ones', async () => {
    const { ticket } = await createInitializedTestTicket(repoManager)
    ensureActivePhaseAttempt(ticket.id, 'DRAFTING_PRD')
    ensureActivePhaseAttempt(ticket.id, 'REFINING_PRD')

    const result = replaceActivePhaseAttempts(ticket.id, ['DRAFTING_PRD', 'REFINING_PRD', 'CODING'], 'edited', ['DRAFTING_PRD'])

    expect(result.archivedAttempts).toMatchObject([
      { phase: 'DRAFTING_PRD', attemptNumber: 1, archivedReason: 'edited' },
      { phase: 'REFINING_PRD', attemptNumber: 1, archivedReason: 'edited' },
    ])
    expect(result.createdAttempts).toMatchObject([{ phase: 'DRAFTING_PRD', attemptNumber: 2, state: 'active' }])
    expect(listPhaseAttempts(ticket.id, 'REFINING_PRD')).toMatchObject([{ attemptNumber: 1, state: 'archived' }])
  })

  it('keeps every attempt active when a successor cannot be opened', async () => {
    const { ticket } = await createInitializedTestTicket(repoManager)
    ensureActivePhaseAttempt(ticket.id, 'DRAFTING_PRD')
    ensureActivePhaseAttempt(ticket.id, 'REFINING_PRD')
    getTicketContext(ticket.id)!.projectDb.run(sql.raw(`
      CREATE TRIGGER refuse_attempt BEFORE INSERT ON ticket_phase_attempts WHEN NEW.phase = 'REFINING_PRD'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END
    `))

    expect(() => replaceActivePhaseAttempts(ticket.id, ['DRAFTING_PRD', 'REFINING_PRD'], 'edited')).toThrow()

    for (const phase of ['DRAFTING_PRD', 'REFINING_PRD']) {
      expect(listPhaseAttempts(ticket.id, phase)).toMatchObject([{ attemptNumber: 1, state: 'active' }])
    }
  })
})
