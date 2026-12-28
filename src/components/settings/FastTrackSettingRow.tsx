import { ConfigurationDocsLink } from '@/components/config/ConfigurationDocsLink'
import { describeSettingSource } from '@/lib/aiQuestionSetting'
import type { SettingSource } from '@shared/aiQuestions'
import { AdvancedSettingRow } from './AdvancedSettings'
import { TriStateSetting } from './TriStateSetting'
import {
  FAST_TRACK_DESCRIPTION,
  FAST_TRACK_INHERITABLE_OPTIONS,
  FAST_TRACK_INTERVIEW_DESCRIPTION,
  FAST_TRACK_INTERVIEW_INHERITABLE_OPTIONS,
  FAST_TRACK_INTERVIEW_NEEDS_FAST_TRACK,
  FAST_TRACK_INTERVIEW_OPTIONS,
  FAST_TRACK_INTERVIEW_UNATTENDED,
  FAST_TRACK_ON_NOTE,
  FAST_TRACK_OPTIONS,
} from './fastTrackOptions'

interface Inherited {
  enabled: boolean
  source: SettingSource
}

interface FastTrackSettingRowProps {
  /** Whose setting this is, used for element ids and the help link's name. */
  scope: 'profile' | 'project' | 'ticket' | 'draft'
  value: boolean | null
  onChange: (value: boolean | null) => void
  interviewValue: boolean | null
  onInterviewChange: (value: boolean | null) => void
  /** What "Inherit" resolves to. Leave both out at the top of the cascade. */
  inherited?: Inherited
  inheritedInterview?: Inherited
  /** Resolved Unattended mode, which turns the interview off. */
  unattended: boolean
  disabled?: boolean
}

const inheritanceText = (inherited: Inherited | undefined, value: boolean | null) => inherited && value === null && (
  <p>Inherits <span className="font-medium text-foreground">{inherited.enabled ? 'On' : 'Off'}</span> from {describeSettingSource(inherited.source)}.</p>
)

const footerClass = 'mt-1 max-w-48 text-right text-xs text-muted-foreground'

/** Fast Track and, indented under it, whether it asks questions first. */
export const FastTrackSettingRow = ({ scope, value, onChange, interviewValue, onInterviewChange, inherited, inheritedInterview, unattended, disabled }: FastTrackSettingRowProps) => {
  const enabled = value ?? inherited?.enabled ?? false
  const owner = scope === 'profile' ? '' : `${scope === 'draft' ? 'ticket' : scope} `
  const shownInterview = unattended ? false : interviewValue
  return (
    <div className="space-y-3 border-b border-border pb-3">
      <AdvancedSettingRow
        label="Fast Track"
        description={FAST_TRACK_DESCRIPTION}
        help={<ConfigurationDocsLink docsPath="/configuration#fast-track" label={`${owner}Fast Track`} description="Choose whether a run skips the council and the PRD. Open the Fast Track documentation." />}
      >
        <TriStateSetting
          idPrefix={`${scope}-fast-track`}
          groupLabel="Fast Track setting"
          options={inherited ? FAST_TRACK_INHERITABLE_OPTIONS : FAST_TRACK_OPTIONS}
          value={value}
          onChange={onChange}
          disabled={disabled}
          footer={(
            <div className={footerClass}>
              {inheritanceText(inherited, value)}
              {enabled && <p>{FAST_TRACK_ON_NOTE}</p>}
            </div>
          )}
        />
      </AdvancedSettingRow>
      <div className="pl-4">
        <AdvancedSettingRow
          label="Fast Track interview"
          description={FAST_TRACK_INTERVIEW_DESCRIPTION}
          help={<ConfigurationDocsLink docsPath="/configuration#fast-track-interview" label={`${owner}Fast Track interview`} description="Choose whether Fast Track asks you questions before planning. Open the Fast Track interview documentation." />}
        >
          <TriStateSetting
            idPrefix={`${scope}-fast-track-interview`}
            groupLabel="Fast Track interview setting"
            options={inheritedInterview ? FAST_TRACK_INTERVIEW_INHERITABLE_OPTIONS : FAST_TRACK_INTERVIEW_OPTIONS}
            value={shownInterview}
            onChange={onInterviewChange}
            disabled={disabled || unattended || !enabled}
            footer={(
              <div className={footerClass}>
                {inheritanceText(inheritedInterview, shownInterview)}
                {unattended ? <p>{FAST_TRACK_INTERVIEW_UNATTENDED}</p> : !enabled && <p>{FAST_TRACK_INTERVIEW_NEEDS_FAST_TRACK}</p>}
              </div>
            )}
          />
        </AdvancedSettingRow>
      </div>
    </div>
  )
}
