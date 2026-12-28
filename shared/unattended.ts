/**
 * Unattended mode: the run passes every human gate on its own.
 *
 * Resolved ticket, then project, then configuration, and frozen at ticket start.
 */
import type { SettingSource } from './aiQuestions'

export function resolveUnattendedSetting(
  ticketOverride: boolean | null | undefined,
  projectOverride: boolean | null | undefined,
  globalEnabled: boolean | null | undefined,
): { enabled: boolean; source: SettingSource } {
  // `??` semantics on purpose: `false` is a real override, not an absent one.
  if (ticketOverride !== null && ticketOverride !== undefined) return { enabled: ticketOverride, source: 'ticket' }
  if (projectOverride !== null && projectOverride !== undefined) return { enabled: projectOverride, source: 'project' }
  return { enabled: globalEnabled ?? false, source: 'profile' }
}
