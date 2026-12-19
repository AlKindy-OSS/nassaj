/**
 * B-1977: the theme row icon names the chosen mode; "system" has its own icon
 * instead of borrowing the sun or moon of whatever it resolves to.
 *
 * RUNNER: vitest — jsdom.
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const theme = vi.hoisted(() => ({ themeMode: 'system' as string }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'ar' } }),
}));
vi.mock('../../../contexts/ThemeContext', () => ({ useTheme: () => ({ themeMode: theme.themeMode }) }));
vi.mock('../../../shared/view/ui', () => ({ DarkModeToggle: () => null }));
vi.mock('../../../shared/view/ui/LanguageSelector', () => ({ default: () => null }));
vi.mock('./ClaudeUsageSection', () => ({ default: () => null }));
vi.mock('./SubscriptionsSection', () => ({ default: () => null }));

import type { QuickSettingsPreferences } from '../types';

import QuickSettingsContent from './QuickSettingsContent';

const preferences = {
  autoExpandTools: false, showRawParameters: false, showThinking: true, showToolCalls: true,
  hideErrors: false,
  hideSchedulingTools: false, autoScrollToBottom: true, showHardwareUsage: true,
} as QuickSettingsPreferences;

const themeRowIcon = (isDarkMode: boolean) => {
  const { getByText } = render(
    <QuickSettingsContent
      isDarkMode={isDarkMode} isOpen preferences={preferences} onPreferenceChange={vi.fn()}
      enterBehavior="auto" onEnterBehaviorChange={() => {}} enterAutoSends
    />,
  );
  return getByText('appearanceSettings.themeMode.label').querySelector('svg')!.getAttribute('class') ?? '';
};

afterEach(cleanup);

describe('theme row icon (B-1977)', () => {
  it.each([
    ['system', true, 'lucide-monitor'],
    ['system', false, 'lucide-monitor'],
    ['dark', true, 'lucide-moon'],
    ['light', false, 'lucide-sun'],
  ])('mode %s (dark=%s) shows %s', (mode, dark, icon) => {
    theme.themeMode = mode;
    expect(themeRowIcon(dark)).toContain(icon);
  });
});
