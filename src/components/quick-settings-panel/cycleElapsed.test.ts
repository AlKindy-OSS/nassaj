/**
 * Time-elapsed marker math: where "now" sits inside a usage window's cycle.
 *
 * RUNNER: vitest.
 */
import { describe, expect, it } from 'vitest';

import { CLAUDE_WINDOW_CYCLE_MS, cycleElapsed, windowSecondsToCycleMs } from './cycleElapsed';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const END = Date.parse('2026-12-20T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

describe('cycleElapsed', () => {
  it('returns null without a reset time', () => {
    expect(cycleElapsed(null, WEEK, END - DAY)).toBeNull();
    expect(cycleElapsed(undefined, WEEK, END - DAY)).toBeNull();
    expect(cycleElapsed('not a date', WEEK, END - DAY)).toBeNull();
  });

  it('returns null without a usable cycle length', () => {
    expect(cycleElapsed(iso(END), null, END - DAY)).toBeNull();
    expect(cycleElapsed(iso(END), 0, END - DAY)).toBeNull();
    expect(cycleElapsed(iso(END), Number.NaN, END - DAY)).toBeNull();
  });

  it('returns null once the reset time has passed', () => {
    expect(cycleElapsed(iso(END), WEEK, END)).toBeNull();
    expect(cycleElapsed(iso(END), WEEK, END + 1)).toBeNull();
  });

  it('returns null when now is before the cycle start (cycle length disagrees)', () => {
    expect(cycleElapsed(iso(END), WEEK, END - WEEK - 1)).toBeNull();
  });

  it('counts day 1 of 7 exactly at the cycle start', () => {
    expect(cycleElapsed(iso(END), WEEK, END - WEEK)).toEqual({
      fraction: 0, unitIndex: 1, unitTotal: 7, unit: 'day',
    });
  });

  it('switches day on the boundary, not before', () => {
    const start = END - WEEK;
    expect(cycleElapsed(iso(END), WEEK, start + DAY)?.unitIndex).toBe(1);
    expect(cycleElapsed(iso(END), WEEK, start + DAY + 1)?.unitIndex).toBe(2);
    expect(cycleElapsed(iso(END), WEEK, start + 4.5 * DAY)?.unitIndex).toBe(5);
    expect(cycleElapsed(iso(END), WEEK, END - 1)?.unitIndex).toBe(7);
  });

  it('gives the elapsed fraction of the cycle', () => {
    expect(cycleElapsed(iso(END), WEEK, END - WEEK + 3.5 * DAY)?.fraction).toBeCloseTo(0.5);
  });

  it('counts hours for the 5-hour session window', () => {
    const r = cycleElapsed(iso(END), CLAUDE_WINDOW_CYCLE_MS.session, END - 3 * HOUR);
    expect(r).toEqual({ fraction: 0.4, unitIndex: 2, unitTotal: 5, unit: 'hour' });
  });

  it('returns null for windows shorter than one hour', () => {
    expect(cycleElapsed(iso(END), 30 * 60_000, END - 60_000)).toBeNull();
  });
});

describe('windowSecondsToCycleMs', () => {
  it('converts a provider window length', () => {
    expect(windowSecondsToCycleMs(18_000)).toBe(5 * HOUR);
  });
  it('returns null for unknown lengths', () => {
    expect(windowSecondsToCycleMs(undefined)).toBeNull();
    expect(windowSecondsToCycleMs(0)).toBeNull();
    expect(windowSecondsToCycleMs(Number.NaN)).toBeNull();
  });
});

describe('CLAUDE_WINDOW_CYCLE_MS', () => {
  it('knows the Claude window lengths', () => {
    expect(CLAUDE_WINDOW_CYCLE_MS).toEqual({
      session: 5 * HOUR, weeklyAllModels: WEEK, weeklySonnet: WEEK, weeklyOpus: WEEK,
    });
  });
});
