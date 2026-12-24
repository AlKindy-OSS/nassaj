// ADR-281 §9: the time zone is written once, only after hydration settled, only when it differs.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../utils/api', () => ({ authenticatedFetch }));
const prefs = vi.hoisted(() => ({ hydrated: false, server: null as Record<string, unknown> | null, notify: () => {} }));
vi.mock('../../preferences/preferencesSync', () => ({
  getPreferencesHydratedSnapshot: () => prefs.hydrated,
  getServerPreferencesSnapshot: () => prefs.server,
  subscribePreferencesHydrated: (listener: () => void) => { prefs.notify = listener; return () => {}; },
}));

import { useTimeZonePreference } from './useTimeZonePreference';

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const hydrate = (server: Record<string, unknown> | null) => act(async () => { prefs.hydrated = true; prefs.server = server; prefs.notify(); });

beforeEach(() => { prefs.hydrated = false; prefs.server = null; authenticatedFetch.mockClear(); });
afterEach(() => vi.restoreAllMocks());

it('writes after hydration when the account holds another zone or none', async () => {
  const view = renderHook(() => useTimeZonePreference());
  expect(authenticatedFetch).not.toHaveBeenCalled();
  await hydrate({ theme: 'dark', timeZone: 'Mars/Base' });
  view.rerender();
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  expect(authenticatedFetch).toHaveBeenCalledWith('/api/settings/ui-preferences', { method: 'PUT', body: JSON.stringify({ timeZone: zone }) });
});

it.each([['the same zone', { timeZone: zone }], ['a failed hydration', null]])('writes nothing with %s', async (_name, server) => {
  renderHook(() => useTimeZonePreference());
  await hydrate(server);
  expect(authenticatedFetch).not.toHaveBeenCalled();
});
