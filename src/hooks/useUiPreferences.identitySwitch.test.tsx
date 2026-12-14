/**
 * B-1968 (I-4): UI preferences must not leak from one account to the next when
 * the identity changes inside the same tab (logout then login, no reload).
 *
 * `setPreferenceIdentityAuthenticated(false)` clears the synced storage keys and
 * announces `rawValue: null` = "use defaults". The shared store must reset to
 * defaults on that signal; otherwise user B sees user A's in-memory values and
 * the next write publishes them to B's account.
 *
 * RUNNER: vitest — jsdom.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
}));

vi.mock('../utils/api', () => ({ api: apiMock }));

import {
  __resetPreferenceSyncForTests,
  hydratePreferencesFromServer,
  setPreferenceIdentityAuthenticated,
} from '../preferences/preferencesSync';

import {
  UI_PREFERENCES_STORAGE_KEY,
  __resetUiPreferencesStoreForTests,
  useUiPreferences,
} from './useUiPreferences';

const jsonResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

beforeEach(() => {
  window.localStorage.clear();
  __resetPreferenceSyncForTests();
  __resetUiPreferencesStoreForTests();
  apiMock.get.mockReset();
  apiMock.put.mockReset();
  apiMock.put.mockResolvedValue(jsonResponse({}));
});

afterEach(() => {
  __resetUiPreferencesStoreForTests();
  __resetPreferenceSyncForTests();
});

describe('useUiPreferences — identity switch in the same tab', () => {
  it('resets to defaults on logout so the next user does not inherit them', async () => {
    setPreferenceIdentityAuthenticated(true);
    const { result } = renderHook(() => useUiPreferences());
    act(() => { result.current.setPreference('hideErrors', true); });
    expect(result.current.preferences.hideErrors).toBe(true);

    act(() => { setPreferenceIdentityAuthenticated(false); });
    expect(result.current.preferences.hideErrors).toBe(false);

    // User B signs in with an empty account record.
    apiMock.get.mockResolvedValue(jsonResponse({ preferences: {} }));
    setPreferenceIdentityAuthenticated(true);
    await act(async () => { await hydratePreferencesFromServer(); });

    expect(result.current.preferences.hideErrors).toBe(false);
    const seeded = apiMock.put.mock.calls.map(([, body]) => body as Record<string, unknown>);
    for (const body of seeded) {
      expect(JSON.stringify(body)).not.toContain('"hideErrors":true');
    }
  });

  it('writes defaults, not the previous user values, on the next change', () => {
    setPreferenceIdentityAuthenticated(true);
    const { result } = renderHook(() => useUiPreferences());
    act(() => { result.current.setPreference('hideErrors', true); });

    act(() => { setPreferenceIdentityAuthenticated(false); });
    act(() => { result.current.setPreference('showThinking', false); });

    const stored = JSON.parse(window.localStorage.getItem(UI_PREFERENCES_STORAGE_KEY) ?? '{}');
    expect(stored.showThinking).toBe(false);
    expect(stored.hideErrors).toBe(false);
  });
});
