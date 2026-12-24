/**
 * The "Local models" row of the agent update center's switches. It is not a
 * harness: its switch is the feature switch `local_models.enabled` itself, so
 * turning it off also hides the Settings > Agents tile and the picker blocks.
 */
import { useTranslation } from 'react-i18next';

import { confirmDialog } from '../../../../shared/dialogs/dialogService';
import { useLocalModelsFeature } from '../../hooks/useLocalModelsFeature';
import SettingsToggle from '../SettingsToggle';

export default function LocalModelsAvailabilityRow() {
  const { t } = useTranslation('settings');
  const { feature, busy, failed, setEnabled } = useLocalModelsFeature();
  if (!feature?.canManage) return null;

  const toggle = async (next: boolean) => {
    const accepted = await confirmDialog(next ? {
      title: t('localModels.switch.onTitle'),
      message: `${t('localModels.disclosure')}\n\n${t('localModels.consent')}`,
      confirmLabel: t('localModels.switch.onConfirm'),
    } : {
      title: t('localModels.switch.offTitle'),
      message: t('localModels.switch.offMessage'),
      confirmLabel: t('localModels.switch.offConfirm'),
    });
    if (accepted) await setEnabled(next);
  };

  return (
    <li className="min-w-0 space-y-2 py-3 last:pb-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
        <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
          <h4 className="text-base font-semibold text-foreground">{t('mainTabs.localModels')}</h4>
          <p className="text-[13px] text-muted-foreground">
            {t(feature.enabled ? 'localModels.switch.stateOn' : 'localModels.switch.stateOff')}
          </p>
        </div>
        <div className="col-start-2 row-start-1 flex sm:col-start-3">
          <SettingsToggle
            checked={feature.enabled}
            onChange={(next) => { void toggle(next); }}
            ariaLabel={t('localModels.enable')}
            disabled={busy}
          />
        </div>
      </div>
      {failed && <p role="alert" className="text-[13px] text-danger">{t('localModels.settingsFailed')}</p>}
    </li>
  );
}
