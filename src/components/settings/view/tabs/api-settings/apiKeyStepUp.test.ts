/**
 * ADR-240 D6 (T-2144): API-key step-up transport. Runs through the real
 * authenticatedFetch so a coded 401 is proven not to sign the member out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearConnectorStepUpState, clearPendingConnectorStepUp } from '../../../../auth/connectorStepUpMarker';
import { resetConnectorStepUpRedirect } from '../connectorStepUpClient';

import {
  apiKeyStepUpIsNewest,
  consumeApiKeyStepUpReturn,
  handOffApiKeyStepUpReturn,
  runApiKeyAction,
  startApiKeyOidcStepUp,
  takePendingApiKeyAction,
} from './apiKeyStepUp';

const PENDING = 'nassaj:api-key-step-up-pending';
const CONNECTOR_PENDING = 'nassaj:connector-step-up-pending';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

let fetchMock: ReturnType<typeof vi.fn>;
const sent = (index = 0) => {
  const [url, init] = fetchMock.mock.calls[index] as [string, RequestInit];
  return { url, method: init.method, body: JSON.parse(String(init.body)) as Record<string, unknown> };
};

beforeEach(() => {
  localStorage.setItem('auth-token', 'token-synthetic');
  fetchMock = vi.fn();
  vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock as unknown as typeof fetch);
  resetConnectorStepUpRedirect();
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  consumeApiKeyStepUpReturn();
});

describe('runApiKeyAction', () => {
  it('creates with password evidence in the request body only', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { success: true, apiKey: { id: '7', keyName: 'CI', apiKey: 'ck_secret' } }));
    const result = await runApiKeyAction({ kind: 'create', keyName: 'CI' }, { method: 'password', password: 'pw-1' });
    expect(result).toEqual({ ok: true, apiKey: { id: '7', keyName: 'CI', apiKey: 'ck_secret' } });
    expect(sent()).toEqual({
      url: '/api/settings/api-keys', method: 'POST',
      body: { keyName: 'CI', stepUp: { method: 'password', password: 'pw-1' } },
    });
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('pw-1');
    expect(JSON.stringify({ ...localStorage })).not.toContain('pw-1');
  });

  it('re-enables through the toggle route with isActive true', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { success: true }));
    await runApiKeyAction({ kind: 'reEnable', keyId: '12' }, { method: 'oidc_grant', grant: 'g' });
    expect(sent()).toEqual({
      url: '/api/settings/api-keys/12/toggle', method: 'PATCH',
      body: { isActive: true, stepUp: { method: 'oidc_grant', grant: 'g' } },
    });
  });

  it('reads the refusal code, the offered methods (known ones only) and Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(json(403, { error: 'x', code: 'step_up_required', methods: ['password', 'passkey', 'magic'] }));
    expect(await runApiKeyAction({ kind: 'create', keyName: 'CI' }))
      .toEqual({ ok: false, code: 'step_up_required', methods: ['password', 'passkey'] });
    fetchMock.mockResolvedValueOnce(json(429, { error: 'x', code: 'api_key_rate_limited' }, { 'Retry-After': '90' }));
    expect(await runApiKeyAction({ kind: 'create', keyName: 'CI' }))
      .toEqual({ ok: false, code: 'api_key_rate_limited', retryAfterSeconds: 90 });
  });

  it('names a refusal without a code by status, and a thrown fetch as network', async () => {
    fetchMock.mockResolvedValueOnce(json(403, { error: 'Insufficient permissions' }));
    expect(await runApiKeyAction({ kind: 'create', keyName: 'CI' })).toEqual({ ok: false, code: 'api_key_failed' });
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 502 }));
    expect(await runApiKeyAction({ kind: 'create', keyName: 'CI' })).toEqual({ ok: false, code: 'step_up_unavailable' });
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(await runApiKeyAction({ kind: 'create', keyName: 'CI' })).toEqual({ ok: false, code: 'network' });
  });

  it('never signs the member out on 401 step_up_failed', async () => {
    const onUnauthorized = vi.fn();
    window.addEventListener('auth:unauthorized', onUnauthorized);
    try {
      fetchMock.mockResolvedValueOnce(json(401, { error: 'Verification failed', code: 'step_up_failed', methods: ['password'] }));
      const result = await runApiKeyAction({ kind: 'create', keyName: 'CI' }, { method: 'password', password: 'wrong' });
      expect(result).toMatchObject({ ok: false, code: 'step_up_failed' });
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(localStorage.getItem('auth-token')).toBe('token-synthetic');
    } finally {
      window.removeEventListener('auth:unauthorized', onUnauthorized);
    }
  });
});

describe('SSO round trip', () => {
  it('starts with the api_key_mint audience and records only the action', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { authorizationUrl: 'https://idp.example/authorize?x=1' }));
    const assign = vi.fn();
    const started = await startApiKeyOidcStepUp({ kind: 'create', keyName: 'Deploy' }, { assign });
    expect(started).toEqual({ ok: true, outcome: 'redirected' });
    expect(sent()).toEqual({ url: '/api/auth/oidc/step-up/start', method: 'POST', body: { audience: 'api_key_mint' } });
    expect(assign).toHaveBeenCalledWith('https://idp.example/authorize?x=1');
    const stored = JSON.parse(sessionStorage.getItem(PENDING) ?? 'null') as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(['action', 'at']);
    expect(stored.action).toEqual({ kind: 'create', keyName: 'Deploy' });
  });

  it('writes no marker and does not leave when the start is refused', async () => {
    fetchMock.mockResolvedValueOnce(json(429, { code: 'step_up_rate_limited' }, { 'Retry-After': '30' }));
    const assign = vi.fn();
    expect(await startApiKeyOidcStepUp({ kind: 'reEnable', keyId: '3' }, { assign }))
      .toEqual({ ok: false, code: 'step_up_rate_limited', retryAfterSeconds: 30 });
    expect(assign).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PENDING)).toBeNull();
  });

  it('takes the pending action once and ignores stale or malformed markers', () => {
    const now = Date.now();
    sessionStorage.setItem(PENDING, JSON.stringify({ action: { kind: 'reEnable', keyId: '3' }, at: now }));
    expect(takePendingApiKeyAction(undefined, now)).toEqual({ kind: 'reEnable', keyId: '3' });
    expect(takePendingApiKeyAction(undefined, now)).toBeNull();
    sessionStorage.setItem(PENDING, JSON.stringify({ action: { kind: 'create', keyName: 'old' }, at: now - 11 * 60_000 }));
    expect(takePendingApiKeyAction(undefined, now)).toBeNull();
    sessionStorage.setItem(PENDING, JSON.stringify({ action: { kind: 'reEnable', keyId: '../x' }, at: now }));
    expect(takePendingApiKeyAction(undefined, now)).toBeNull();
  });

  it('routes the return to API keys only when its marker is the newest', () => {
    const now = Date.now();
    expect(apiKeyStepUpIsNewest(undefined, now)).toBe(false);
    sessionStorage.setItem(PENDING, JSON.stringify({ action: { kind: 'create', keyName: 'a' }, at: now - 1000 }));
    expect(apiKeyStepUpIsNewest(undefined, now)).toBe(true);
    sessionStorage.setItem(CONNECTOR_PENDING, JSON.stringify({ view: 'accounts', at: now - 10 }));
    expect(apiKeyStepUpIsNewest(undefined, now)).toBe(false);
  });

  it('forgets the pending action on sign-out and on an ordinary sign-in return', () => {
    sessionStorage.setItem(PENDING, '{}');
    clearConnectorStepUpState();
    expect(sessionStorage.getItem(PENDING)).toBeNull();
    sessionStorage.setItem(PENDING, '{}');
    clearPendingConnectorStepUp();
    expect(sessionStorage.getItem(PENDING)).toBeNull();
  });

  it('hands the grant over in memory, once', () => {
    handOffApiKeyStepUpReturn({ action: { kind: 'create', keyName: 'a' }, grant: 'g-1' });
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('g-1');
    expect(consumeApiKeyStepUpReturn()).toEqual({ action: { kind: 'create', keyName: 'a' }, grant: 'g-1' });
    expect(consumeApiKeyStepUpReturn()).toBeNull();
  });
});
