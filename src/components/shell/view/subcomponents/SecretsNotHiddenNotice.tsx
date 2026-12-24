// design-ok-file: سطح الطرفية داكن في الوضعين — انظر Shell.tsx.
import { useTranslation } from 'react-i18next';

/** T-2255: the warning above every terminal on Windows, where no hook hides secrets from an agent typed by hand. */
export default function SecretsNotHiddenNotice() {
  const { t } = useTranslation('terminals');
  return (
    <div role="note" className="flex-shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1 text-center text-[11px] text-amber-300">
      {t('status.secretsNotHidden')}
    </div>
  );
}
