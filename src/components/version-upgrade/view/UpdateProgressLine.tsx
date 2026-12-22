import { useTranslation } from 'react-i18next';

interface UpdateProgressLineProps {
  /** 1-based number of the running step. */
  current: number;
  total: number;
  /** Completed steps over all steps, 0–100. */
  percent: number;
  elapsed: string | null;
}

/** "Step N of M", elapsed time, the percentage and the single progress bar. */
export function UpdateProgressLine({ current, total, percent, elapsed }: UpdateProgressLineProps) {
  const { t } = useTranslation('common');
  return (
    <div className="px-6 pb-4">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-3 text-[13px] leading-6 text-muted-foreground">
        <span>{t('versionUpdate.stepperProgress', { current, total })}</span>
        <span className="ms-auto inline-flex items-center gap-3 whitespace-nowrap tabular-nums text-foreground">
          {elapsed !== null && (
            <span>
              {t('versionUpdate.elapsedTotal')}{' '}
              <bdi dir="ltr" role="timer" aria-label={t('versionUpdate.elapsedTotal')}>{elapsed}</bdi>
            </span>
          )}
          <span dir="ltr" className="font-semibold">{percent}%</span>
        </span>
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
