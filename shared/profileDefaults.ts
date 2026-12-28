/**
 * Configuration defaults both halves of the app need.
 *
 * These lived in `server/db/defaults.ts`, which imports `server/lib/constants`,
 * so seven SPA components importing them dragged a server database module —
 * and everything it transitively imports — into `dist/client`.
 *
 * This is a split, not a move: the server's own file still exists and still
 * owns the two defaults the SPA never reads. Nothing here may import a server
 * module, or the bundle problem comes straight back.
 */
import { AI_QUESTION_WINDOW_DEFAULT_MS } from './aiQuestions'

export const SHARED_PROFILE_DEFAULTS = {
  manualQaEnabled: true,
  aiQuestionsEnabled: true,
  aiQuestionWindow: AI_QUESTION_WINDOW_DEFAULT_MS,
  unattendedEnabled: false,
  fastTrackEnabled: false,
  fastTrackInterviewEnabled: true,
  minCouncilQuorum: 2,
  // Three separate settings that happen to start at twenty minutes, and they
  // stay three literals on purpose. Each is independently editable per
  // configuration, project and ticket, and each measures a different thing: how
  // long one coding iteration may run, how long execution setup may run, and
  // how long one council member has to answer. Writing two of them as the third
  // would say they move together, which nothing in the product makes true.
  // `server/lib/constants.ts` names the last of them `COUNCIL_RESPONSE_TIMEOUT_MS`
  // because the server needs it as a timeout, not because the other two follow it.
  perIterationTimeout: 1_200_000,
  executionSetupTimeout: 1_200_000,
  councilResponseTimeout: 1_200_000,
  interviewQuestions: 50,
  coverageFollowUpBudgetPercent: 20,
  maxCoveragePasses: 2,
  maxPrdCoveragePasses: 5,
  maxBeadsCoveragePasses: 5,
  structuredRetryCount: 1,
  maxIterations: 5,
  opencodeRetryLimit: 10,
  opencodeRetryDelay: 60_000,
  opencodeSteps: 0,
  toolInputMaxChars: 4000,
  toolOutputMaxChars: 12_000,
  toolErrorMaxChars: 6_000,
} as const

/** Defaults used only by the configuration-level assistant, never by projects or tickets. */
export const PROFILE_CHAT_DEFAULTS = {
  chatModel: null,
  chatModelVariant: null,
  saveChatSessions: true,
} as const
