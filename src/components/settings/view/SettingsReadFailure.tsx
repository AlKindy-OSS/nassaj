import { useTranslation } from 'react-i18next';

import { Button } from '../../../shared/view/ui';

/** Keep an unreadable setting distinct from a confirmed off or empty state. */
export default function SettingsReadFailure({ message, retry }: { message: string; retry: () => void }) {
  const { t } = useTranslation('settings');
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p role="alert" className="text-[13px] leading-relaxed text-danger">{message}</p>
      <Button type="button" size="sm" variant="outline" onClick={retry}>{t('readFailure.retry')}</Button>
    </div>
  );
}
