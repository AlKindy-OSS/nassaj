import { Workflow } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { COORDINATION_LEVELS } from '../../../../../../../../shared/coordinationDirectives';
import { useUiPreferences } from '../../../../../../../hooks/useUiPreferences';
import SegmentedControl from '../../../../SegmentedControl';
import SettingsSection from '../../../../SettingsSection';

/** One default for every agent, above the agent selector. */
export default function DelegationModeSection() {
  const { t } = useTranslation(['settings', 'chat']);
  const { preferences, setPreference } = useUiPreferences();
  const label = t('agents.defaults.coordinationLevel.label');

  return (
    <SettingsSection
      icon={Workflow}
      title={label}
      description={t('agents.defaults.coordinationLevel.description')}
    >
      <SegmentedControl
        options={COORDINATION_LEVELS.map((level) => ({
          value: level,
          label: t(`chat:coordinationLevel.levels.${level}.full`),
        }))}
        value={preferences.defaultCoordinationLevel}
        onChange={(level) => setPreference('defaultCoordinationLevel', level)}
        label={label}
      />
    </SettingsSection>
  );
}
