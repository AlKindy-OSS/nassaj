/**
 * Time-elapsed caption on the compact header badges: no room for a tick, so
 * "Now: hour N of 5" / "day N of 7" travels in the aria-label (and tooltip).
 *
 * RUNNER: vitest (jsdom).
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      (opts?.index ? `${key}:${String(opts.index)}/${String(opts.total)}` : key),
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../../auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 7 } }) }));

const NOW = Date.parse('2026-12-14T10:00:00Z');
const HOUR = 3_600_000;

vi.mock('../../../quick-settings-panel/hooks/useClaudeUsageShared', () => ({
  useClaudeUsageShared: () => ({
    status: 'success',
    refetch: () => {},
    data: {
      plan: 'max',
      // 3.5h into the 5h session window → hour 4 of 5.
      session: { utilization: 10, resetsAt: new Date(NOW + 1.5 * HOUR).toISOString() },
      // 4.5 days into the week → day 5 of 7.
      weeklyAllModels: { utilization: 40, resetsAt: new Date(NOW + 60 * HOUR).toISOString() },
      weeklySonnet: { utilization: 93, resetsAt: new Date(NOW + 60 * HOUR).toISOString() },
      weeklyOpus: { utilization: 5, resetsAt: null },
      extraUsage: null,
      fetchedAt: new Date(NOW).toISOString(),
      stale: false,
    },
  }),
}));

vi.mock('../../../quick-settings-panel/hooks/useAnthropicApiSpend', () => ({
  useAnthropicApiSpend: () => ({ status: 'none' }),
}));

import { __resetSelectedProviderStore } from '../../../../stores/selectedProviderStore';

import HeaderUsageIndicator from './HeaderUsageIndicator';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  __resetSelectedProviderStore();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const labels = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[aria-label]')).map((el) => el.getAttribute('aria-label') ?? '');

describe('HeaderUsageIndicator time-elapsed caption', () => {
  it('adds the cycle position to each window with a known cycle', () => {
    const { container } = render(<HeaderUsageIndicator sessionProvider="claude" />);
    const all = labels(container);
    expect(all.some((l) => l.startsWith('claudeUsage.windows.session') && l.endsWith('usageCycle.nowHour:4/5'))).toBe(true);
    expect(all.some((l) => l.startsWith('claudeUsage.windows.weeklyAllModels') && l.endsWith('usageCycle.nowDay:5/7'))).toBe(true);
  });

  it('adds nothing when the reset time is unknown', () => {
    const { container } = render(<HeaderUsageIndicator sessionProvider="claude" />);
    const opus = labels(container).find((l) => l.startsWith('claudeUsage.windows.weeklyOpus'));
    expect(opus).toBeDefined();
    expect(opus).not.toContain('usageCycle');
  });
});

describe('Claude quota tooltips', () => {
  it.each([
    ['C', 'session', 10, 'usageCycle.nowHour:4/5'],
    ['W', 'weeklyAllModels', 40, 'usageCycle.nowDay:5/7'],
    ['S', 'weeklySonnet', 93, 'usageCycle.nowDay:5/7'],
    ['O', 'weeklyOpus', 5, null],
  ] as const)('%s shows usage once and marks known cycle times', (letter, key, used, caption) => {
    render(<HeaderUsageIndicator sessionProvider="claude" />);
    const label = `claudeUsage.windows.${key}`;
    const badge = screen.getByLabelText(new RegExp(`^${label}: ${used}%`));
    expect(badge.textContent).toBe(`${letter}${used}%`);
    fireEvent.mouseEnter(badge);
    act(() => vi.advanceTimersByTime(400));

    const tooltip = screen.getByRole('tooltip');
    const bar = within(tooltip).getByRole('progressbar', { name: label });
    expect(bar.getAttribute('aria-valuenow')).toBe(String(used));
    expect(bar.firstElementChild?.getAttribute('style')).toBe(`width: ${used}%;`);
    expect(tooltip.textContent).not.toMatch(/%|max/);
    expect(within(tooltip).queryAllByTestId('cycle-elapsed-tick')).toHaveLength(caption ? 1 : 0);
    expect(within(tooltip).queryAllByText('claudeUsage.resetsIn')).toHaveLength(caption ? 1 : 0);
    if (caption) expect(tooltip.textContent).toContain(caption);
  });
});
