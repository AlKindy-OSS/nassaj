import { useTranslation } from 'react-i18next';

interface UpdateProgressLineProps {
  /** 1-based number of the running step. */
  current: number;
  total: number;
  /** Completed steps over all steps, 0–100. */
  percent: number;
}

/** "Step N of M", the percentage and the single progress bar. */
export function UpdateProgressLine({ current, total, percent }: UpdateProgressLineProps) {
  const { t } = useTranslation('common');
  return (
    <div className="px-6 pb-4">
      <div className="mb-1.5 flex items-center justify-between gap-3 text-[13px] leading-6 text-muted-foreground">
        <span>{t('versionUpdate.stepperProgress', { current, total })}</span>
        <span dir="ltr" className="font-semibold tabular-nums text-foreground">{percent}%</span>
      </div>
      <div
        role="progressbar"
        aria-label={t('versionUpdate.ariaLabels.updateProgress', { percent })}
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-1.5 overflow-hidden rounded-full bg-primary/20"
      >
        {/* A block child starts at the inline start, so the fill grows the reading way in RTL too. */}
        <div
          aria-hidden="true"
          className="h-full rounded-full bg-primary transition-[width] duration-500 ease-out motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}
