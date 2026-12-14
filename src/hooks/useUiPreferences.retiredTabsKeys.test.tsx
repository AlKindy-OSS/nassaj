/**
 * T-2207: the tabs display toggle is gone, but accounts and browsers still hold
 * `tabsDisplayMode` / `tabsIconOnly` in the uiPreferences blob. They must be read
 * harmlessly: no crash, not exposed, and dropped (not re-written) on the next write.
 *
 * RUNNER: vitest — jsdom.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PREFERENCE_APPLY_EVENT } from '../preferences/preferencesSync';

import {
  UI_PREFERENCES_STORAGE_KEY,
  __resetUiPreferencesStoreForTests,
  useUiPreferences,
} from './useUiPreferences';

const readStored = (): Record<string, unknown> =>
  JSON.parse(window.localStorage.getItem(UI_PREFERENCES_STORAGE_KEY) ?? '{}');

beforeEach(() => {
  window.localStorage.clear();
  __resetUiPreferencesStoreForTests();
});
afterEach(() => __resetUiPreferencesStoreForTests());

describe('useUiPreferences — retired tabs display keys', () => {
  it('ignores stored values and drops them on the next write', () => {
    window.localStorage.setItem(UI_PREFERENCES_STORAGE_KEY, JSON.stringify({
      tabsDisplayMode: 'hidden', tabsIconOnly: true, showThinking: false, __v: 3,
    }));
    const { result } = renderHook(() => useUiPreferences());

    expect(result.current.preferences).not.toHaveProperty('tabsDisplayMode');
    expect(result.current.preferences).not.toHaveProperty('tabsIconOnly');
    expect(result.current.preferences.showThinking).toBe(false);

    act(() => { result.current.setPreference('hideErrors', true); });
    const stored = readStored();
    expect(stored).not.toHaveProperty('tabsDisplayMode');
    expect(stored).not.toHaveProperty('tabsIconOnly');
    expect(stored.showThinking).toBe(false);
  });

  it('ignores the keys when they arrive from the account', () => {
    const { result } = renderHook(() => useUiPreferences());
    const accountValue = JSON.stringify({ tabsDisplayMode: 'minimal', tabsIconOnly: true, showThinking: false });
    act(() => {
      window.localStorage.setItem(UI_PREFERENCES_STORAGE_KEY, accountValue);
      window.dispatchEvent(new CustomEvent(PREFERENCE_APPLY_EVENT, {
        detail: { storageKey: UI_PREFERENCES_STORAGE_KEY, rawValue: accountValue },
      }));
    });

    expect(result.current.preferences.showThinking).toBe(false);
    expect(result.current.preferences).not.toHaveProperty('tabsDisplayMode');
    expect(readStored()).not.toHaveProperty('tabsIconOnly');
  });
});
