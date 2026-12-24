/**
 * "Hide errors" (إخفاء الأخطاء) row in the Tool Display section of Quick Settings.
 *
 * RUNNER: vitest — jsdom.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
    i18n: { language: 'ar' },
  }),
}));
vi.mock('../../../contexts/ThemeContext', () => ({ useTheme: () => ({ themeMode: 'light' }) }));
vi.mock('../../../shared/view/ui', () => ({ DarkModeToggle: () => null }));
vi.mock('../../../shared/view/ui/LanguageSelector', () => ({ default: () => null }));
vi.mock('./ClaudeUsageSection', () => ({ default: () => null }));
vi.mock('./SubscriptionsSection', () => ({ default: () => null }));

import { TOOL_DISPLAY_TOGGLES } from '../constants';
import type { QuickSettingsPreferences } from '../types';

import QuickSettingsContent from './QuickSettingsContent';

const preferences: QuickSettingsPreferences = {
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

const renderContent = (prefs: QuickSettingsPreferences, onPreferenceChange = vi.fn()) => {
  render(
    <QuickSettingsContent
      isDarkMode={false} isOpen preferences={prefs} onPreferenceChange={onPreferenceChange}
      enterBehavior="auto" onEnterBehaviorChange={() => {}} enterAutoSends
    />,
  );
  return screen.getByText('quickSettings.hideErrors').closest('label')!
    .querySelector('input[type="checkbox"]') as HTMLInputElement;
};

afterEach(() => cleanup());

describe('quick-settings hideErrors row', () => {
  it('lives in the tool display section', () => {
    expect(TOOL_DISPLAY_TOGGLES.map((item) => item.key)).toContain('hideErrors');
  });

  it('is unchecked when off and toggles the hideErrors key', () => {
    const onPreferenceChange = vi.fn();
    const checkbox = renderContent(preferences, onPreferenceChange);
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(onPreferenceChange).toHaveBeenCalledWith('hideErrors', true);
  });

  it('reflects an enabled preference as checked', () => {
    expect(renderContent({ ...preferences, hideErrors: true }).checked).toBe(true);
  });
});
