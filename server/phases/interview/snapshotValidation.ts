import { isRecord } from '@shared/typeGuards'
import type {
  InterviewBatchHistoryEntry,
  InterviewBatchSource,
  InterviewFollowUpRound,
  InterviewQuestionAnswerType,
  InterviewQuestionOption,
  InterviewQuestionSource,
  InterviewSessionAnswer,
  InterviewSessionQuestion,
  InterviewSessionSnapshot,
  PersistedInterviewBatch,
} from '@shared/interviewSession'
import { isBatchAnswerSkipped, isSameSessionQuestion, normalizeBatchSelection } from './batchManagement'

/**
 * Validates a persisted interview session before it is restored.
 *
 * `parseInterviewSessionSnapshot` used to check the schema version, the winner
 * id, that `questions` was an array and `answers` an object, and then assert the
 * whole value. `cloneSnapshot` then spread every question, answer, batch-history
 * and follow-up entry without looking inside them, so a malformed artifact came
 * back as a typed snapshot whose contents were whatever had been written.
 *
 * A malformed artifact returns null with a diagnostic rather than a snapshot the
 * rest of the interview will trust.
 */
export interface InterviewSnapshotValidationResult {
  snapshot: InterviewSessionSnapshot | null
  error: string | null
}

const QUESTION_SOURCES: readonly InterviewQuestionSource[] = [
  'compiled',
  'prompt_follow_up',
  'coverage_follow_up',
  'final_free_form',
]

const BATCH_SOURCES: readonly InterviewBatchSource[] = ['prom4', 'coverage', 'fast_track']

const ANSWER_TYPES: readonly InterviewQuestionAnswerType[] = ['free_text', 'single_choice', 'multiple_choice']

class SnapshotFieldError extends Error {}

function fail(path: string, expected: string): never {
  throw new SnapshotFieldError(`${path} must be ${expected}`)
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(path, 'a string')
  return value
}

function requireNonEmptyString(value: unknown, path: string): string {
  const text = requireString(value, path)
  if (!text.trim()) fail(path, 'a non-empty string')
  return text
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'a boolean')
  return value
}

function requireInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) fail(path, 'an integer')
  return value
}

function requireNonNegativeInteger(value: unknown, path: string): number {
  const parsed = requireInteger(value, path)
  if (parsed < 0) fail(path, 'a non-negative integer')
  return parsed
}

function requireNullableString(value: unknown, path: string): string | null {
  if (value === null) return null
  return requireString(value, path)
}

function requireTimestamp(value: unknown, path: string): string {
  const text = requireNonEmptyString(value, path)
  if (Number.isNaN(Date.parse(text))) fail(path, 'a valid timestamp')
  return text
}

function requireNullableTimestamp(value: unknown, path: string): string | null {
  if (value === null) return null
  return requireTimestamp(value, path)
}

function requireNullableInteger(value: unknown, path: string): number | null {
  if (value === null) return null
  return requireNonNegativeInteger(value, path)
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, 'an array')
  return value
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(path, 'an object')
  return value
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined
  return requireString(value, path)
}

function requireStringArray(value: unknown, path: string): string[] {
  return requireArray(value, path).map((entry, index) => requireString(entry, `${path}[${index}]`))
}

function requireMember<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  const text = requireString(value, path)
  if (!(allowed as readonly string[]).includes(text)) fail(path, `one of ${allowed.join(', ')}`)
  return text as T
}

function requireProgress(record: Record<string, unknown>, path: string): { current: number; total: number } {
  const current = requireNonNegativeInteger(record.current, `${path}.current`)
  const total = requireNonNegativeInteger(record.total, `${path}.total`)
  if (current > total) fail(path, `a current no greater than its total (${current} of ${total})`)
  return { current, total }
}

function requireOptions(value: unknown, path: string): InterviewQuestionOption[] {
  return requireArray(value, path).map((entry, index) => {
    const option = requireRecord(entry, `${path}[${index}]`)
    return {
      id: requireNonEmptyString(option.id, `${path}[${index}].id`),
      label: requireString(option.label, `${path}[${index}].label`),
    }
  })
}

function requireQuestion(value: unknown, path: string): InterviewSessionQuestion {
  const record = requireRecord(value, path)
  const priority = optionalString(record.priority, `${path}.priority`)
  const rationale = optionalString(record.rationale, `${path}.rationale`)
  const roundNumber = record.roundNumber === undefined
    ? undefined
    : requireNonNegativeInteger(record.roundNumber, `${path}.roundNumber`)
  const answerType = record.answerType === undefined
    ? undefined
    : requireMember(record.answerType, ANSWER_TYPES, `${path}.answerType`)
  const options = record.options === undefined ? undefined : requireOptions(record.options, `${path}.options`)

  return {
    id: requireNonEmptyString(record.id, `${path}.id`),
    question: requireString(record.question, `${path}.question`),
    phase: requireString(record.phase, `${path}.phase`),
    source: requireMember(record.source, QUESTION_SOURCES, `${path}.source`),
    ...(priority !== undefined ? { priority } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
    ...(roundNumber !== undefined ? { roundNumber } : {}),
    ...(answerType !== undefined ? { answerType } : {}),
    ...(options !== undefined ? { options } : {}),
  }
}

function requireAnswer(value: unknown, path: string): InterviewSessionAnswer {
  const record = requireRecord(value, path)
  const selectedOptionIds = record.selectedOptionIds === undefined
    ? undefined
    : requireStringArray(record.selectedOptionIds, `${path}.selectedOptionIds`)
  const skipReason = record.skipReason === undefined
    ? undefined
    : requireNullableString(record.skipReason, `${path}.skipReason`)
  const skippedAt = record.skippedAt === undefined
    ? undefined
    : requireNullableTimestamp(record.skippedAt, `${path}.skippedAt`)

  return {
    answer: requireString(record.answer, `${path}.answer`),
    skipped: requireBoolean(record.skipped, `${path}.skipped`),
    answeredAt: requireNullableTimestamp(record.answeredAt, `${path}.answeredAt`),
    batchNumber: requireNullableInteger(record.batchNumber, `${path}.batchNumber`),
    ...(selectedOptionIds !== undefined ? { selectedOptionIds } : {}),
    ...(skipReason !== undefined ? { skipReason } : {}),
    ...(skippedAt !== undefined ? { skippedAt } : {}),
  }
}

function requireBatch(value: unknown, path: string): PersistedInterviewBatch {
  const record = requireRecord(value, path)
  const progress = requireRecord(record.progress, `${path}.progress`)
  const finalYaml = optionalString(record.finalYaml, `${path}.finalYaml`)
  const roundNumber = record.roundNumber === undefined
    ? undefined
    : requireNonNegativeInteger(record.roundNumber, `${path}.roundNumber`)

  return {
    questions: requireArray(record.questions, `${path}.questions`)
      .map((question, index) => requireQuestion(question, `${path}.questions[${index}]`)),
    // Same shape as `beadProgress` in the actor snapshot: two individually
    // well-formed counters that cannot both be true. The UI does arithmetic on
    // these.
    progress: requireProgress(progress, `${path}.progress`),
    isComplete: requireBoolean(record.isComplete, `${path}.isComplete`),
    isFinalFreeForm: requireBoolean(record.isFinalFreeForm, `${path}.isFinalFreeForm`),
    aiCommentary: requireString(record.aiCommentary, `${path}.aiCommentary`),
    batchNumber: requireNonNegativeInteger(record.batchNumber, `${path}.batchNumber`),
    source: requireMember(record.source, BATCH_SOURCES, `${path}.source`),
    ...(finalYaml !== undefined ? { finalYaml } : {}),
    ...(roundNumber !== undefined ? { roundNumber } : {}),
  }
}

function requireBatchHistoryEntry(value: unknown, path: string): InterviewBatchHistoryEntry {
  const record = requireRecord(value, path)
  const roundNumber = record.roundNumber === undefined
    ? undefined
    : requireNonNegativeInteger(record.roundNumber, `${path}.roundNumber`)

  return {
    batchNumber: requireNonNegativeInteger(record.batchNumber, `${path}.batchNumber`),
    source: requireMember(record.source, BATCH_SOURCES, `${path}.source`),
    questionIds: requireStringArray(record.questionIds, `${path}.questionIds`),
    isFinalFreeForm: requireBoolean(record.isFinalFreeForm, `${path}.isFinalFreeForm`),
    submittedAt: requireTimestamp(record.submittedAt, `${path}.submittedAt`),
    ...(roundNumber !== undefined ? { roundNumber } : {}),
  }
}

function requireFollowUpRound(value: unknown, path: string): InterviewFollowUpRound {
  const record = requireRecord(value, path)
  return {
    roundNumber: requireNonNegativeInteger(record.roundNumber, `${path}.roundNumber`),
    source: requireMember(record.source, BATCH_SOURCES, `${path}.source`),
    questionIds: requireStringArray(record.questionIds, `${path}.questionIds`),
  }
}

/**
 * The checks that need more than one field to see.
 *
 * Every field could be individually well-formed and the snapshot still be
 * unusable: two questions sharing an id meant `recordBatchAnswers` wrote both
 * answers to the same key and one silently replaced the other, and an answer
 * filed under an id no question has inflated the answered count without ever
 * being shown. A selection that the batch route would reject — a duplicate, an
 * option the question does not offer, two options on a single-choice question,
 * anything at all on a free-text one — survived a restart unchanged and reached
 * the canonical interview document.
 *
 * Structural contradictions reject the snapshot; a repairable answer is
 * repaired, because discarding the snapshot discards the whole interview.
 */
function checkSnapshotConsistency(snapshot: InterviewSessionSnapshot): void {
  const questionsById = new Map<string, InterviewSessionQuestion>()
  for (const [index, question] of snapshot.questions.entries()) {
    if (questionsById.has(question.id)) {
      fail(`snapshot.questions[${index}].id`, `a question id not already used ("${question.id}" appears twice)`)
    }
    questionsById.set(question.id, question)
  }

  const batchIds = new Set<string>()
  for (const [index, question] of snapshot.currentBatch?.questions.entries() ?? []) {
    if (batchIds.has(question.id)) {
      fail(`snapshot.currentBatch.questions[${index}].id`, `a question id not already used ("${question.id}" appears twice)`)
    }
    batchIds.add(question.id)
    // `recordPreparedBatch` puts every prepared question into
    // `snapshot.questions` and refuses a batch question that collides with a
    // different existing one. The restore path applies both halves of that rule:
    //
    // - A batch question absent from the canonical list is not a shape the live
    //   path can produce. Accepting one let the answer route save an answer for
    //   a question that `buildCanonicalInterviewYaml` and the question views —
    //   which iterate `snapshot.questions` — never show.
    // - A batch `Q1` asking something else than canonical `Q1` meant the answer
    //   was normalised against one question and recorded against the other.
    const canonical = questionsById.get(question.id)
    if (!canonical) {
      fail(`snapshot.currentBatch.questions[${index}].id`, `an id present in snapshot.questions ("${question.id}" is not)`)
    }
    const canRewordUnansweredCompiledQuestion = snapshot.answers[question.id] === undefined
      && canonical.source === 'compiled'
      && question.source === 'compiled'
      && (canonical.answerType === undefined || question.answerType === undefined || canonical.answerType === question.answerType)
      && (canonical.options === undefined || question.options === undefined
        || (canonical.options.length === question.options.length
          && canonical.options.every((option, optionIndex) => (
            option.id === question.options?.[optionIndex]?.id
            && option.label === question.options?.[optionIndex]?.label
          ))))
    if (!isSameSessionQuestion(canonical, question) && !canRewordUnansweredCompiledQuestion) {
      fail(
        `snapshot.currentBatch.questions[${index}]`,
        `the same question as snapshot.questions "${question.id}", not a different one reusing its id`,
      )
    }
  }

  // A history or follow-up round naming a question that does not exist counts
  // towards the follow-up budget and is emitted into the canonical document.
  // Naming one twice does the same, so uniqueness is part of the same rule.
  const knownIds = new Set(questionsById.keys())
  const requireKnownUniqueIds = (ids: string[], path: string) => {
    const seen = new Set<string>()
    for (const id of ids) {
      if (!knownIds.has(id)) fail(path, `ids of known questions ("${id}" is not one)`)
      if (seen.has(id)) fail(path, `ids used once each ("${id}" appears twice)`)
      seen.add(id)
    }
  }
  for (const [index, entry] of snapshot.batchHistory.entries()) {
    requireKnownUniqueIds(entry.questionIds, `snapshot.batchHistory[${index}].questionIds`)
  }
  for (const [index, round] of snapshot.followUpRounds.entries()) {
    requireKnownUniqueIds(round.questionIds, `snapshot.followUpRounds[${index}].questionIds`)
  }

  for (const [id, answer] of Object.entries(snapshot.answers)) {
    const question = questionsById.get(id) ?? snapshot.currentBatch?.questions.find((entry) => entry.id === id)
    if (!question) {
      console.warn(`[interview] Dropped a restored answer for unknown question "${id}".`)
      delete snapshot.answers[id]
      continue
    }
    if (answer.selectedOptionIds?.length) {
      const normalized = normalizeBatchSelection(question, answer.selectedOptionIds)
      if (normalized.error) {
        console.warn(`[interview] Cleared an invalid restored selection: ${normalized.error}`)
      }
      answer.selectedOptionIds = normalized.selectedOptionIds
    }

    // Derived for every answer, not only the ones whose selection needed
    // clearing: `recordBatchAnswers` derives it for every question it records,
    // so a persisted `{ answer: '', skipped: false }` was answered by its own
    // account and blank by every other, inflating the answered count and
    // canonicalising as an unskipped blank.
    const skipped = isBatchAnswerSkipped(question, answer.answer, answer.selectedOptionIds ?? [])
    if (skipped !== answer.skipped) {
      // The serializer reads `skippedAt` for a skip and `answeredAt` otherwise,
      // so flipping the flag without moving the timestamp loses it.
      if (skipped) {
        answer.skippedAt = answer.skippedAt ?? answer.answeredAt ?? snapshot.updatedAt
        answer.answeredAt = null
      } else {
        answer.answeredAt = answer.answeredAt ?? answer.skippedAt ?? snapshot.updatedAt
      }
      answer.skipped = skipped
    }
  }
}

export function validateInterviewSessionSnapshot(value: unknown): InterviewSnapshotValidationResult {
  try {
    const record = requireRecord(value, 'snapshot')
    if (record.schemaVersion !== 1) fail('snapshot.schemaVersion', '1')

    const answersRecord = requireRecord(record.answers, 'snapshot.answers')

    const snapshot: InterviewSessionSnapshot = {
      schemaVersion: 1,
      winnerId: requireNonEmptyString(record.winnerId, 'snapshot.winnerId'),
      maxInitialQuestions: requireNonNegativeInteger(record.maxInitialQuestions, 'snapshot.maxInitialQuestions'),
      maxFollowUps: requireNonNegativeInteger(record.maxFollowUps, 'snapshot.maxFollowUps'),
      questions: requireArray(record.questions, 'snapshot.questions')
        .map((question, index) => requireQuestion(question, `snapshot.questions[${index}]`)),
      answers: Object.fromEntries(
        Object.entries(answersRecord)
          .map(([id, answer]) => [id, requireAnswer(answer, `snapshot.answers.${id}`)]),
      ),
      currentBatch: record.currentBatch === null || record.currentBatch === undefined
        ? null
        : requireBatch(record.currentBatch, 'snapshot.currentBatch'),
      batchHistory: requireArray(record.batchHistory, 'snapshot.batchHistory')
        .map((entry, index) => requireBatchHistoryEntry(entry, `snapshot.batchHistory[${index}]`)),
      followUpRounds: requireArray(record.followUpRounds, 'snapshot.followUpRounds')
        .map((round, index) => requireFollowUpRound(round, `snapshot.followUpRounds[${index}]`)),
      rawFinalYaml: requireNullableString(record.rawFinalYaml ?? null, 'snapshot.rawFinalYaml'),
      completedAt: requireNullableTimestamp(record.completedAt ?? null, 'snapshot.completedAt'),
      updatedAt: requireTimestamp(record.updatedAt, 'snapshot.updatedAt'),
    }

    checkSnapshotConsistency(snapshot)

    return { snapshot, error: null }
  } catch (error) {
    if (error instanceof SnapshotFieldError) {
      return { snapshot: null, error: error.message }
    }
    throw error
  }
}
