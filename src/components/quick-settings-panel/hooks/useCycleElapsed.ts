import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { cycleElapsed, type CycleElapsed } from '../cycleElapsed';
import { useMinuteClock } from './useMinuteClock';

export type CycleElapsedView = CycleElapsed & {
  /** Localized caption, e.g. "Now: day 5 of 7". */
  caption: string;
};

type ResolveCycleElapsed = (
  resetsAt: string | null | undefined,
  cycleMs: number | null | undefined,
) => CycleElapsedView | null;

/**
 * Resolver for the time-elapsed marker, refreshed every minute. Returns a
 * function so list surfaces (header, sidebar) call one hook for all windows.
 */
export function useCycleElapsedResolver(): ResolveCycleElapsed {
  const { t, i18n } = useTranslation('settings');
  const nowMs = useMinuteClock();
  const locale = i18n.language;

  return useCallback<ResolveCycleElapsed>(
    (resetsAt, cycleMs) => {
      const elapsed = cycleElapsed(resetsAt, cycleMs, nowMs);
      if (!elapsed) return null;
      const format = new Intl.NumberFormat(locale);
      const caption = t(elapsed.unit === 'day' ? 'usageCycle.nowDay' : 'usageCycle.nowHour', {
        index: format.format(elapsed.unitIndex),
        total: format.format(elapsed.unitTotal),
      });
      return { ...elapsed, caption };
    },
    [locale, nowMs, t],
  );
}
