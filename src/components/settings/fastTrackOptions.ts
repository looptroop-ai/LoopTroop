import { FAST_TRACK_MAX_INTERVIEW_QUESTIONS } from '@shared/fastTrack'
import type { TriStateOption } from './TriStateSetting'

const ON: TriStateOption = {
  value: true,
  label: 'On',
  tooltip: 'One model writes the bead plan and you approve it. There is no council voting, PRD or Manual QA.',
}

const OFF: TriStateOption = {
  value: false,
  label: 'Off',
  tooltip: 'The full workflow, with council voting, a PRD and coverage checks.',
}

const INHERIT: TriStateOption = {
  value: null,
  label: 'Inherit',
  tooltip: 'Follow the level above: the project for a ticket, the configuration for a project. Change it there and this follows.',
}

const INTERVIEW_ON: TriStateOption = {
  value: true,
  label: 'On',
  tooltip: `The model asks up to ${FAST_TRACK_MAX_INTERVIEW_QUESTIONS} questions in one batch, or none when nothing is unclear, then plans.`,
}

const INTERVIEW_OFF: TriStateOption = {
  value: false,
  label: 'Off',
  tooltip: 'No questions. The plan is written from the ticket description and the relevant files.',
}

/** For the configuration screen, which is the top of the cascade. */
export const FAST_TRACK_OPTIONS: readonly TriStateOption[] = [ON, OFF]
export const FAST_TRACK_INTERVIEW_OPTIONS: readonly TriStateOption[] = [INTERVIEW_ON, INTERVIEW_OFF]

/** For a project or a ticket, either of which can hand the choice upward. */
export const FAST_TRACK_INHERITABLE_OPTIONS: readonly TriStateOption[] = [INHERIT, ON, OFF]
export const FAST_TRACK_INTERVIEW_INHERITABLE_OPTIONS: readonly TriStateOption[] = [INHERIT, INTERVIEW_ON, INTERVIEW_OFF]

export const FAST_TRACK_DESCRIPTION = 'A shorter run: one model plans the work, with no council voting and no PRD.'
export const FAST_TRACK_ON_NOTE = 'While this is On, Manual QA is Off.'
export const FAST_TRACK_INTERVIEW_DESCRIPTION = `Ask up to ${FAST_TRACK_MAX_INTERVIEW_QUESTIONS} questions before planning.`
export const FAST_TRACK_INTERVIEW_NEEDS_FAST_TRACK = 'Used only when Fast Track is On.'
export const FAST_TRACK_INTERVIEW_UNATTENDED = 'Off while Unattended mode is On.'
