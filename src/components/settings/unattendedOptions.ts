import type { TriStateOption } from './TriStateSetting'

const ON: TriStateOption = {
  value: true,
  label: 'On',
  tooltip: 'The run never stops to ask you anything. It skips the interview questions, approves each plan itself and finishes with the pull request open for you to merge.',
}

const OFF: TriStateOption = {
  value: false,
  label: 'Off',
  tooltip: 'The run stops for your answers, approvals and pull request review, as usual.',
}

const INHERIT: TriStateOption = {
  value: null,
  label: 'Inherit',
  tooltip: 'Follow the level above: the project for a ticket, the configuration for a project. Change it there and this follows.',
}

/** For the configuration screen, which is the top of the cascade. */
export const UNATTENDED_OPTIONS: readonly TriStateOption[] = [ON, OFF]

/** For a project or a ticket, either of which can hand the choice upward. */
export const UNATTENDED_INHERITABLE_OPTIONS: readonly TriStateOption[] = [INHERIT, ON, OFF]

export const UNATTENDED_DESCRIPTION = 'Run from start to finish without asking you anything.'
export const UNATTENDED_ON_NOTE = 'While this is On, Manual QA, AI questions and the Fast Track interview are Off.'
