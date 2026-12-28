import { describe, expect, it } from 'vitest'
import { isPhaseSkippedByFastTrack, resolveFastTrackInterviewSetting, resolveFastTrackSetting } from '../fastTrack'

const attended = { enabled: false, source: 'profile' as const }

describe('Fast Track settings', () => {
  it('is Off unless the ticket, project or configuration turns it on, in that order', () => {
    expect(resolveFastTrackSetting(null, undefined, undefined)).toEqual({ enabled: false, source: 'profile' })
    expect(resolveFastTrackSetting(null, null, true)).toEqual({ enabled: true, source: 'profile' })
    expect(resolveFastTrackSetting(null, true, false)).toEqual({ enabled: true, source: 'project' })
    expect(resolveFastTrackSetting(false, true, true)).toEqual({ enabled: false, source: 'ticket' })
  })

  it('asks questions by default, and never in an unattended run', () => {
    expect(resolveFastTrackInterviewSetting(null, null, undefined, attended)).toEqual({ enabled: true, source: 'profile' })
    expect(resolveFastTrackInterviewSetting(false, null, true, attended)).toEqual({ enabled: false, source: 'ticket' })
    expect(resolveFastTrackInterviewSetting(true, true, true, { enabled: true, source: 'project' })).toEqual({ enabled: false, source: 'project' })
  })

  it('hides only the statuses a Fast Track ticket never visits', () => {
    const withInterview = { effectiveFastTrackEnabled: true, effectiveFastTrackInterviewEnabled: true }
    const withoutInterview = { effectiveFastTrackEnabled: true, effectiveFastTrackInterviewEnabled: false }

    expect(isPhaseSkippedByFastTrack('DRAFTING_PRD', {})).toBe(false)
    expect(isPhaseSkippedByFastTrack('DRAFTING_PRD', withInterview)).toBe(true)
    expect(isPhaseSkippedByFastTrack('WAITING_INTERVIEW_ANSWERS', withInterview)).toBe(false)
    expect(isPhaseSkippedByFastTrack('WAITING_INTERVIEW_ANSWERS', withoutInterview)).toBe(true)
    expect(isPhaseSkippedByFastTrack('DRAFTING_BEADS', withoutInterview)).toBe(false)
  })
})
