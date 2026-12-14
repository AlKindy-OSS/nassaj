import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  clampUtilization,
  formatPercent,
  formatResetTime,
  isResetElapsed,
  usageBarColorClass,
} from '../claudeUsageHelpers';

import CycleElapsedMarker from './CycleElapsedMarker';

// Longest wait setTimeout honours exactly (~24.8 days); later resets wait for the next poll.
const MAX_TIMER_MS = 2_147_483_647;

/** True once `resetsAt` has passed; re-renders at that moment while mounted (B-1976). */
function useResetElapsed(resetsAt: string | null): boolean {
  const [elapsed, setElapsed] = useState(() => isResetElapsed(resetsAt));
  useEffect(() => {
    setElapsed(isResetElapsed(resetsAt));
    const target = resetsAt ? new Date(resetsAt).getTime() : Number.NaN;
    const wait = target - Date.now();
    if (!Number.isFinite(wait) || wait <= 0 || wait > MAX_TIMER_MS) return undefined;
    const timer = window.setTimeout(() => setElapsed(true), wait);
    return () => window.clearTimeout(timer);
  }, [resetsAt]);
  return elapsed;
}

type ClaudeUsageBarProps = {
  label: string;
  utilization: number;
  resetsAt: string | null;
  /** Length of the reset cycle; when known, a time-elapsed tick + caption is drawn. */
  cycleMs?: number | null;
};

/**
 * A single usage window: label + colored progress bar + percentage + reset hint,
 * plus a time-elapsed tick when the cycle length is known.
 * Presentational only. Uses logical properties / flex so it mirrors under RTL.
 */
export default function ClaudeUsageBar({
  label,
  utilization,
  resetsAt,
  cycleMs = null,
}: ClaudeUsageBarProps) {
  const { t, i18n } = useTranslation('settings');
  const locale = i18n.language;
  // After the reset the old percentage describes the previous window: show none.
  const resetElapsed = useResetElapsed(resetsAt);
  const value = resetElapsed ? 0 : clampUtilization(utilization);
  const percentLabel = formatPercent(value, locale);
  const resetText = resetElapsed ? null : formatResetTime(resetsAt, locale);

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-foreground">{label}</span>
        <span className="text-xs font-medium tabular-nums text-muted-foreground">
          {resetElapsed
            ? t('claudeUsage.pendingRefresh')
            : t('claudeUsage.percentUsed', { percent: percentLabel })}
        </span>
      </div>
      <CycleElapsedMarker resetsAt={resetElapsed ? null : resetsAt} cycleMs={cycleMs} showCaption>
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label={label}
          aria-valuenow={resetElapsed ? undefined : Math.round(value)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`h-full rounded-full transition-[width] duration-300 ${usageBarColorClass(value)}`}
            style={{ width: `${value}%` }}
          />
        </div>
      </CycleElapsedMarker>
      {resetText && (
        <p className="text-xs text-muted-foreground">
          {t('claudeUsage.resetsIn', { time: resetText })}
        </p>
      )}
    </div>
  );
}
