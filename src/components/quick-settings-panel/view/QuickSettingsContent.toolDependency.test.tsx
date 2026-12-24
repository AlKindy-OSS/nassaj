/**
 * B-1975: "Auto-expand tools" and "Show raw parameters" only act on tool cards,
 * so they are disabled (with the reason) while "Show tool calls" is off.
 *
 * RUNNER: vitest — jsdom.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      (options?.parent ? `${key}(${String(options.parent)})` : key),
    i18n: { language: 'ar' },
  }),
}));
vi.mock('../../../contexts/ThemeContext', () => ({ useTheme: () => ({ themeMode: 'light' }) }));
vi.mock('../../../shared/view/ui', () => ({ DarkModeToggle: () => null }));
vi.mock('../../../shared/view/ui/LanguageSelector', () => ({ default: () => null }));
vi.mock('./ClaudeUsageSection', () => ({ default: () => null }));
vi.mock('./SubscriptionsSection', () => ({ default: () => null }));

import type { QuickSettingsPreferences } from '../types';

import QuickSettingsContent from './QuickSettingsContent';

const base: QuickSettingsPreferences = {
  autoExpandTools: false,
  showRawParameters: false,
  showThinking: true,
  showToolCalls: true,
  hideErrors: false,
  hideSchedulingTools: false,
  autoScrollToBottom: true,
  showHardwareUsage: true,
  showSidebarSearch: false,
};

const NEEDS = 'quickSettings.toolDependency.needsToolCalls(quickSettings.showToolCalls)';

const checkbox = (labelKey: string) =>
  screen.getByText(labelKey).closest('label')!.querySelector('input[type="checkbox"]') as HTMLInputElement;

const renderWith = (prefs: Partial<QuickSettingsPreferences>) =>
  render(
    <QuickSettingsContent
      isDarkMode={false} isOpen preferences={{ ...base, ...prefs }} onPreferenceChange={vi.fn()}
      enterBehavior="auto" onEnterBehaviorChange={() => {}} enterAutoSends
    />,
  );

afterEach(() => cleanup());

describe('tool sub-toggles depend on "Show tool calls" (B-1975)', () => {
  it('are disabled with the reason while tool calls are hidden', () => {
    renderWith({ showToolCalls: false });
    expect(checkbox('quickSettings.autoExpandTools').disabled).toBe(true);
    expect(checkbox('quickSettings.showRawParameters').disabled).toBe(true);
    expect(screen.getAllByText(NEEDS)).toHaveLength(2);
    expect(checkbox('quickSettings.showThinking').disabled).toBe(false);
  });

  it('are enabled while tool calls are shown; raw parameters state their scope', () => {
    renderWith({ showToolCalls: true });
    expect(checkbox('quickSettings.autoExpandTools').disabled).toBe(false);
    expect(checkbox('quickSettings.showRawParameters').disabled).toBe(false);
    expect(screen.queryByText(NEEDS)).toBeNull();
    expect(screen.getByText('quickSettings.toolDependency.rawParamsScope')).toBeTruthy();
  });

  it('lists "Show tool calls" before the toggles that depend on it', () => {
    renderWith({});
    const order = ['quickSettings.showToolCalls', 'quickSettings.autoExpandTools', 'quickSettings.showRawParameters']
      .map((key) => screen.getByText(key));
    expect(order[0].compareDocumentPosition(order[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(order[1].compareDocumentPosition(order[2]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
