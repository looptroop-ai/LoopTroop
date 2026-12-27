/** The sweep loop around the gates: retries, backoff and what it logs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emitRoutePhaseLog } from '../../routes/ticketHandlers/routeUtils'
import { startUnattendedDriver } from '../unattendedDriver'

const { listMock, getTicketMock, bandMock, requestMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  getTicketMock: vi.fn(),
  bandMock: vi.fn(),
  requestMock: vi.fn(),
}))

vi.mock('../../storage/tickets', () => ({
  listUnattendedTicketsAt: listMock,
  getTicketByRef: getTicketMock,
  findProjectExecutionBandConflict: bandMock,
  getLatestPhaseArtifact: vi.fn(),
  getActivePhaseAttempt: vi.fn(),
  getTicketPaths: vi.fn(),
}))
vi.mock('../../routes/tickets', async () => {
  const { Hono } = await import('hono')
  const ticketRouter = new Hono()
  ticketRouter.post('/tickets/:id/close-unmerged', c => requestMock(c.req.param('id'), c.get('actor' as never)) as Response)
  return { ticketRouter }
})
vi.mock('../../routes/ticketHandlers/routeUtils', () => ({
  emitRoutePhaseLog: vi.fn(),
  claimPlanningEdit: vi.fn(() => 'claim'),
  releasePlanningEdit: vi.fn(),
  buildExecutionBandConflictMessage: vi.fn(() => 'Another ticket is executing.'),
}))
vi.mock('../phases/state', () => ({ isTicketCancellationPending: vi.fn(() => false) }))

const messages = () => vi.mocked(emitRoutePhaseLog).mock.calls.map(call => call[3])
const failure = (error: string, details?: string) => new Response(JSON.stringify({ error, details }), { status: 500 })

describe('unattended sweep', () => {
  let stop: (() => Promise<void>) | undefined

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.mocked(emitRoutePhaseLog).mockReset()
    vi.useFakeTimers()
    vi.setSystemTime(0)
    listMock.mockReset().mockReturnValue([{ id: '1:LOOP-1', status: 'WAITING_PR_REVIEW' }])
    getTicketMock.mockReset().mockImplementation((id: string) => ({
      id, projectId: 1, status: listMock()[0]?.status,
    }))
    bandMock.mockReset().mockReturnValue(null)
    requestMock.mockReset().mockImplementation(() => new Response('{}'))
  })

  afterEach(async () => {
    await stop?.()
    stop = undefined
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('passes a waiting gate as unattended on the first sweep', async () => {
    stop = startUnattendedDriver()
    await vi.advanceTimersByTimeAsync(0)

    expect(requestMock).toHaveBeenCalledExactlyOnceWith('1:LOOP-1', 'unattended')
    expect(messages()).toEqual([])
  })

  it('backs off a failing step up to five minutes and logs each distinct failure once', async () => {
    const attemptsAt: number[] = []
    requestMock.mockImplementation(() => {
      attemptsAt.push(Date.now())
      return attemptsAt.length < 3 ? failure('No pull request', 'try later') : failure('Still no pull request')
    })
    stop = startUnattendedDriver()

    await vi.advanceTimersByTimeAsync(1_000_000)

    expect(attemptsAt.slice(0, 4)).toEqual([0, 4_000, 12_000, 28_000])
    expect((attemptsAt.at(-1) ?? 0) - (attemptsAt.at(-2) ?? 0)).toBe(300_000)
    expect(messages()).toEqual([
      'Unattended mode could not pass this step, and will try again: No pull request: try later',
      'Unattended mode could not pass this step, and will try again: Still no pull request',
    ])
  })

  it('reports the status when a refusal carries no message', async () => {
    requestMock.mockImplementation(() => new Response('not json', { status: 502 }))
    stop = startUnattendedDriver()
    await vi.advanceTimersByTimeAsync(0)

    expect(messages()).toEqual(['Unattended mode could not pass this step, and will try again: close-unmerged returned HTTP 502'])
  })

  it('checks a held ticket every sweep, says why once, and forgets it when it moves on', async () => {
    listMock.mockReturnValue([{ id: '1:LOOP-2', status: 'WAITING_BEADS_APPROVAL' }])
    bandMock.mockReturnValue({ externalId: 'LOOP-1' })
    stop = startUnattendedDriver()

    await vi.advanceTimersByTimeAsync(10_000)
    expect(bandMock).toHaveBeenCalledTimes(6)
    expect(messages()).toEqual(['Another ticket is executing.'])

    listMock.mockReturnValue([])
    await vi.advanceTimersByTimeAsync(2_000)
    listMock.mockReturnValue([{ id: '1:LOOP-2', status: 'WAITING_BEADS_APPROVAL' }])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(messages()).toEqual(['Another ticket is executing.', 'Another ticket is executing.'])
  })

  it('keeps sweeping when tickets cannot be listed or a log line cannot be written', async () => {
    listMock.mockImplementationOnce(() => { throw new Error('database busy') })
    vi.mocked(emitRoutePhaseLog).mockImplementation(() => { throw new Error('disk full') })
    requestMock.mockImplementation(() => failure('No pull request'))
    stop = startUnattendedDriver()

    await vi.advanceTimersByTimeAsync(2_000)

    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(console.warn).toHaveBeenCalledTimes(2)
  })

  it('writes the reason again when the ticket log could not take it the first time', async () => {
    vi.mocked(emitRoutePhaseLog).mockImplementationOnce(() => { throw new Error('disk full') })
    listMock.mockReturnValue([{ id: '1:LOOP-2', status: 'WAITING_BEADS_APPROVAL' }])
    bandMock.mockReturnValue({ externalId: 'LOOP-1' })
    stop = startUnattendedDriver()

    await vi.advanceTimersByTimeAsync(6_000)

    expect(messages()).toEqual(['Another ticket is executing.', 'Another ticket is executing.'])
  })

  it('stops sweeping once it is stopped', async () => {
    stop = startUnattendedDriver()
    await vi.advanceTimersByTimeAsync(0)
    await stop()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(requestMock).toHaveBeenCalledTimes(1)
  })
})
