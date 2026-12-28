import { ConfigurationDocsLink } from '@/components/config/ConfigurationDocsLink'
import { describeSettingSource } from '@/lib/aiQuestionSetting'
import type { SettingSource } from '@shared/aiQuestions'
import { AdvancedSettingRow } from './AdvancedSettings'
import { TriStateSetting } from './TriStateSetting'
import { UNATTENDED_DESCRIPTION, UNATTENDED_INHERITABLE_OPTIONS, UNATTENDED_ON_NOTE, UNATTENDED_OPTIONS } from './unattendedOptions'

interface UnattendedSettingRowProps {
  /** Whose setting this is, used for element ids and the help link's name. */
  scope: 'profile' | 'project' | 'ticket' | 'draft'
  value: boolean | null
  onChange: (value: boolean | null) => void
  /** What "Inherit" resolves to. Leave out at the top of the cascade. */
  inherited?: { enabled: boolean; source: SettingSource }
  disabled?: boolean
}

export const UnattendedSettingRow = ({ scope, value, onChange, inherited, disabled }: UnattendedSettingRowProps) => {
  const enabled = value ?? inherited?.enabled ?? false
  return (
    <AdvancedSettingRow
      label="Unattended mode"
      className="border-b border-border pb-3"
      description={UNATTENDED_DESCRIPTION}
      help={<ConfigurationDocsLink docsPath="/configuration#unattended-mode" label={scope === 'profile' ? 'Unattended mode' : `${scope === 'draft' ? 'ticket' : scope} Unattended mode`} description="Choose whether a run passes every approval on its own. Open the Unattended mode documentation." />}
    >
      <TriStateSetting
        idPrefix={`${scope}-unattended`}
        groupLabel="Unattended mode setting"
        options={inherited ? UNATTENDED_INHERITABLE_OPTIONS : UNATTENDED_OPTIONS}
        value={value}
        onChange={onChange}
        disabled={disabled}
        footer={(
          <div className="mt-1 max-w-48 text-right text-xs text-muted-foreground">
            {inherited && value === null && <p>Inherits <span className="font-medium text-foreground">{inherited.enabled ? 'On' : 'Off'}</span> from {describeSettingSource(inherited.source)}.</p>}
            {enabled && <p>{UNATTENDED_ON_NOTE}</p>}
          </div>
        )}
      />
    </AdvancedSettingRow>
  )
}
