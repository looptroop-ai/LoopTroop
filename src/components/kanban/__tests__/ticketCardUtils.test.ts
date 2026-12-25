import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatRelativeDateChip, getBeadCompletionProgress, getStatusProgress, getWorkflowRingProgress } from '../ticketCardUtils'

describe('getWorkflowRingProgress', () => {
  it('uses workflow-phase progress during CODING', () => {
    expect(getWorkflowRingProgress('CODING')).toEqual({
      percent: getStatusProgress('CODING'),
      label: 'Workflow progress',
    })
  })

  it('uses workflow-phase progress outside execution', () => {
    expect(getWorkflowRingProgress('DRAFTING_PRD')).toEqual({
      percent: getStatusProgress('DRAFTING_PRD'),
      label: 'Workflow progress',
    })
  })

  it('returns null when the status has no meaningful workflow progress', () => {
    expect(getWorkflowRingProgress('DRAFT')).toBeNull()
    expect(getWorkflowRingProgress('NOT_A_STATUS')).toBeNull()
  })
})

describe('getBeadCompletionProgress', () => {
  it('reflects deterministic bead completion during CODING', () => {
    expect(getBeadCompletionProgress('CODING', { totalBeads: 8, percentComplete: 50 })).toEqual({
      percent: 50,
      label: 'Bead completion',
    })
  })

  it('rounds the bead percentage', () => {
    expect(getBeadCompletionProgress('CODING', { totalBeads: 8, percentComplete: 37.5 })?.percent).toBe(38)
  })

  it('returns null outside CODING or before beads exist', () => {
    expect(getBeadCompletionProgress('CODING', { totalBeads: 0, percentComplete: 0 })).toBeNull()
    expect(getBeadCompletionProgress('DRAFTING_PRD', { totalBeads: 5, percentComplete: 20 })).toBeNull()
  })
})

describe('formatRelativeDateChip', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('counts calendar days across a clock change', () => {
    // 29 March 2026 is 23 hours long here, 25 October 2026 is 25.
    vi.stubEnv('TZ', 'Europe/Bucharest')
    vi.useFakeTimers({ toFake: ['Date'] })

    vi.setSystemTime(new Date(2026, 2, 30, 12))
    expect(formatRelativeDateChip(new Date(2026, 2, 29, 9).toISOString())).toBe('Yesterday')
    expect(formatRelativeDateChip(new Date(2026, 2, 30, 9, 5).toISOString())).toBe('Today 09:05')

    vi.setSystemTime(new Date(2026, 9, 26, 12))
    expect(formatRelativeDateChip(new Date(2026, 9, 25, 9).toISOString())).toBe('Yesterday')
  })
})
