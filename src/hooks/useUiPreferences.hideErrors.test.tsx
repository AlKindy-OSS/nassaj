/**
 * "Hide errors" preference: defaults OFF and persists in the uiPreferences blob.
 *
 * RUNNER: vitest — jsdom.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

describe('useUiPreferences hideErrors', () => {
  it('defaults to false', () => {
    const { result } = renderHook(() => useUiPreferences());
    expect(result.current.preferences.hideErrors).toBe(false);
  });

  it('persists a change and restores it on reload', () => {
    const { result, unmount } = renderHook(() => useUiPreferences());
    act(() => { result.current.setPreference('hideErrors', true); });
    expect(readStored().hideErrors).toBe(true);
    unmount();
    __resetUiPreferencesStoreForTests();
    const reloaded = renderHook(() => useUiPreferences());
    expect(reloaded.result.current.preferences.hideErrors).toBe(true);
  });
});
