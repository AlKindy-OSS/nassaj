/**
 * T-2125: the steering settings API never collapses a failure into `null`; the
 * caller gets the HTTP status and the server's error code to show the member.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../utils/api', () => ({ authenticatedFetch }));

import { getSteerConsent, putSteerConsent } from './sessionSteerApi';

const respond = (status: number, body: unknown) => new Response(
  typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } },
);

afterEach(() => authenticatedFetch.mockReset());

describe('sessionSteerApi', () => {
  it('returns ok, status and data on success', async () => {
    authenticatedFetch.mockResolvedValue(respond(200, { allowSteerOnMyRuns: true, source: 'default' }));
    await expect(getSteerConsent()).resolves.toEqual({
      ok: true, status: 200, data: { allowSteerOnMyRuns: true, source: 'default' }, code: null,
    });
  });

  it('returns the status and server error code on failure', async () => {
    authenticatedFetch.mockResolvedValue(respond(429, { error: { code: 'SESSION_STEER_SETTINGS_RATE_LIMITED' } }));
    await expect(putSteerConsent({ allowSteerOnMyRuns: false })).resolves.toEqual({
      ok: false, status: 429, data: null, code: 'SESSION_STEER_SETTINGS_RATE_LIMITED',
    });
  });

  it('a network failure is a result with status 0, not a throw', async () => {
    authenticatedFetch.mockRejectedValue(new Error('offline'));
    await expect(getSteerConsent()).resolves.toEqual({ ok: false, status: 0, data: null, code: 'network_error' });
  });
});
