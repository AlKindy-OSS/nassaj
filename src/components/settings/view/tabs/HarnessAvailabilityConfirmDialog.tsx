import { useTranslation } from 'react-i18next';

import SettingsConfirmDialog from '../SettingsConfirmDialog';

type HarnessAvailabilityConfirmDialogProps = {
  /** Display name of the harness being turned off. */
  name: string;
  /** Keys under `harnessAvailability.dependents` for this harness (may be empty). */
  dependents: readonly string[];
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/** Fixed lines, the same for every harness (ADR-258 D11, owner decision 4). */
const WARNING_KEYS = ['refused', 'running', 'scheduled', 'features', 'history', 'installed', 'notSandbox'] as const;

/** FSI/PDI isolation: a Latin name inside an Arabic sentence keeps its own direction. */
const isolate = (text: string) => `⁨${text}⁩`;

/**
 * Confirm before turning a harness off (ADR-258 D11): what gets refused, what
 * keeps working, and the product features that depend on this harness.
 */
export default function HarnessAvailabilityConfirmDialog({
  name,
  dependents,
  busy,
  onConfirm,
  onCancel,
}: HarnessAvailabilityConfirmDialogProps) {
  const { t } = useTranslation('settings');
  return (
    <SettingsConfirmDialog
      alert
      destructive
      busy={busy}
      title={t('harnessAvailability.confirmOff.title', { name: isolate(name) })}
      confirmLabel={t('harnessAvailability.confirmOff.confirm')}
      cancelLabel={t('harnessAvailability.confirmOff.cancel')}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <ul className="list-disc space-y-1 ps-5">
        {WARNING_KEYS.map((key) => <li key={key}>{t(`harnessAvailability.confirmOff.${key}`)}</li>)}
      </ul>
      <div className="space-y-1">
        <p className="font-medium">{t('harnessAvailability.dependentsTitle')}</p>
        {dependents.length > 0 ? (
          <ul className="list-disc space-y-1 ps-5">
            {dependents.map((key) => <li key={key}>{t(`harnessAvailability.dependents.${key}`)}</li>)}
          </ul>
        ) : (
          <p className="text-muted-foreground">{t('harnessAvailability.dependentsNone')}</p>
        )}
      </div>
    </SettingsConfirmDialog>
  );
}
