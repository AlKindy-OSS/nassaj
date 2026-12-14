/**
 * B-1976: once a window's reset time passes, its old percentage is not shown
 * as current; the bar says it is waiting for fresh numbers instead.
 *
 * RUNNER: vitest — jsdom.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options?.percent) return `${key}:${String(options.percent)}`;
      if (options?.index) return `${key}:${String(options.index)}/${String(options.total)}`;
      return key;
    },
    i18n: { language: 'en' },
  }),
}));

import ClaudeUsageBar from './ClaudeUsageBar';

const NOW = Date.parse('2026-12-14T10:00:00Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const fill = () => screen.getByRole('progressbar').firstElementChild as HTMLElement;

describe('ClaudeUsageBar after reset (B-1976)', () => {
  it('shows the percentage while the window is current', () => {
    render(<ClaudeUsageBar label="Session" utilization={64} resetsAt={new Date(NOW + 3_600_000).toISOString()} />);
    expect(screen.getByText('claudeUsage.percentUsed:64%')).toBeTruthy();
    expect(screen.queryByText('claudeUsage.pendingRefresh')).toBeNull();
  });

  it('hides a stale percentage once the reset time has passed', () => {
    render(<ClaudeUsageBar label="Session" utilization={64} resetsAt={new Date(NOW - 1_000).toISOString()} />);
    expect(screen.queryByText(/claudeUsage.percentUsed/)).toBeNull();
    expect(screen.getByText('claudeUsage.pendingRefresh')).toBeTruthy();
    expect(fill().style.width).toBe('0%');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
  });

  it('flips to pending at the reset moment while the panel stays open', () => {
    render(<ClaudeUsageBar label="Session" utilization={64} resetsAt={new Date(NOW + 5_000).toISOString()} />);
    expect(screen.queryByText('claudeUsage.pendingRefresh')).toBeNull();
    act(() => { vi.advanceTimersByTime(6_000); });
    expect(screen.getByText('claudeUsage.pendingRefresh')).toBeTruthy();
  });
});

describe('ClaudeUsageBar time-elapsed marker', () => {
  const DAY = 86_400_000;
  const WEEK = 7 * DAY;
  const marker = () => screen.queryByTestId('cycle-elapsed-tick');
  const caption = () => screen.queryByTestId('cycle-elapsed-caption');

  it('places a tick at the elapsed share of a weekly cycle with a day caption', () => {
    // 4.5 days into the 7-day window → day 5 of 7, tick at 64.29%.
    render(
      <ClaudeUsageBar label="Weekly" utilization={30} resetsAt={new Date(NOW + 2.5 * DAY).toISOString()} cycleMs={WEEK} />,
    );
    expect(marker()?.getAttribute('style')).toContain('inset-inline-start: 64.29%');
    expect(caption()?.textContent).toBe('usageCycle.nowDay:5/7');
  });

  it('anchors the caption to the tick from its end side past the middle', () => {
    render(
      <ClaudeUsageBar label="Weekly" utilization={30} resetsAt={new Date(NOW + 2.5 * DAY).toISOString()} cycleMs={WEEK} />,
    );
    expect(caption()?.getAttribute('style')).toContain('inset-inline-end: 35.71%');
  });

  it('anchors the caption from its start side before the middle', () => {
    render(
      <ClaudeUsageBar label="Weekly" utilization={30} resetsAt={new Date(NOW + 6 * DAY).toISOString()} cycleMs={WEEK} />,
    );
    expect(caption()?.getAttribute('style')).toContain('inset-inline-start: 14.29%');
    expect(caption()?.textContent).toBe('usageCycle.nowDay:1/7');
  });

  it('uses hours for the 5-hour session window', () => {
    render(
      <ClaudeUsageBar label="Session" utilization={10} resetsAt={new Date(NOW + 3_540_000).toISOString()} cycleMs={5 * 3_600_000} />,
    );
    expect(caption()?.textContent).toBe('usageCycle.nowHour:5/5');
  });

  it('renders no marker without a cycle length or reset time', () => {
    render(<ClaudeUsageBar label="Extra" utilization={10} resetsAt={null} cycleMs={WEEK} />);
    render(<ClaudeUsageBar label="Weekly" utilization={10} resetsAt={new Date(NOW + DAY).toISOString()} />);
    expect(marker()).toBeNull();
    expect(caption()).toBeNull();
  });

  it('drops the marker once the window resets', () => {
    render(<ClaudeUsageBar label="Weekly" utilization={10} resetsAt={new Date(NOW - 1_000).toISOString()} cycleMs={WEEK} />);
    expect(marker()).toBeNull();
  });

  it('moves the caption to the next day as time passes', () => {
    render(
      <ClaudeUsageBar label="Weekly" utilization={30} resetsAt={new Date(NOW + 3 * DAY + 30_000).toISOString()} cycleMs={WEEK} />,
    );
    expect(caption()?.textContent).toBe('usageCycle.nowDay:4/7');
    act(() => { vi.advanceTimersByTime(61_000); });
    expect(caption()?.textContent).toBe('usageCycle.nowDay:5/7');
  });
});
