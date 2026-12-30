/**
 * harnessAvailabilityStore.test.ts — ADR-258 K1 (T-2231).
 *
 * The one client store for the owner's harness switch:
 *  - fed by GET /api/harness-availability, the last good answer cached;
 *  - refetched on the `{ kind, revision }` broadcast and on demand (reconnect);
 *  - `resolveHarness()` is the one client resolver (D7): the session's own
 *    provider, else the server default if enabled, else the first enabled
 *    harness in body-axis order (claude first). The member's last-used agent plays
 *    no part (owner 2026-12-19, T-2236).
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner src/stores/harnessAvailabilityStore.test.ts
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HARNESS_AVAILABILITY_CHANGED_KIND,
  OWNER_TOGGLEABLE_HARNESS_IDS,
} from '../../shared/harness-availability.contract';
import { useHarnessAvailability } from '../components/settings/hooks/useHarnessAvailability';

const fetchMock = vi.fn();
vi.mock('../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

import {
  LEGACY_SESSION_PROVIDER,
  __resetHarnessAvailabilityStore,
  applyHarnessAvailabilityResponse,
  getHarnessAvailabilitySnapshot,
  ingestHarnessAvailabilityFrame,
  isHarnessOffered,
  isHarnessSwitchedOff,
  refreshHarnessAvailability,
  resolveHarness,
  resolveNewWorkHarness,
  useHarnessAvailabilitySnapshot,
  useResolvedNewWorkHarness,
} from './harnessAvailabilityStore';

const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

beforeEach(() => {
  window.localStorage.clear();
  fetchMock.mockReset();
  __resetHarnessAvailabilityStore();
});

afterEach(() => {
  window.localStorage.clear();
});

describe('initial state (no answer yet) = every harness enabled, like an absent row', () => {
  it('offers the whole closed list and resolves claude, the first in body-axis order', () => {
    const snapshot = getHarnessAvailabilitySnapshot();
    expect(snapshot.enabled).toEqual([...OWNER_TOGGLEABLE_HARNESS_IDS]);
    expect(snapshot.source).toBe('initial');
    expect(resolveNewWorkHarness(null)).toBe('claude');
    expect(resolveNewWorkHarness(null)).toBe(OWNER_TOGGLEABLE_HARNESS_IDS[0]);
  });
});

describe('GET feeds the store and the last good answer is cached (D8)', () => {
  it('applies a valid answer', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { enabled: ['opencode', 'codex'], default: 'codex', revision: 3 }));
    await refreshHarnessAvailability();
    const snapshot = getHarnessAvailabilitySnapshot();
    expect(snapshot).toMatchObject({ enabled: ['opencode', 'codex'], default: 'codex', revision: 3, source: 'live', error: null });
    expect(fetchMock).toHaveBeenCalledWith('/api/harness-availability');
  });

  it('keeps the cached answer on a 503 and records the code', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { enabled: ['codex'], default: 'codex', revision: 4 }));
    await refreshHarnessAvailability();
    fetchMock.mockResolvedValueOnce(json(503, { error: { code: 'harness_availability_unavailable' } }));
    await refreshHarnessAvailability();
    expect(getHarnessAvailabilitySnapshot()).toMatchObject({
      enabled: ['codex'], revision: 4, error: 'harness_availability_unavailable',
    });
  });

  it('survives a reload from the persisted last answer', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { enabled: ['dsh', 'codex'], default: 'dsh', revision: 9 }));
    await refreshHarnessAvailability();
    __resetHarnessAvailabilityStore({ keepCache: true });
    expect(getHarnessAvailabilitySnapshot()).toMatchObject({ enabled: ['codex', 'dsh'], default: 'dsh', source: 'cached' });
  });

  it('rejects an answer outside the closed shape instead of trusting it', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { enabled: [], default: null, revision: 1 }));
    await refreshHarnessAvailability();
    expect(getHarnessAvailabilitySnapshot().source).toBe('initial');
    fetchMock.mockResolvedValueOnce(json(200, { enabled: ['claude'], default: 'codex', revision: 1 }));
    await refreshHarnessAvailability();
    expect(getHarnessAvailabilitySnapshot().source).toBe('initial');
    fetchMock.mockResolvedValueOnce(json(200, { enabled: ['hermes'], default: 'hermes', revision: 1 }));
    await refreshHarnessAvailability();
    expect(getHarnessAvailabilitySnapshot().source).toBe('initial');
  });

  it('a 409 body (the current state) can be applied directly', () => {
    applyHarnessAvailabilityResponse({ enabled: ['opencode'], default: 'opencode', revision: 7 });
    expect(getHarnessAvailabilitySnapshot()).toMatchObject({ enabled: ['opencode'], revision: 7, source: 'live' });
  });
});

describe('broadcast frame refetches (D9)', () => {
  it('refetches on a newer revision, string or object frame', async () => {
    fetchMock.mockResolvedValue(json(200, { enabled: ['codex'], default: 'codex', revision: 2 }));
    expect(ingestHarnessAvailabilityFrame(JSON.stringify({ kind: HARNESS_AVAILABILITY_CHANGED_KIND, revision: 2 }))).toBe(true);
    await vi.waitFor(() => expect(getHarnessAvailabilitySnapshot().revision).toBe(2));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Same revision again: nothing to fetch.
    expect(ingestHarnessAvailabilityFrame({ kind: HARNESS_AVAILABILITY_CHANGED_KIND, revision: 2 })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ignores every other frame without parsing work', () => {
    expect(ingestHarnessAvailabilityFrame('{"kind":"stream_delta","text":"hi"}')).toBe(false);
    expect(ingestHarnessAvailabilityFrame({ kind: 'complete' })).toBe(false);
    expect(ingestHarnessAvailabilityFrame('not json harness_availability_changed')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('resolveHarness — the one client resolver (D7, M2)', () => {
  beforeEach(() => {
    applyHarnessAvailabilityResponse({ enabled: ['opencode', 'codex', 'dsh'], default: 'codex', revision: 1 });
  });

  it("the session's own provider wins, enabled or not", () => {
    expect(resolveHarness('claude')).toBe('claude');
    expect(resolveHarness('kimi')).toBe('kimi');
  });

  it("owner 2026-12-19: the server default wins over the member's last-used agent", () => {
    window.localStorage.setItem('selected-provider', 'dsh');
    expect(resolveHarness(null)).toBe('codex');
    expect(resolveNewWorkHarness()).toBe('codex');
  });

  it('a chat-local pick resolves while it is enabled, else the server default', () => {
    expect(resolveNewWorkHarness('opencode')).toBe('opencode');
    expect(resolveNewWorkHarness('claude')).toBe('codex');
    expect(resolveNewWorkHarness(null)).toBe('codex');
  });

  it('no usable server default: the first enabled harness in body-axis order (claude first)', () => {
    applyHarnessAvailabilityResponse({ enabled: ['claude', 'codex'], default: null, revision: 3 });
    expect(resolveNewWorkHarness()).toBe('claude');
    applyHarnessAvailabilityResponse({ enabled: ['antigravity', 'codex'], default: null, revision: 4 });
    expect(resolveNewWorkHarness()).toBe('codex');
  });

  it('runs once per harness: whichever harness is off is never resolved for new work', () => {
    for (const off of OWNER_TOGGLEABLE_HARNESS_IDS) {
      const enabled = OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => id !== off);
      applyHarnessAvailabilityResponse({ enabled, default: enabled[0], revision: 10 });
      window.localStorage.setItem('selected-provider', off);
      expect(resolveNewWorkHarness(), `off=${off}`).not.toBe(off);
      expect(isHarnessOffered(off)).toBe(false);
      expect(isHarnessSwitchedOff(off)).toBe(true);
    }
  });

  it('ids outside the owner axis are not the switch\'s business', () => {
    expect(isHarnessOffered('glm')).toBe(true);
    expect(isHarnessSwitchedOff('glm')).toBe(false);
    expect(isHarnessSwitchedOff(undefined)).toBe(false);
  });

  it('names the legacy-row label once, as a fact about old data', () => {
    expect(LEGACY_SESSION_PROVIDER).toBe('claude');
  });
});

describe('React subscription', () => {
  it('re-renders when the answer changes', () => {
    const { result } = renderHook(() => useHarnessAvailabilitySnapshot());
    expect(result.current.source).toBe('initial');
    act(() => applyHarnessAvailabilityResponse({ enabled: ['codex'], default: 'codex', revision: 5 }));
    expect(result.current.enabled).toEqual(['codex']);
  });
});

describe('useResolvedNewWorkHarness', () => {
  it('follows the server default; another tab writing the old member key changes nothing', () => {
    applyHarnessAvailabilityResponse({ enabled: ['opencode', 'codex'], default: 'codex', revision: 1 });
    const { result } = renderHook(() => useResolvedNewWorkHarness());
    expect(result.current).toBe('codex');
    act(() => {
      window.localStorage.setItem('selected-provider', 'opencode');
      window.dispatchEvent(new StorageEvent('storage', { key: 'selected-provider', newValue: 'opencode' }));
    });
    expect(result.current).toBe('codex');
    act(() => applyHarnessAvailabilityResponse({ enabled: ['opencode', 'codex'], default: 'opencode', revision: 2 }));
    expect(result.current).toBe('opencode');
  });
});

describe('overlapping reads and saves', () => {
  it.each([503, 0])('ignores a late failure (%i) after a successful save', async (status) => {
    if (status) fetchMock.mockResolvedValueOnce(json(status, { code: 'harness_availability_unavailable' }));
    else fetchMock.mockRejectedValueOnce(new Error('offline'));
    const pending = refreshHarnessAvailability();
    applyHarnessAvailabilityResponse({ enabled: ['codex'], default: 'codex', revision: 4 });
    expect(await pending).toMatchObject({ revision: 4, error: null });
  });

  it('refetches after a broadcast during a pending read', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { enabled: ['codex'], default: 'codex', revision: 3 }))
      .mockResolvedValueOnce(json(200, { enabled: ['claude'], default: 'claude', revision: 5 }));
    const pending = refreshHarnessAvailability();
    ingestHarnessAvailabilityFrame({ kind: HARNESS_AVAILABILITY_CHANGED_KIND, revision: 5 });
    await pending;
    await vi.waitFor(() => expect(getHarnessAvailabilitySnapshot().revision).toBe(5), { timeout: 250 });
  });

  it('a fresh read can still replace a higher cached revision after a server reset', async () => {
    applyHarnessAvailabilityResponse({ enabled: ['codex'], default: 'codex', revision: 9 });
    __resetHarnessAvailabilityStore({ keepCache: true });
    fetchMock.mockResolvedValueOnce(json(200, { enabled: ['claude'], default: 'claude', revision: 0 }));
    expect(await refreshHarnessAvailability()).toMatchObject({ default: 'claude', revision: 0, source: 'live' });
  });
});

describe('T-1006 — live Antigravity modes', () => {
  const response = { enabled: ['antigravity'], default: 'antigravity', revision: 1 };
  it('updates on GET, successful PUT and 409 even with an unchanged revision', async () => {
    const acp = ['default', 'acceptEdits', 'bypassPermissions', 'plan'];
    fetchMock.mockResolvedValueOnce(json(200, { ...response, antigravityPermissionModes: acp }));
    await refreshHarnessAvailability();
    const { result } = renderHook(() => useHarnessAvailability(false));
    expect(result.current.snapshot.antigravityPermissionModes).toEqual(acp);
    const update = { disabled: [], defaultHarness: null };
    fetchMock.mockResolvedValueOnce(json(200, { ...response, antigravityPermissionModes: ['bypassPermissions'] }));
    await act(async () => { expect(await result.current.save(update)).toBeNull(); });
    expect(result.current.snapshot.antigravityPermissionModes).toEqual(['bypassPermissions']);
    fetchMock.mockResolvedValueOnce(json(409, { current: { ...response, antigravityPermissionModes: acp } }));
    await act(async () => { expect(await result.current.save(update)).toBe('conflict'); });
    expect(result.current.snapshot.antigravityPermissionModes).toEqual(acp);
  });

  it('does not infer bypass from cached, missing or malformed modes', () => {
    const print = { ...response, antigravityPermissionModes: ['bypassPermissions'] };
    applyHarnessAvailabilityResponse(print);
    __resetHarnessAvailabilityStore({ keepCache: true });
    expect(getHarnessAvailabilitySnapshot().antigravityPermissionModes).toBeUndefined();
    for (const modes of [undefined, [], null, 'bypassPermissions', ['bypassPermissions', 'auto'], ['bypassPermissions', 'bypassPermissions']]) {
      applyHarnessAvailabilityResponse(print);
      expect(applyHarnessAvailabilityResponse({ ...response, antigravityPermissionModes: modes })).toBe(true);
      expect(getHarnessAvailabilitySnapshot().antigravityPermissionModes).toBeUndefined();
    }
  });
});
