import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { onProviderAccountChanged, type ProviderAccountChange } from '../../provider-auth/providerAccountEvents';
import { noteAccountsChanged, noteMainAccountChanged } from '../../credential-switch/credentialTurns';

import { useSettingsController } from './useSettingsController';

let identity = new AbortController();
vi.mock('../../auth/accountIdentityBarrier', () => ({ identityRequestSignal: () => identity.signal }));
const fetchSettings = vi.hoisted(() => vi.fn());
const refreshProviderAuthStatuses = vi.hoisted(() => vi.fn());
const checkProviderAuthStatus = vi.hoisted(() => vi.fn());
vi.mock('../../../contexts/ThemeContext', () => ({ useTheme: () => ({}) }));
vi.mock('../../../stores/connectorsStore', () => ({ loadConnectors: vi.fn() }));
vi.mock('../../../utils/api', () => ({ authenticatedFetch: fetchSettings }));
vi.mock('../../provider-auth/hooks/useProviderAuthStatus', () => ({
  useProviderAuthStatus: () => ({ refreshProviderAuthStatuses, checkProviderAuthStatus }),
}));

const prefs = {
  channels: { inApp: false, webPush: true, sound: true },
  events: { actionRequired: false, stop: true, error: true },
};
const response = () => Response.json({ success: true, preferences: prefs });
const open = () => renderHook(() => useSettingsController({ isOpen: true, initialTab: 'agents' }));
const writes = () => fetchSettings.mock.calls.filter(([, options]) => options?.method === 'PUT')
  .map(([, options]) => JSON.parse(options.body));
const settle = async () => act(async () => { await vi.advanceTimersByTimeAsync(600); });

beforeEach(() => {
  identity = new AbortController();
  vi.useFakeTimers();
  localStorage.clear();
  fetchSettings.mockReset().mockImplementation(async () => response());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

it('B-2133: a finished agent sign-in tells the open chats, a failed one does not', async () => {
  const changes: ProviderAccountChange[] = [];
  const stop = onProviderAccountChanged((change) => changes.push(change));
  const { result } = open();
  await settle();
  act(() => result.current.openLoginForProvider('codex'));
  checkProviderAuthStatus.mockResolvedValue({ authenticated: false });
  await act(async () => result.current.handleLoginComplete(1));
  expect(changes).toEqual([]);
  checkProviderAuthStatus.mockResolvedValue({ authenticated: true });
  await act(async () => result.current.handleLoginComplete(0));
  stop();
  expect(changes).toEqual([{ provider: 'codex', bypassCache: true }]);
});

describe('settings persistence across immediate close', () => {
  it('retains permission and sorting changes even when closed in the same event', async () => {
    const first = open();
    await settle();
    act(() => {
      first.result.current.setClaudePermissions({ ...first.result.current.claudePermissions, disallowedTools: ['Write'] });
      first.result.current.setProjectSortOrder('date');
      first.result.current.setCodexPermissionMode('acceptEdits');
      first.unmount();
    });
    const second = open();
    await settle();
    expect(second.result.current.claudePermissions.disallowedTools).toEqual(['Write']);
    expect(second.result.current.projectSortOrder).toBe('date');
    expect(second.result.current.codexPermissionMode).toBe('acceptEdits');
    expect(writes()).toEqual([]);
  });

  it('does not save on hydration or overwrite notification settings after failed reads', async () => {
    localStorage.setItem('notificationSoundEnabled', 'false');
    fetchSettings.mockResolvedValueOnce(new Response('', { status: 503 }));
    const { result } = open();
    await settle();
    act(() => result.current.setProjectSortOrder('date'));
    await settle();
    expect(writes()).toEqual([]);
    expect(localStorage.getItem('notificationSoundEnabled')).toBe('false');
  });

  it('sends only edited fields and keeps an edit made while loading', async () => {
    let finish!: (response: Response) => void;
    fetchSettings.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fetchSettings.mockResolvedValueOnce(Response.json({
      success: true, preferences: { ...prefs, channels: { ...prefs.channels, sound: false } },
    }));
    const { result, unmount } = open();
    act(() => result.current.setNotificationPreferences({
      ...result.current.notificationPreferences,
      channels: { ...result.current.notificationPreferences.channels, sound: false },
    }));
    await act(async () => { finish(response()); });
    expect(result.current.notificationPreferences.channels).toEqual({ ...prefs.channels, sound: false });
    unmount();
    await settle();
    expect(writes()).toEqual([{ channels: { sound: false } }]);
  });

  it('restores the last confirmed toggle on failure and exposes a save error', async () => {
    const { result } = open();
    await settle();
    fetchSettings.mockResolvedValueOnce(new Response('', { status: 500 }));
    act(() => result.current.setNotificationPreferences({
      ...prefs, channels: { ...prefs.channels, sound: false },
    }));
    await settle();
    expect(result.current.saveStatus).toBe('error');
    expect(result.current.notificationPreferences.channels.sound).toBe(true);
    expect(localStorage.getItem('notificationSoundEnabled')).toBe('true');
  });

  it('does not claim an earlier rejected edit was saved by a later success', async () => {
    const { result } = open();
    await settle();
    let finish!: (r: Response) => void;
    fetchSettings.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    const events = { ...prefs.events, stop: false };
    fetchSettings.mockResolvedValueOnce(Response.json({ success: true, preferences: { ...prefs, events } }));
    act(() => result.current.setNotificationPreferences({ ...prefs, channels: { ...prefs.channels, sound: false } }));
    act(() => result.current.setNotificationPreferences({ ...result.current.notificationPreferences, events }));
    await act(async () => { finish(new Response('', { status: 500 })); });
    expect(result.current.notificationPreferences).toEqual({ ...prefs, events });
    expect(result.current.saveStatus).toBe('error');
  });

  it('preserves a denial written in another tab when changing delegation', async () => {
    const first = open();
    const second = open();
    await settle();
    act(() => first.result.current.setClaudePermissions({
      ...first.result.current.claudePermissions, disallowedTools: ['Write'],
    }));
    act(() => second.result.current.setClaudePermissions({
      ...second.result.current.claudePermissions, allowVendorDelegation: true,
    }));
    expect(JSON.parse(localStorage.getItem('claude-settings')!)).toMatchObject({
      disallowedTools: ['Write'], allowVendorDelegation: true,
    });
    expect(second.result.current.claudePermissions.disallowedTools).toEqual(['Write']);
  });

  it('offers retry to the same account for an edit rejected after close', async () => {
    const first = open();
    await settle();
    let finish!: (r: Response) => void;
    fetchSettings.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    const changed = { ...prefs, events: { ...prefs.events, stop: false } };
    act(() => {
      first.result.current.setNotificationPreferences(changed);
      first.unmount();
    });
    const second = open();
    await act(async () => { finish(new Response('', { status: 503 })); });
    await settle();
    expect(second.result.current.saveStatus).toBe('error');
    expect(second.result.current.retryNotificationSave).toBeTypeOf('function');
    fetchSettings.mockResolvedValueOnce(Response.json({ success: true, preferences: changed }));
    act(() => second.result.current.retryNotificationSave?.());
    await settle();
    expect(second.result.current.notificationPreferences.events.stop).toBe(false);
    expect(second.result.current.retryNotificationSave).toBeUndefined();
    expect(writes()).toEqual([{ events: { stop: false } }, { events: { stop: false } }]);
  });

  it('does not show retries to a new account', async () => {
    const first = open();
    await settle();
    fetchSettings.mockResolvedValueOnce(new Response('', { status: 503 }));
    act(() => first.result.current.setNotificationPreferences({ ...prefs, events: { ...prefs.events, stop: false } }));
    await settle();
    expect(first.result.current.retryNotificationSave).toBeTypeOf('function');
    first.unmount();
    identity.abort();
    identity = new AbortController();
    const second = open();
    await settle();
    expect(second.result.current.retryNotificationSave).toBeUndefined();
  });

  it('never dispatches a queued edit to a replacement account', async () => {
    const { result, unmount } = open();
    await settle();
    let finish!: (r: Response) => void;
    fetchSettings.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    act(() => result.current.setNotificationPreferences({ ...prefs, events: { ...prefs.events, stop: false } }));
    act(() => result.current.setNotificationPreferences(prefs));
    unmount();
    identity.abort();
    identity = new AbortController();
    await act(async () => { finish(response()); });
    expect(writes()).toEqual([{ events: { stop: false } }]);
  });

  it('keeps writes ordered and persists the final event when closing immediately', async () => {
    const { result, unmount } = open();
    await settle();
    let finish!: (r: Response) => void;
    fetchSettings.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    const toggle = (stop: boolean) => result.current.setNotificationPreferences({
      ...result.current.notificationPreferences, events: { ...prefs.events, stop },
    });
    act(() => toggle(false));
    await settle();
    act(() => { toggle(true); unmount(); });
    expect(writes()).toEqual([{ events: { stop: false } }]);
    await act(async () => { finish(response()); });
    expect(writes()).toEqual([{ events: { stop: false } }, { events: { stop: true } }]);
  });
});

it('a saved main key probes the accounts again, a change to the extra ones does not', async () => {
  const view = open();
  await settle();
  refreshProviderAuthStatuses.mockClear();
  noteAccountsChanged();
  expect(refreshProviderAuthStatuses).not.toHaveBeenCalled();
  noteMainAccountChanged();
  expect(refreshProviderAuthStatuses).toHaveBeenCalledOnce();
  view.unmount();
  noteMainAccountChanged();
  expect(refreshProviderAuthStatuses).toHaveBeenCalledOnce();
});
