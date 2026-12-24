/**
 * Quick settings exposes the Appearance > Sidebar "show search & archive switcher"
 * preference (`showSidebarSearch`) as a View Options toggle.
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

import QuickSettingsContent from './QuickSettingsContent';
import type { QuickSettingsPreferences } from '../types';

const preferences: QuickSettingsPreferences = {
  autoExpandTools: false,
  showRawParameters: false,
  showThinking: false,
  showToolCalls: false,
  hideErrors: false,
  hideSchedulingTools: false,
  autoScrollToBottom: true,
  showHardwareUsage: false,
  showSidebarSearch: false,
};

afterEach(() => cleanup());

describe('quick-settings showSidebarSearch row', () => {
  it('renders an unchecked "quickSettings.showSidebarSearch" toggle when the preference is off', () => {
    render(
      <QuickSettingsContent
        isDarkMode={false} isOpen preferences={preferences} onPreferenceChange={() => {}}
        enterBehavior="auto" onEnterBehaviorChange={() => {}} enterAutoSends
      />,
    );
    const checkbox = screen.getByText('quickSettings.showSidebarSearch').closest('label')!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
  });

  it('checking it calls onPreferenceChange with the showSidebarSearch key', () => {
    const onPreferenceChange = vi.fn();
    render(
      <QuickSettingsContent
        isDarkMode={false} isOpen preferences={preferences} onPreferenceChange={onPreferenceChange}
        enterBehavior="auto" onEnterBehaviorChange={() => {}} enterAutoSends
      />,
    );
    const checkbox = screen.getByText('quickSettings.showSidebarSearch').closest('label')!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(onPreferenceChange).toHaveBeenCalledWith('showSidebarSearch', true);
  });

  it('reflects an already-enabled preference as checked', () => {
    render(
      <QuickSettingsContent
        isDarkMode={false} isOpen preferences={{ ...preferences, showSidebarSearch: true }} onPreferenceChange={() => {}}
        enterBehavior="auto" onEnterBehaviorChange={() => {}} enterAutoSends
      />,
    );
    const checkbox = screen.getByText('quickSettings.showSidebarSearch').closest('label')!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
  });
});
