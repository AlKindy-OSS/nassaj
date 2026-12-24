import type { CSSProperties } from 'react';
import type { LucideIcon } from 'lucide-react';

export type PreferenceToggleKey =
  | 'autoExpandTools'
  | 'showRawParameters'
  | 'showThinking'
  | 'showToolCalls'
  | 'hideErrors'
  | 'hideSchedulingTools'
  | 'autoScrollToBottom'
  | 'showHardwareUsage'
  | 'showSidebarSearch';

export type QuickSettingsPreferences = Record<PreferenceToggleKey, boolean>;

export type PreferenceToggleItem = {
  key: PreferenceToggleKey;
  labelKey: string;
  icon: LucideIcon;
  /** B-1975: the toggle only acts while this other toggle is on; disabled otherwise. */
  requires?: PreferenceToggleKey;
  /** B-1975: a standing note on what the toggle covers, shown while it is usable. */
  scopeHintKey?: string;
};

export type QuickSettingsHandleStyle = CSSProperties;
