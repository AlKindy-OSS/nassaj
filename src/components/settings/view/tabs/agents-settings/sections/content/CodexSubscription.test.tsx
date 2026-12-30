/** ADR-273 P5 — from the account tab through the actual POST and shell init. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import enSettings from '../../../../../../../i18n/locales/en/settings.json';
import arSettings from '../../../../../../../i18n/locales/ar/settings.json';
import { useNamedCredentials } from '../../../../../hooks/useNamedCredentials';

import NamedCredentialsSection from './NamedCredentialsSection';

vi.mock('../../../../../../auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1 } }) }));
// jsdom has no canvas. Keep the real modal, run/retry controls, shell and connection.
vi.mock('../../../../../../shell/hooks/useShellTerminal', () => ({
  useShellTerminal({ terminalRef, fitAddonRef }: Parameters<typeof import('../../../../../../shell/hooks/useShellTerminal').useShellTerminal>[0]) {
    Object.assign(terminalRef, { current: {
      cols: 80, rows: 24, options: {}, refresh() {}, write() {}, focus() {}, buffer: { active: { length: 0 } },
    } });
    Object.assign(fitAddonRef, { current: { fit() {} } });
    return { isInitialized: true, clearTerminalScreen() {}, disposeTerminal() {} };
  },
}));

const id = 'caaaaaaaaaaaaaaaaaaaa';
const codex = { unit: 'codex', requirementUnit: 'codex', kind: 'subscription', grantees: [] };
const primary = { ...codex, id: 'p1-codex', isPrimary: true, label: 'First', linked: true, inUse: true };
const extra = { ...codex, id, isPrimary: false, label: 'Work', linked: false, inUse: false };
const slot = { unit: 'codex', requirementUnit: 'codex', kinds: ['api_key', 'subscription'], available: false, remaining: 1 };

class LoginSocket {
  static OPEN = 1;
  static latest: LoginSocket;
  readyState = 1;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  init?: unknown;
  constructor(public url: string) {
    LoginSocket.latest = this;
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string) { this.init = JSON.parse(data); }
  close() { this.readyState = 3; }
  exit(code: number) {
    act(() => this.onmessage?.({ data: JSON.stringify({ type: 'output', data: 'Process exited with code ' + code }) }));
  }
}

function Account() {
  return <NamedCredentialsSection provider="codex" named={useNamedCredentials(true)} />;
}

async function mount({ lng = 'en', offer = slot, existing = false } = {}) {
  const state = { existing, linked: false, posts: [] as unknown[] };
  vi.stubGlobal('WebSocket', LoginSocket);
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url !== '/api/credentials') return new Response(null, { status: 404 });
    if (options.method === 'POST') {
      state.posts.push(JSON.parse(String(options.body)));
      state.existing = true;
      return Response.json({ data: { credential: extra } }, { status: 201 });
    }
    return Response.json({ data: {
      enabled: true, own: state.existing ? [primary, { ...extra, linked: state.linked }] : [primary],
      creatable: [{ ...offer, remaining: state.existing ? 0 : offer.remaining }],
    } });
  });
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({
    lng, fallbackLng: 'en', interpolation: { escapeValue: false },
    resources: { en: { settings: enSettings }, ar: { settings: arSettings } },
  });
  render(<I18nextProvider i18n={i18n}><Account /></I18nextProvider>);
  await screen.findByRole('radio', { name: 'First' });
  return state;
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
async function login() {
  await screen.findByRole('dialog', { name: /Work/ });
  await waitFor(() => expect(LoginSocket.latest.init).toMatchObject({
    type: 'init', provider: 'codex', credentialId: id, isPlainShell: true,
    initialCommand: 'codex login --device-auth', sessionId: null, hasSession: false,
  }));
  expect(LoginSocket.latest.init).not.toHaveProperty('runId');
  expect(LoginSocket.latest.init).not.toHaveProperty('attachOnly');
  expect(LoginSocket.latest.url).toMatch(/\/shell$/);
  return LoginSocket.latest;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('additional Codex subscriptions', () => {
  it('links a named subscription while keys are off, retries the same login and rechecks the account', async () => {
    const state = await mount();
    expect(button('Add an API key').disabled).toBe(true);
    fireEvent.click(button('Add a subscription'));
    expect(screen.queryByLabelText('API key')).toBeNull();
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: ' Work ' } });
    fireEvent.click(button('Sign in'));
    const run = await login();
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Open the link in your browser');
    expect(dialog.textContent).not.toContain('codex login --device-auth');
    expect(dialog.textContent).not.toContain('then type');
    expect(state.posts).toEqual([{ unit: 'codex', kind: 'subscription', displayName: 'Work' }]);
    run.exit(1);
    fireEvent.click(screen.getByTestId('login-retry'));
    const retry = await login();
    expect(retry).not.toBe(run);
    state.linked = true;
    retry.exit(0);
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Work' }).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('login-close'));
    expect(document.activeElement).toBe(button('Sign in again'));
    expect(button('Add a subscription').disabled).toBe(true);
    fireEvent.click(button('Sign in again'));
    await login();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button('Sign in again'));
    expect(state.posts).toHaveLength(1);
  });

  it('keeps a failed relink visible after a zero exit and never retries on its own', async () => {
    const state = await mount({ existing: true });
    state.linked = true;
    fireEvent.click(button('Manage Work'));
    fireEvent.click(button('Sign in'));
    const run = await login();
    run.exit(0);
    fireEvent.click(screen.getByTestId('login-close'));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
    const relink = await login();
    act(() => relink.onmessage?.({ data: JSON.stringify({
      type: 'error', code: 'CREDENTIAL_NOT_LINKED', message: 'Login could not be saved.',
    }) }));
    relink.exit(0);
    act(() => relink.onclose?.({ code: 1000 }));
    expect(screen.getByTestId('login-run-status').textContent).toContain('Could not save this sign-in');
    expect(screen.getByTestId('login-retry')).toBeTruthy();
    expect(LoginSocket.latest).toBe(relink);
    expect(state.posts).toHaveLength(0);
  });

  it('accepts a blank name in Arabic and offers the unlinked account again after cancellation', async () => {
    const state = await mount({ lng: 'ar' });
    fireEvent.click(button('أضف اشتراكًا'));
    fireEvent.click(button('تسجيل الدخول'));
    await login();
    expect(screen.getByRole('dialog').textContent).toContain('افتح الرابط في متصفحك');
    expect(screen.getByRole('dialog').textContent).not.toContain('codex login --device-auth');
    expect(state.posts).toEqual([{ unit: 'codex', kind: 'subscription' }]);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.activeElement).toBe(button('تسجيل الدخول'));
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Work' }).disabled).toBe(true);
    expect(screen.getByText('غير مربوط')).toBeTruthy();
  });

  it('never replaces a subscription with a key and does not add at capacity', async () => {
    await mount({ existing: true, offer: { ...slot, available: true } });
    expect(button('Add a subscription').disabled).toBe(true);
    fireEvent.click(button('Manage Work'));
    const panel = within(screen.getByRole('group', { name: 'Work' }));
    expect(panel.queryByRole('button', { name: /key/ })).toBeNull();
    expect(panel.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('does not offer subscription creation on key-only servers', async () => {
    await mount({ offer: { ...slot, kinds: ['api_key'] } });
    expect(screen.queryByRole('button', { name: 'Add a subscription' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });
});
