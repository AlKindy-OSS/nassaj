import { Monitor, Moon, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useTheme } from '../../../contexts/ThemeContext';
import { DarkModeToggle } from '../../../shared/view/ui';
import LanguageSelector from '../../../shared/view/ui/LanguageSelector';
import {
  SETTING_ROW_CLASS,
  TOOL_DISPLAY_TOGGLES,
  VIEW_OPTION_TOGGLES,
} from '../constants';
import type {
  PreferenceToggleItem,
  PreferenceToggleKey,
  QuickSettingsPreferences,
} from '../types';
import type { EnterBehavior } from '../../../lib/enter-behavior';

import ClaudeUsageSection from './ClaudeUsageSection';
import QuickSettingsEnterBehaviorRow from './QuickSettingsEnterBehaviorRow';
import QuickSettingsSection from './QuickSettingsSection';
import QuickSettingsToggleRow from './QuickSettingsToggleRow';
import SubscriptionsSection from './SubscriptionsSection';

type QuickSettingsContentProps = {
  isDarkMode: boolean;
  // Whether the panel is open — gates Claude usage fetching/polling.
  isOpen: boolean;
  preferences: QuickSettingsPreferences;
  onPreferenceChange: (key: PreferenceToggleKey, value: boolean) => void;
  /** T-5: session provider passthrough for ClaudeUsageSection's cross-provider label. */
  sessionProvider?: string | null;
  /** ‏T-1319: نيّة سلوك Enter المخزَّنة (‏`auto|send|newline`). */
  enterBehavior: EnterBehavior;
  onEnterBehaviorChange: (value: EnterBehavior) => void;
  /** ماذا تعني `'auto'` على هذا الجهاز الآن — محلولةٌ عرضاً لا مخزَّنة. */
  enterAutoSends: boolean;
};

export default function QuickSettingsContent({
  isDarkMode,
  isOpen,
  preferences,
  onPreferenceChange,
  sessionProvider,
  enterBehavior,
  onEnterBehaviorChange,
  enterAutoSends,
}: QuickSettingsContentProps) {
  const { t } = useTranslation('settings');
  const { themeMode } = useTheme() as { themeMode: string };
  // B-1977: the icon names the chosen mode; "system" is not shown as its resolved sun or moon.
  const ThemeIcon = themeMode === 'system' ? Monitor : isDarkMode ? Moon : Sun;

  // Why a row cannot change now: a parent toggle that is off.
  const blockReason = ({ requires }: PreferenceToggleItem): string | undefined => {
    if (requires && !preferences[requires]) {
      const parent = TOOL_DISPLAY_TOGGLES.find((item) => item.key === requires);
      return t('quickSettings.toolDependency.needsToolCalls', { parent: t(parent?.labelKey ?? requires) });
    }
    return undefined;
  };

  const renderToggleRows = (items: PreferenceToggleItem[]) => (
    items.map((item) => {
      const reason = blockReason(item);
      return (
        <QuickSettingsToggleRow
          key={item.key}
          label={t(item.labelKey)}
          icon={item.icon}
          checked={preferences[item.key]}
          onCheckedChange={(value) => onPreferenceChange(item.key, value)}
          disabled={reason !== undefined}
          hint={reason ?? (item.scopeHintKey ? t(item.scopeHintKey) : undefined)}
        />
      );
    })
  );

  return (
    <div className="flex-1 space-y-6 overflow-y-auto overflow-x-hidden bg-background p-4">
      <ClaudeUsageSection isOpen={isOpen} sessionProvider={sessionProvider} />

      {/* Collapsed by default: it gates its own fetch on being expanded. */}
      <SubscriptionsSection isOpen={isOpen} />

      <QuickSettingsSection title={t('quickSettings.sections.appearance')}>
        <div className={SETTING_ROW_CLASS}>
          <span className="flex items-center gap-2 text-sm text-foreground">
            <ThemeIcon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            {t('appearanceSettings.themeMode.label')}
          </span>
          <DarkModeToggle />
        </div>
        <LanguageSelector compact rowClassName={SETTING_ROW_CLASS} />
      </QuickSettingsSection>

      <QuickSettingsSection title={t('quickSettings.sections.toolDisplay')}>
        {renderToggleRows(TOOL_DISPLAY_TOGGLES)}
      </QuickSettingsSection>

      <QuickSettingsSection title={t('quickSettings.sections.viewOptions')}>
        {renderToggleRows(VIEW_OPTION_TOGGLES)}
      </QuickSettingsSection>

      <QuickSettingsSection title={t('quickSettings.sections.inputSettings')}>
        <QuickSettingsEnterBehaviorRow
          value={enterBehavior}
          onChange={onEnterBehaviorChange}
          autoSends={enterAutoSends}
        />
      </QuickSettingsSection>
    </div>
  );
}
