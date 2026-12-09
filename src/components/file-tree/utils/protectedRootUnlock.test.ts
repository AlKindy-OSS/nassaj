/**
 * ADR-244 (T-2162): transport and SSO round trip for the read-only unlock of
 * a protected project root.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../../utils/api', () => ({ api: {}, authenticatedFetch: mocks.authenticatedFetch }));

import {
  PROTECTED_ROOT_STEP_UP_PENDING_KEY,
  consumeProtectedRootStepUpReturn,
  handOffProtectedRootStepUpReturn,
  lockProtectedRoot,
  protectedRootStepUpIsNewest,
  requestProtectedRootUnlock,
  takePendingProtectedRootUnlock,
} from './protectedRootUnlock';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  json: async () => body,
});

beforeEach(() => { mocks.authenticatedFetch.mockReset(); window.sessionStorage.clear(); });
afterEach(() => { window.sessionStorage.clear(); consumeProtectedRootStepUpReturn('p1'); });

describe('requestProtectedRootUnlock', () => {
  it('posts the evidence only in the body and returns the expiry as epoch ms', async () => {
    mocks.authenticatedFetch.mockResolvedValue(json(200, { expiresAt: '2026-12-09T10:10:00.000Z' }));

    const result = await requestProtectedRootUnlock('p 1', { method: 'password', password: 'pw' });

    expect(result).toEqual({ ok: true, expiresAt: Date.parse('2026-12-09T10:10:00.000Z') });
    const [url, init] = mocks.authenticatedFetch.mock.calls[0];
    expect(url).toBe('/api/projects/p%201/protected-root/unlock');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ stepUp: { method: 'password', password: 'pw' } });
  });

  it('returns the refusal code, methods and Retry-After', async () => {
    mocks.authenticatedFetch.mockResolvedValue(json(429, {
      code: 'step_up_rate_limited', methods: ['password', 'bogus', 'passkey'],
    }, { 'Retry-After': '30' }));

    expect(await requestProtectedRootUnlock('p1')).toEqual({
      ok: false, code: 'step_up_rate_limited', retryAfterSeconds: 30, methods: ['password', 'passkey'],
    });
    expect(JSON.parse(mocks.authenticatedFetch.mock.calls[0][1].body)).toEqual({});
  });

  it('treats a success without a usable expiry as a failure', async () => {
    mocks.authenticatedFetch.mockResolvedValue(json(200, { expiresAt: 'soon' }));
    expect(await requestProtectedRootUnlock('p1')).toEqual({ ok: false, code: 'protected_root_unlock_failed' });
  });

  it('maps a thrown fetch to "network"', async () => {
    mocks.authenticatedFetch.mockRejectedValue(new Error('offline'));
    expect(await requestProtectedRootUnlock('p1')).toEqual({ ok: false, code: 'network' });
  });
});

describe('lockProtectedRoot', () => {
  it('sends DELETE and reports a 204 as locked', async () => {
    mocks.authenticatedFetch.mockResolvedValue({ ok: true, status: 204 });
    expect(await lockProtectedRoot('p1')).toBe(true);
    expect(mocks.authenticatedFetch).toHaveBeenCalledWith('/api/projects/p1/protected-root/unlock', { method: 'DELETE' });
  });

  it('reports a failed lock', async () => {
    mocks.authenticatedFetch.mockRejectedValue(new Error('offline'));
    expect(await lockProtectedRoot('p1')).toBe(false);
  });
});

describe('SSO round trip', () => {
  it('takes a fresh pending unlock once, with a same-origin return path only', () => {
    const now = Date.now();
    const write = (returnPath: string) => window.sessionStorage.setItem(
      PROTECTED_ROOT_STEP_UP_PENDING_KEY, JSON.stringify({ projectId: 'p1', returnPath, at: now }),
    );
    write('/session/abc?tab=files');
    expect(protectedRootStepUpIsNewest(undefined, now)).toBe(true);
    expect(takePendingProtectedRootUnlock(undefined, now)).toEqual({ projectId: 'p1', returnPath: '/session/abc?tab=files' });
    expect(takePendingProtectedRootUnlock(undefined, now)).toBeNull();

    write('//evil.example/x');
    expect(takePendingProtectedRootUnlock(undefined, now)).toEqual({ projectId: 'p1', returnPath: '/' });
  });

  it('is not newest when a later connector or API-key step-up was started', () => {
    const now = Date.now();
    window.sessionStorage.setItem(PROTECTED_ROOT_STEP_UP_PENDING_KEY, JSON.stringify({ projectId: 'p1', returnPath: '/', at: now - 10 }));
    window.sessionStorage.setItem('nassaj:api-key-step-up-pending', JSON.stringify({ action: {}, at: now }));
    expect(protectedRootStepUpIsNewest(undefined, now)).toBe(false);
  });

  it('hands the grant over in memory to the matching project only, once', () => {
    handOffProtectedRootStepUpReturn({ projectId: 'p1', grant: 'g' });
    expect(consumeProtectedRootStepUpReturn('other')).toBeNull();
    expect(consumeProtectedRootStepUpReturn('p1')).toEqual({ projectId: 'p1', grant: 'g' });
    expect(consumeProtectedRootStepUpReturn('p1')).toBeNull();
    expect(JSON.stringify(window.sessionStorage)).not.toContain('"g"');
  });
});
