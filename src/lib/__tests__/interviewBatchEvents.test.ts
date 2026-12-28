import { describe, expect, it } from 'vitest'
import { parseInterviewBatchEventDetail } from '../interviewBatchEvents'

const batch = {
  questions: [],
  progress: { current: 1, total: 1 },
  isComplete: false,
  isFinalFreeForm: false,
  aiCommentary: '',
  batchNumber: 1,
  source: 'fast_track',
}

describe('parseInterviewBatchEventDetail', () => {
  it('accepts a Fast Track batch and still refuses an unknown source', () => {
    expect(parseInterviewBatchEventDetail({ type: 'interview_batch', ticketId: '1', batch })).not.toBeNull()
    expect(parseInterviewBatchEventDetail({ type: 'interview_batch', ticketId: '1', batch: { ...batch, source: 'other' } })).toBeNull()
  })
})
