/**
 * Where "now" sits inside a usage window's cycle — the time-elapsed marker
 * drawn on quota bars so consumption % can be read against time elapsed %.
 *
 * Pure: every surface (quick settings, settings, header, sidebar, credential
 * switcher) goes through `cycleElapsed`, so the math lives in one place.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** Cycle length of each Claude usage window; the cycle starts at `resetsAt − length`. */
export const CLAUDE_WINDOW_CYCLE_MS = {
  session: 5 * HOUR_MS,
  weeklyAllModels: WEEK_MS,
  weeklySonnet: WEEK_MS,
  weeklyOpus: WEEK_MS,
} as const;

export type CycleUnit = 'day' | 'hour';

export type CycleElapsed = {
  /** Share of the cycle already elapsed, 0 (inclusive) .. 1 (exclusive). */
  fraction: number;
  /** 1-based current unit, e.g. 5 in "day 5 of 7". */
  unitIndex: number;
  unitTotal: number;
  unit: CycleUnit;
};

/** Provider windows report their length in seconds; unknown or invalid → null. */
export function windowSecondsToCycleMs(windowSeconds: number | null | undefined): number | null {
  if (typeof windowSeconds !== 'number' || !Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    return null;
  }
  return windowSeconds * 1000;
}

/**
 * Elapsed position of `nowMs` in the cycle ending at `resetsAt`.
 *
 * Returns null — no marker — when the reset time or cycle length is unknown,
 * the reset has passed (the bar then waits for fresh figures), now falls before
 * the derived start (the assumed length disagrees with the data), or the cycle
 * is shorter than one hour (no unit to count in).
 */
export function cycleElapsed(
  resetsAt: string | null | undefined,
  cycleMs: number | null | undefined,
  nowMs: number,
): CycleElapsed | null {
  const endMs = Date.parse(resetsAt ?? '');
  if (!Number.isFinite(endMs) || typeof cycleMs !== 'number' || !Number.isFinite(cycleMs)) {
    return null;
  }
  const startMs = endMs - cycleMs;
  if (cycleMs < HOUR_MS || nowMs >= endMs || nowMs < startMs) return null;

  const unit: CycleUnit = cycleMs < DAY_MS ? 'hour' : 'day';
  const unitMs = unit === 'hour' ? HOUR_MS : DAY_MS;
  const unitTotal = Math.max(1, Math.round(cycleMs / unitMs));
  const elapsedMs = nowMs - startMs;
  const unitIndex = Math.min(unitTotal, Math.max(1, Math.ceil(elapsedMs / unitMs)));
  return { fraction: elapsedMs / cycleMs, unitIndex, unitTotal, unit };
}
