import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';

import { useDeviceSettings } from '../../../hooks/useDeviceSettings';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { useUiPreferences } from '../../../hooks/useUiPreferences';
import { useTheme } from '../../../contexts/ThemeContext';
import { FINE_POINTER_QUERY, resolveEnterSends, type EnterBehavior } from '../../../lib/enter-behavior';
import { useQuickSettingsDrag } from '../hooks/useQuickSettingsDrag';
import { useQuickSettingsSessionProvider } from '../sessionProviderStore';
import type { PreferenceToggleKey, QuickSettingsPreferences } from '../types';

import QuickSettingsContent from './QuickSettingsContent';
import QuickSettingsHandle from './QuickSettingsHandle';
import QuickSettingsPanelHeader from './QuickSettingsPanelHeader';

/**
 * The side notch and its quick-settings drawer. Mounted once in
 * AuthenticatedApp so it is available on every signed-in page, not only in
 * chat. It sits above the settings modal (z-[9999]) so it works there too.
 */
export default function QuickSettingsPanelView() {
  // T-5: provider of the chat on screen (null elsewhere) for the usage section.
  const sessionProvider = useQuickSettingsSessionProvider();
  const [isOpen, setIsOpen] = useState(false);
  const handleRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerId = useId();
  const titleId = useId();
  const { isMobile } = useDeviceSettings({ trackPWA: false });
  const { isDarkMode } = useTheme();
  const { preferences, setPreference } = useUiPreferences();
  const {
    isDragging,
    handleStyle,
    startDrag,
    consumeSuppressedClick,
  } = useQuickSettingsDrag({ isMobile });

  const quickSettingsPreferences = useMemo<QuickSettingsPreferences>(() => ({
    autoExpandTools: preferences.autoExpandTools,
    showRawParameters: preferences.showRawParameters,
    showThinking: preferences.showThinking,
    showToolCalls: preferences.showToolCalls,
    hideErrors: preferences.hideErrors,
    hideSchedulingTools: preferences.hideSchedulingTools,
    autoScrollToBottom: preferences.autoScrollToBottom,
    showHardwareUsage: preferences.showHardwareUsage,
    showSidebarSearch: preferences.showSidebarSearch,
  }), [
    preferences.autoExpandTools,
    preferences.autoScrollToBottom,
    preferences.showToolCalls,
    preferences.hideErrors,
    preferences.hideSchedulingTools,
    preferences.showRawParameters,
    preferences.showThinking,
    preferences.showHardwareUsage,
    preferences.showSidebarSearch,
  ]);

  // ‏T-1319: نتيجة `'auto'` على هذا الجهاز الآن، تُعرض تحت المنتقي. حسابُ عرضٍ
  // بحت — لا يُكتب ولا يُزامَن، وإلّا صعدت نتيجةُ الهاتف إلى الحساب فوق النيّة.
  const hasFinePointer = useMediaQuery(FINE_POINTER_QUERY);
  const enterAutoSends = resolveEnterSends('auto', { hasFinePointer });

  const handleEnterBehaviorChange = useCallback(
    (value: EnterBehavior) => {
      setPreference('enterBehavior', value);
    },
    [setPreference],
  );

  const handlePreferenceChange = useCallback(
    (key: PreferenceToggleKey, value: boolean) => {
      setPreference(key, value);
    },
    [setPreference],
  );

  const handleToggleFromHandle = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      // A drag releases a click event as well; this guard prevents accidental toggles.
      if (consumeSuppressedClick()) {
        event.preventDefault();
        return;
      }

      setIsOpen((previous) => !previous);
    },
    [consumeSuppressedClick],
  );

  // Closing from inside the drawer (Escape, backdrop) hands focus back to the
  // handle, so keyboard users are not dropped at the top of the page (B-1967).
  const closeAndRestoreFocus = useCallback(() => {
    setIsOpen(false);
    handleRef.current?.focus();
  }, []);

  useEffect(() => {
    if (isOpen) drawerRef.current?.focus();
  }, [isOpen]);

  const handleDrawerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Escape') return;
      // The drawer is the top layer; Escape must not also close what lies beneath.
      event.stopPropagation();
      closeAndRestoreFocus();
    },
    [closeAndRestoreFocus],
  );

  return (
    <>
      <QuickSettingsHandle
        buttonRef={handleRef}
        controlsId={drawerId}
        isOpen={isOpen}
        isDragging={isDragging}
        style={handleStyle}
        onClick={handleToggleFromHandle}
        onMouseDown={startDrag}
        onTouchStart={startDrag}
      />

      {/* Closed = off-screen and inert, so it leaves the Tab order and the a11y tree. */}
      <div
        ref={drawerRef}
        id={drawerId}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-hidden={isOpen ? undefined : true}
        {...(isOpen ? {} : { inert: '' })}
        tabIndex={-1}
        onKeyDown={handleDrawerKeyDown}
        data-testid="quick-settings-drawer"
        className={`fixed end-0 top-0 z-[10001] outline-none h-full w-64 transform border-s border-border bg-background shadow-xl transition-transform duration-150 ease-out ${isOpen ? 'translate-x-0' : 'ltr:translate-x-full rtl:-translate-x-full'} ${isMobile ? 'h-screen' : ''}`}
      >
        <div className="flex h-full flex-col">
          <QuickSettingsPanelHeader titleId={titleId} />
          <QuickSettingsContent
            isDarkMode={isDarkMode}
            isOpen={isOpen}
            preferences={quickSettingsPreferences}
            onPreferenceChange={handlePreferenceChange}
            sessionProvider={sessionProvider}
            enterBehavior={preferences.enterBehavior}
            onEnterBehaviorChange={handleEnterBehaviorChange}
            enterAutoSends={enterAutoSends}
          />
        </div>
      </div>

      {isOpen && (
        <div
          aria-hidden="true"
          data-quick-settings-backdrop
          className="fixed inset-0 z-[10000] bg-background/80 backdrop-blur-sm transition-opacity duration-150 ease-out"
          onClick={closeAndRestoreFocus}
        />
      )}
    </>
  );
}
