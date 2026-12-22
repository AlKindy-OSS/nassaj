import { useId } from 'react';
import { ImageIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useRemoteImages } from '../../../../../hooks/useRemoteImages';
import { Button } from '../../../../../shared/view/ui';
import SettingsSection from '../../SettingsSection';

/** Browser-local controls for loading remote images in chat. */
export default function RemoteImagesSection() {
  const { t } = useTranslation('settings');
  const { mode, setMode, origins, revoke, failed, accountKey } = useRemoteImages();
  const warning = useId();
  return (
    <SettingsSection icon={ImageIcon} title={t('remoteImages.title')}>
      <fieldset aria-describedby={warning} disabled={!accountKey} className="min-w-0">
        <legend className="text-sm font-medium">{t('remoteImages.legend')}</legend>
        <p id={warning} className="my-2 text-sm leading-relaxed text-muted-foreground">
          {t('remoteImages.warning')}
        </p>
        {(['off', 'ask', 'always'] as const).map(option => (
          <label key={option} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
            <input type="radio" name={warning} value={option} checked={mode === option}
              className="size-4 shrink-0 accent-primary" onChange={() => setMode(option)} />
            {t(`remoteImages.${option}`)}
          </label>
        ))}
      </fieldset>
      {failed && <p role="alert" className="text-sm text-danger">{t('remoteImages.failed')}</p>}
      {origins.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-sm font-medium">{t('remoteImages.allowed')}</h4>
          <ul>
            {origins.map(origin => (
              <li key={origin} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <bdi dir="ltr" className="min-w-0 [overflow-wrap:anywhere]">{origin}</bdi>
                <Button type="button" variant="outline" onClick={() => revoke(origin)}
                  aria-label={t('remoteImages.revokeSite', { origin })}>
                  {t('remoteImages.revoke')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </SettingsSection>
  );
}
