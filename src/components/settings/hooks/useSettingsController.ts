import { useCallback, useEffect, useRef, useState } from 'react';

import { useTheme } from '../../../contexts/ThemeContext';
import { loadConnectors } from '../../../stores/connectorsStore';
import { authenticatedFetch } from '../../../utils/api';
import { isNotificationSoundEnabled, setNotificationSoundEnabled } from '../../../utils/notificationSound';
import { identityRequestSignal } from '../../auth/accountIdentityBarrier';
import { onTurnEnded } from '../../credential-switch/credentialTurns';
import { useProviderAuthStatus } from '../../provider-auth/hooks/useProviderAuthStatus';
import { announceProviderAccountChanged } from '../../provider-auth/providerAccountEvents';
import type { ActiveBodyProvider } from '../../../types/app';
import { DEFAULT_CODE_EDITOR_SETTINGS } from '../constants/constants';
import type {
  AgentProvider,
  ClaudePermissionsState,
  CodeEditorSettingsState,
  CodexPermissionMode,
  NotificationPreferencesState,
  ProjectSortOrder,
  SettingsMainTab,
} from '../types/types';

type ThemeContextValue = {
  isDarkMode: boolean;
  toggleDarkMode: () => void;
};

type UseSettingsControllerArgs = {
  isOpen: boolean;
  initialTab: string;
};

type ClaudeSettingsStorage = {
  allowedTools?: string[];
  disallowedTools?: string[];
  skipPermissions?: boolean;
  allowVendorDelegation?: boolean;
  projectSortOrder?: ProjectSortOrder;
};

type CodexSettingsStorage = {
  permissionMode?: CodexPermissionMode;
};

type NotificationPreferencesResponse = {
  success?: boolean;
  preferences?: NotificationPreferencesState;
};

type ActiveLoginProvider = AgentProvider | '';

const KNOWN_MAIN_TABS: SettingsMainTab[] = [
  'profile', 'agents', 'references', 'vendors', 'connectors', 'appearance', 'git', 'api', 'notifications',
  'users', 'sso', 'command-board', 'system', 'about',
];

const normalizeMainTab = (tab: string): SettingsMainTab => {
  // Keep backwards compatibility with older callers that still pass "tools".
  if (tab === 'tools') {
    return 'agents';
  }

  return KNOWN_MAIN_TABS.includes(tab as SettingsMainTab) ? (tab as SettingsMainTab) : 'agents';
};

const parseJson = <T>(value: string | null, fallback: T): T => {
  if (!value) {
    return fallback;
  }

  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

const toCodexPermissionMode = (value: unknown): CodexPermissionMode => {
  if (value === 'acceptEdits' || value === 'bypassPermissions') {
    return value;
  }

  return 'default';
};

const readCodeEditorSettings = (): CodeEditorSettingsState => ({
  theme: localStorage.getItem('codeEditorTheme') === 'light' ? 'light' : 'dark',
  wordWrap: localStorage.getItem('codeEditorWordWrap') === 'true',
  showMinimap: localStorage.getItem('codeEditorShowMinimap') !== 'false',
  lineNumbers: localStorage.getItem('codeEditorLineNumbers') !== 'false',
  fontSize: localStorage.getItem('codeEditorFontSize') ?? DEFAULT_CODE_EDITOR_SETTINGS.fontSize,
});

const toResponseJson = async <T>(response: Response): Promise<T> => response.json() as Promise<T>;

const createEmptyClaudePermissions = (): ClaudePermissionsState => ({
  allowedTools: [],
  disallowedTools: [],
  skipPermissions: false,
  allowVendorDelegation: false,
});

const createDefaultNotificationPreferences = (): NotificationPreferencesState => ({
  channels: {
    inApp: false,
    webPush: false,
    sound: isNotificationSoundEnabled(),
  },
  events: {
    actionRequired: true,
    stop: true,
    error: true,
  },
});

const normalizeNotificationPreferences = (
  preferences?: Partial<NotificationPreferencesState> | null,
): NotificationPreferencesState => {
  const defaults = createDefaultNotificationPreferences();

  return {
    channels: {
      inApp: preferences?.channels?.inApp ?? defaults.channels.inApp,
      webPush: preferences?.channels?.webPush ?? defaults.channels.webPush,
      sound: preferences?.channels?.sound ?? defaults.channels.sound,
    },
    events: {
      actionRequired: preferences?.events?.actionRequired ?? defaults.events.actionRequired,
      stop: preferences?.events?.stop ?? defaults.events.stop,
      error: preferences?.events?.error ?? defaults.events.error,
    },
  };
};

type NotificationPatch = {
  channels?: Partial<Pick<NotificationPreferencesState['channels'], 'inApp' | 'sound'>>;
  events?: Partial<NotificationPreferencesState['events']>;
};

const notificationEndpoint = '/api/settings/notification-preferences';

// A reopened dialog must wait for writes from the one that just closed.
let pendingWrite: Promise<void> | undefined;

// Only the identity which submitted a rejected edit can explicitly retry it.
const rejectedEdits = new WeakMap<AbortSignal, NotificationPatch>();

function recordOutcome(signal: AbortSignal, patch: NotificationPatch, failed: boolean) {
  if (signal.aborted) return;
  const rejected = rejectedEdits.get(signal) ?? {};
  for (const group of ['channels', 'events'] as const) {
    const entries: Record<string, boolean> = rejected[group] ?? {};
    for (const [key, value] of Object.entries(patch[group] ?? {})) {
      if (failed) entries[key] = value;
      else delete entries[key];
    }
    if (Object.keys(entries).length) rejected[group] = entries;
    else delete rejected[group];
  }
  if (rejected.channels || rejected.events) rejectedEdits.set(signal, rejected);
  else rejectedEdits.delete(signal);
}

function patchBetween(before: NotificationPreferencesState, after: NotificationPreferencesState): NotificationPatch {
  const patch: NotificationPatch = {};
  for (const key of ['inApp', 'sound'] as const) {
    if (after.channels[key] !== before.channels[key]) (patch.channels ??= {})[key] = after.channels[key];
  }
  for (const key of ['actionRequired', 'stop', 'error'] as const) {
    if (after.events[key] !== before.events[key]) (patch.events ??= {})[key] = after.events[key];
  }
  return patch;
}

function applyPatch(base: NotificationPreferencesState, patch: NotificationPatch): NotificationPreferencesState {
  return {
    channels: { ...base.channels, ...patch.channels },
    events: { ...base.events, ...patch.events },
  };
}

function readClaudePermissions(saved: ClaudeSettingsStorage): ClaudePermissionsState {
  return {
    allowedTools: saved.allowedTools ?? [],
    disallowedTools: saved.disallowedTools ?? [],
    skipPermissions: Boolean(saved.skipPermissions),
    allowVendorDelegation: Boolean(saved.allowVendorDelegation),
  };
}

function notificationSession() {
  return {
    confirmed: createDefaultNotificationPreferences(),
    pending: new Set<NotificationPatch>(),
    receivedWrite: false,
    identity: identityRequestSignal(),
    open: true,
  };
}

async function enqueueWrite(patch: NotificationPatch, signal: AbortSignal): Promise<NotificationPreferencesState> {
  const send = async () => {
    signal.throwIfAborted();
    const response = await authenticatedFetch(notificationEndpoint, {
      method: 'PUT', body: JSON.stringify(patch), signal,
    });
    if (!response.ok) throw new Error('Failed to save notification preferences');
    const data = await toResponseJson<NotificationPreferencesResponse>(response);
    if (!data.success || !data.preferences) throw new Error('Missing saved preferences');
    return normalizeNotificationPreferences(data.preferences);
  };
  const write = pendingWrite ? pendingWrite.then(send) : send();
  const finished = write.then(
    () => recordOutcome(signal, patch, false),
    () => recordOutcome(signal, patch, true),
  );
  pendingWrite = finished;
  void finished.then(() => { if (pendingWrite === finished) pendingWrite = undefined; });
  return write;
}

/** Persist user changes at the point of interaction, independently of dialog lifetime. */
export function useSettingsController({ isOpen, initialTab }: UseSettingsControllerArgs) {
  const { isDarkMode, toggleDarkMode } = useTheme() as ThemeContextValue;
  const session = useRef<ReturnType<typeof notificationSession> | null>(null);

  const [activeTab, setActiveTab] = useState<SettingsMainTab>(() => normalizeMainTab(initialTab));
  const [retryAvailable, setRetryAvailable] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'success' | 'error' | 'loadError' | null>(null);
  const [projectSortOrder, setProjectSortOrder] = useState<ProjectSortOrder>('name');
  const [codeEditorSettings, setCodeEditorSettings] = useState<CodeEditorSettingsState>(() => (
    readCodeEditorSettings()
  ));

  const [claudePermissions, setClaudePermissions] = useState<ClaudePermissionsState>(() => (
    createEmptyClaudePermissions()
  ));
  const [notificationPreferences, setNotificationPreferences] = useState<NotificationPreferencesState>(() => (
    createDefaultNotificationPreferences()
  ));
  const [codexPermissionMode, setCodexPermissionMode] = useState<CodexPermissionMode>('default');

  const [showLoginModal, setShowLoginModal] = useState(false);
  const [loginProvider, setLoginProvider] = useState<ActiveLoginProvider>('');
  const {
    providerAuthStatus,
    checkProviderAuthStatus,
    refreshProviderAuthStatuses,
  } = useProviderAuthStatus();

  const showNotifications = useCallback((state: ReturnType<typeof notificationSession>) => {
    if (!state.open || state.identity.aborted) return;
    const prefs = [...state.pending].reduce(applyPatch, state.confirmed);
    setNotificationPreferences(prefs);
    setNotificationSoundEnabled(prefs.channels.sound);
  }, []);

  const loadSettings = useCallback(async (state: ReturnType<typeof notificationSession>) => {
    try {
      const claude = parseJson<ClaudeSettingsStorage>(localStorage.getItem('claude-settings'), {});
      setClaudePermissions(readClaudePermissions(claude));
      setProjectSortOrder(claude.projectSortOrder === 'date' ? 'date' : 'name');
      const codex = parseJson<CodexSettingsStorage>(localStorage.getItem('codex-settings'), {});
      setCodexPermissionMode(toCodexPermissionMode(codex.permissionMode));

      if (pendingWrite) await pendingWrite;
      if (!state.open || state.receivedWrite || state.identity.aborted) return;
      if (rejectedEdits.has(state.identity)) {
        setRetryAvailable(true);
        setSaveStatus('error');
      }
      const response = await authenticatedFetch(notificationEndpoint);
      if (!response.ok) throw new Error('Failed to load preferences');
      const data = await toResponseJson<NotificationPreferencesResponse>(response);
      if (!data.success || !data.preferences) throw new Error('Missing preferences');
      if (!state.open || state.receivedWrite) return;
      state.confirmed = normalizeNotificationPreferences(data.preferences);
      showNotifications(state);
    } catch {
      if (state.open && !state.receivedWrite) setSaveStatus('loadError');
    }
  }, [showNotifications]);

  const openLoginForProvider = useCallback((provider: AgentProvider) => {
    setLoginProvider(provider);
    setShowLoginModal(true);
  }, []);

  const handleLoginComplete = useCallback((exitCode: number) => {
    if (!loginProvider) {
      return;
    }

    void (async () => {
      // T-1953: the login modal only ever opens for an active body — a
      // retired id (cursor/hermes/qwen/kimi) has no login command and never
      // reaches here — so this narrowing is safe, not a fail-open cast.
      const authStatus = await checkProviderAuthStatus(loginProvider as ActiveBodyProvider);

      if (exitCode !== 0) {
        console.warn(`Login process exited with code ${exitCode}; refreshing auth status before setting save status.`);
      }

      if (authStatus.authenticated) announceProviderAccountChanged(loginProvider, { bypassCache: true });
      setSaveStatus(authStatus.authenticated ? 'success' : 'error');
    })();
  }, [checkProviderAuthStatus, loginProvider]);

  const saveLocal = (key: string, patch: ClaudeSettingsStorage | CodexSettingsStorage) => {
    try {
      const saved = parseJson(localStorage.getItem(key), {});
      const next = { ...saved, ...patch, lastUpdated: new Date().toISOString() };
      localStorage.setItem(key, JSON.stringify(next));
      setSaveStatus('success');
      return next;
    } catch {
      setSaveStatus('error');
      return null;
    }
  };

  const saveNotifications = async (patch: NotificationPatch) => {
    // The notification endpoint merges changed fields. The subscription API owns webPush.
    const state = session.current;
    if (!state?.open || state.identity.aborted || (!patch.channels && !patch.events)) return;
    setRetryAvailable(false);
    state.pending.add(patch);
    showNotifications(state);
    setSaveStatus(null);
    try {
      state.confirmed = await enqueueWrite(patch, state.identity);
      state.receivedWrite = true;
    } catch {
      // The queue retains failed fields for an explicit retry, even after close.
    }
    state.pending.delete(patch);
    showNotifications(state);
    if (state.open && !state.pending.size && !state.identity.aborted) {
      const failed = rejectedEdits.has(state.identity);
      setRetryAvailable(failed);
      setSaveStatus(failed ? 'error' : 'success');
    }
  };

  const updateCodeEditorSetting = useCallback(
    <K extends keyof CodeEditorSettingsState>(key: K, value: CodeEditorSettingsState[K]) => {
      setCodeEditorSettings((prev) => ({ ...prev, [key]: value }));
    },
    [],
  );

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    setActiveTab(normalizeMainTab(initialTab));
    let state: ReturnType<typeof notificationSession>;
    try {
      state = notificationSession();
    } catch {
      setSaveStatus('loadError');
      return;
    }
    setRetryAvailable(false);
    session.current = state;
    void loadSettings(state);
    void refreshProviderAuthStatuses();
    // Connectors joins the open-burst instead of fetching when its own tab is
    // clicked. Measured: everything else landed at 2887ms and Connectors started
    // at 3635ms, which is the whole reason that one tab showed a spinner.
    // Cheap to call unconditionally — the store returns early once loaded.
    void loadConnectors();
    return () => { state.open = false; };
  }, [initialTab, isOpen, loadSettings, refreshProviderAuthStatuses]);

  // A main key is saved on the Vendors page; the account it links is shown on the Agents one.
  useEffect(() => (isOpen
    ? onTurnEnded((end) => { if (end.mainAccount) void refreshProviderAuthStatuses(); })
    : undefined), [isOpen, refreshProviderAuthStatuses]);

  useEffect(() => {
    localStorage.setItem('codeEditorTheme', codeEditorSettings.theme);
    localStorage.setItem('codeEditorWordWrap', String(codeEditorSettings.wordWrap));
    localStorage.setItem('codeEditorShowMinimap', String(codeEditorSettings.showMinimap));
    localStorage.setItem('codeEditorLineNumbers', String(codeEditorSettings.lineNumbers));
    localStorage.setItem('codeEditorFontSize', codeEditorSettings.fontSize);
    window.dispatchEvent(new Event('codeEditorSettingsChanged'));
  }, [codeEditorSettings]);

  // Clear save status after 2 seconds
  useEffect(() => {
    if (saveStatus === null || retryAvailable) {
      return;
    }

    const timer = window.setTimeout(() => setSaveStatus(null), 2000);
    return () => window.clearTimeout(timer);
  }, [saveStatus, retryAvailable]);

  return {
    activeTab,
    setActiveTab,
    isDarkMode,
    toggleDarkMode,
    saveStatus: retryAvailable ? 'error' as const : saveStatus,
    retryNotificationSave: retryAvailable ? () => {
      const current = session.current;
      const patch = current && rejectedEdits.get(current.identity);
      if (patch) void saveNotifications(patch);
    } : undefined,
    projectSortOrder,
    setProjectSortOrder: (value: ProjectSortOrder) => {
      if (saveLocal('claude-settings', { projectSortOrder: value })) setProjectSortOrder(value);
    },
    codeEditorSettings,
    updateCodeEditorSetting,
    claudePermissions,
    setClaudePermissions: (value: ClaudePermissionsState) => {
      const patch = Object.fromEntries(Object.entries(value).filter(([key, next]) =>
        JSON.stringify(claudePermissions[key as keyof ClaudePermissionsState]) !== JSON.stringify(next)));
      const saved = saveLocal('claude-settings', patch) as ClaudeSettingsStorage | null;
      if (saved) setClaudePermissions(readClaudePermissions(saved));
    },
    notificationPreferences,
    setNotificationPreferences: (value: NotificationPreferencesState) => { void saveNotifications(patchBetween(notificationPreferences, value)); },
    codexPermissionMode,
    setCodexPermissionMode: (value: CodexPermissionMode) => {
      if (saveLocal('codex-settings', { permissionMode: value })) setCodexPermissionMode(value);
    },
    providerAuthStatus,
    checkProviderAuthStatus,
    openLoginForProvider,
    showLoginModal,
    setShowLoginModal,
    loginProvider,
    handleLoginComplete,
  };
}
