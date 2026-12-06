/**
 * ADR-240 D6 (T-2144), in the owner's terms: creating an API key and
 * re-enabling a disabled one ask "confirm it's you" (password, passkey, or SSO
 * for SSO-linked members); disabling and deleting do not. A wrong password
 * keeps the member signed in, the password is never kept, and every refusal
 * reads as a sentence in English and Arabic.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import arSettings from '../../../../../i18n/locales/ar/settings.json';
import enSettings from '../../../../../i18n/locales/en/settings.json';

function lookup(tree: unknown, key: string): string | undefined {
  const value = key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    tree,
  );
  return typeof value === 'string' ? value : undefined;
}

let language: 'en' | 'ar' = 'en';
const translate = (key: string, options?: Record<string, unknown>) => {
  const tree = language === 'ar' ? arSettings : enSettings;
  const count = options?.count as number | undefined;
  const plural = count === undefined ? undefined : lookup(tree, `${key}_${count === 1 ? 'one' : 'other'}`);
  const text = plural ?? lookup(tree, key) ?? key;
  return text.replace(/\{\{(\w+)\}\}/gu, (_, name: string) => String(options?.[name] ?? ''));
};
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { language } }),
}));

const mocks = vi.hoisted(() => ({
  fetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  stepUpOptions: vi.fn(),
  startAuthentication: vi.fn(),
  startSso: vi.fn(),
  confirm: vi.fn(async () => true),
}));
vi.mock('../../../../../utils/api', () => ({
  api: { auth: { webauthn: { stepUpOptions: mocks.stepUpOptions }, oidc: { selfLinkStatus: vi.fn() } } },
  authenticatedFetch: mocks.fetch,
}));
vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => true,
  startAuthentication: mocks.startAuthentication,
  startRegistration: vi.fn(),
  WebAuthnError: class extends Error {},
}));
vi.mock('../../../../../shared/dialogs/dialogService', () => ({ confirmDialog: mocks.confirm }));
vi.mock('../../../hooks/useExternalApiAccess', () => ({
  useExternalApiAccess: () => ({ loading: false, enabled: true, canManage: false, saving: false, error: null, setExternalApiEnabled: vi.fn() }),
}));
vi.mock('./apiKeyStepUp', async importOriginal => ({
  ...await importOriginal<typeof import('./apiKeyStepUp')>(),
  startApiKeyOidcStepUp: mocks.startSso,
}));

import { connectorStepUpErrorKey } from '../connectorStepUpClient';

import CredentialsSettingsTab from './CredentialsSettingsTab';
import { handOffApiKeyStepUpReturn } from './apiKeyStepUp';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const KEYS = [
  { id: '1', key_name: 'Live', api_key: 'ck_live…', created_at: '2026-12-01', is_active: true },
  { id: '2', key_name: 'Old', api_key: 'ck_old…', created_at: '2026-11-01', is_active: false },
];
const CREATED = { success: true, apiKey: { id: '9', keyName: 'CI', apiKey: 'ck_secret_once' } };
const stepUpCopy = enSettings.connectorsSettings.stepUp;

type Reply = Response | ((body: Record<string, unknown>) => Response);
let writes: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
let replies: Reply[];

beforeEach(() => {
  language = 'en';
  writes = [];
  replies = [];
  Object.values(mocks).forEach(fn => fn.mockReset());
  mocks.confirm.mockResolvedValue(true);
  mocks.fetch.mockImplementation(async (url, init) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') return json(200, { apiKeys: KEYS });
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    writes.push({ url, method, body });
    const reply = replies.shift() ?? json(200, { success: true });
    return typeof reply === 'function' ? reply(body ?? {}) : reply;
  });
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
});

const refusal = (status: number, code: string, methods: string[], headers: Record<string, string> = {}) =>
  json(status, { error: 'refused', code, methods }, headers);

async function startCreate(name = 'CI') {
  render(<CredentialsSettingsTab />);
  fireEvent.click(await screen.findByRole('button', { name: enSettings.apiKeys.newButton }));
  fireEvent.change(screen.getByPlaceholderText(enSettings.apiKeys.form.placeholder), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: enSettings.apiKeys.form.createButton }));
}

const typePassword = (value: string) => {
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText(stepUpCopy.passwordLabel), { target: { value } });
  fireEvent.click(within(dialog).getByRole('button', { name: stepUpCopy.confirm }));
};

describe('create an API key', () => {
  it('asks for the password, sends it only in the create body, and shows the new key once', async () => {
    replies.push(refusal(403, 'step_up_required', ['password']), json(200, CREATED));
    await startCreate();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(enSettings.apiKeys.stepUp.description)).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: stepUpCopy.usePasskey })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByLabelText(stepUpCopy.passwordLabel)));
    typePassword('pw-secret');
    expect(await screen.findByText('ck_secret_once')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(writes.map(w => w.body)).toEqual([
      { keyName: 'CI' },
      { keyName: 'CI', stepUp: { method: 'password', password: 'pw-secret' } },
    ]);
    const stored = JSON.stringify({ ...sessionStorage }) + JSON.stringify({ ...localStorage });
    expect(stored).not.toContain('pw-secret');
    expect(document.body.innerHTML).not.toContain('pw-secret');
  });

  it('confirms with a passkey for the api_key_mint audience', async () => {
    replies.push(refusal(403, 'step_up_required', ['password', 'passkey']), json(200, CREATED));
    mocks.stepUpOptions.mockResolvedValue(json(200, { challenge: 'c' }));
    mocks.startAuthentication.mockResolvedValue({ id: 'cred', response: {} });
    await startCreate();
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: stepUpCopy.usePasskey }));
    expect(await screen.findByText('ck_secret_once')).toBeTruthy();
    expect(mocks.stepUpOptions).toHaveBeenCalledWith('api_key_mint');
    expect(writes[1].body).toEqual({ keyName: 'CI', stepUp: { method: 'passkey', response: { id: 'cred', response: {} } } });
  });

  it('offers a passkey-only dialog when methods is ["passkey"]', async () => {
    replies.push(refusal(403, 'step_up_required', ['passkey']));
    await startCreate();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText(stepUpCopy.passwordLabel)).toBeNull();
    expect(within(dialog).queryByText(stepUpCopy.or)).toBeNull();
    expect(within(dialog).getByRole('button', { name: stepUpCopy.usePasskey })).toBeTruthy();
  });

  it('keeps the member signed in on a wrong password and lets them correct it', async () => {
    replies.push(refusal(403, 'step_up_required', ['password']), refusal(401, 'step_up_failed', ['password']));
    const onUnauthorized = vi.fn();
    window.addEventListener('auth:unauthorized', onUnauthorized);
    try {
      await startCreate();
      await screen.findByRole('dialog');
      typePassword('wrong');
      const alert = await within(screen.getByRole('dialog')).findByRole('alert');
      expect(alert.textContent).toContain(stepUpCopy.errors.failed);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(screen.getByLabelText(stepUpCopy.passwordLabel)).toBeTruthy();
    } finally {
      window.removeEventListener('auth:unauthorized', onUnauthorized);
    }
  });

  it('explains an account that cannot confirm here, without opening a dialog', async () => {
    replies.push(json(403, {
      error: 'This account cannot confirm its identity here', code: 'step_up_unavailable_for_account', methods: [],
    }));
    await startCreate();
    expect(await screen.findByText(stepUpCopy.errors.unavailableForAccount)).toBeTruthy();
    expect(screen.getByText(stepUpCopy.errors.unavailableForAccount).closest('[role="alert"]')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(writes).toHaveLength(1);
  });

  it('shows Retry-After in minutes for a rate limit', async () => {
    replies.push(refusal(429, 'api_key_rate_limited', [], { 'Retry-After': '120' }));
    await startCreate();
    expect(await screen.findByText(`${stepUpCopy.errors.apiKeyRateLimited} Try again in 2 minutes.`)).toBeTruthy();
  });
});

describe('SSO-linked members', () => {
  it('offer "Confirm with SSO" and start the api_key_mint round trip for the pending create', async () => {
    replies.push(refusal(403, 'sso_step_up_required', ['oidc_grant']));
    mocks.startSso.mockResolvedValue({ ok: true, outcome: 'redirected' });
    await startCreate('Deploy');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText(stepUpCopy.passwordLabel)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: stepUpCopy.confirmWithSso }));
    await waitFor(() => expect(mocks.startSso).toHaveBeenCalledOnce());
    expect(mocks.startSso.mock.calls[0][0]).toEqual({ kind: 'create', keyName: 'Deploy' });
  });

  it('resume the create with the grant after the return and show the key once', async () => {
    replies.push(json(200, CREATED));
    handOffApiKeyStepUpReturn({ action: { kind: 'create', keyName: 'Deploy' }, grant: 'grant-1' });
    render(<CredentialsSettingsTab />);
    expect(await screen.findByText('ck_secret_once')).toBeTruthy();
    expect(writes).toEqual([{
      url: '/api/settings/api-keys', method: 'POST',
      body: { keyName: 'Deploy', stepUp: { method: 'oidc_grant', grant: 'grant-1' } },
    }]);
  });

  it('resume a re-enable with the grant', async () => {
    handOffApiKeyStepUpReturn({ action: { kind: 'reEnable', keyId: '2' }, grant: 'grant-2' });
    render(<CredentialsSettingsTab />);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({
      url: '/api/settings/api-keys/2/toggle', method: 'PATCH',
      body: { isActive: true, stepUp: { method: 'oidc_grant', grant: 'grant-2' } },
    });
  });

  it('show the reason when the IdP return was a refusal', async () => {
    handOffApiKeyStepUpReturn({ action: { kind: 'create', keyName: 'Deploy' }, errorCode: 'provider_denied' });
    render(<CredentialsSettingsTab />);
    const alert = await within(await screen.findByRole('dialog')).findByRole('alert');
    expect(alert.textContent).toContain(stepUpCopy.errors.ssoProviderDenied);
    expect(writes).toHaveLength(0);
  });

  it('read a refused grant as an SSO failure, not a wrong password', async () => {
    replies.push(refusal(401, 'step_up_failed', ['oidc_grant']));
    handOffApiKeyStepUpReturn({ action: { kind: 'create', keyName: 'Deploy' }, grant: 'expired' });
    render(<CredentialsSettingsTab />);
    const alert = await within(await screen.findByRole('dialog')).findByRole('alert');
    expect(alert.textContent).toContain(stepUpCopy.errors.ssoGrantFailed);
  });
});

describe('enable, disable and delete', () => {
  it('re-enabling a disabled key needs step-up', async () => {
    replies.push(refusal(403, 'step_up_required', ['password']), json(200, { success: true }));
    render(<CredentialsSettingsTab />);
    fireEvent.click(await screen.findByRole('button', { name: enSettings.apiKeys.status.inactive }));
    await screen.findByRole('dialog');
    typePassword('pw');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes.map(w => [w.url, w.body])).toEqual([
      ['/api/settings/api-keys/2/toggle', { isActive: true }],
      ['/api/settings/api-keys/2/toggle', { isActive: true, stepUp: { method: 'password', password: 'pw' } }],
    ]);
  });

  it('disabling and deleting never ask', async () => {
    render(<CredentialsSettingsTab />);
    fireEvent.click(await screen.findByRole('button', { name: enSettings.apiKeys.status.active }));
    await waitFor(() => expect(writes).toHaveLength(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete key Live' }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes).toEqual([
      { url: '/api/settings/api-keys/1/toggle', method: 'PATCH', body: { isActive: false } },
      { url: '/api/settings/api-keys/1', method: 'DELETE', body: null },
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('every contract code reads as a sentence', () => {
  const codes = [
    'step_up_required', 'sso_step_up_required', 'step_up_failed', 'step_up_invalid_request',
    'password_change_required', 'step_up_rate_limited', 'login_temporarily_locked', 'step_up_unavailable',
    'api_key_rate_limited', 'step_up_unavailable_for_account', 'sso_grant_failed', 'passkey_failed', 'network',
  ];
  it.each(codes)('%s has English and Arabic copy', code => {
    const key = `connectorsSettings.stepUp.${connectorStepUpErrorKey(code)}`;
    expect(key).not.toMatch(/generic$/u);
    expect(lookup(enSettings, key)).toBeTruthy();
    expect(lookup(arSettings, key)).toBeTruthy();
  });

  it('renders the dialog in Arabic', async () => {
    language = 'ar';
    replies.push(refusal(403, 'step_up_required', ['password']));
    render(<CredentialsSettingsTab />);
    fireEvent.click(await screen.findByRole('button', { name: arSettings.apiKeys.newButton }));
    fireEvent.change(screen.getByPlaceholderText(arSettings.apiKeys.form.placeholder), { target: { value: 'CI' } });
    fireEvent.click(screen.getByRole('button', { name: arSettings.apiKeys.form.createButton }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(arSettings.apiKeys.stepUp.description)).toBeTruthy();
    expect(within(dialog).getByLabelText(arSettings.connectorsSettings.stepUp.passwordLabel)).toBeTruthy();
  });
});
