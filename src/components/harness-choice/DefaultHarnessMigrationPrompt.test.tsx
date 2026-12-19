/**
 * T-2237 acceptance, in the owner's terms: after the node updates, the owner
 * sees ONE screen once and picks the default agent. A member never sees it; a
 * node whose owner already chose (in onboarding or in this screen) never sees it.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, role } = vi.hoisted(() => ({ fetchMock: vi.fn(), role: { current: 'owner' } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('../auth', () => ({
  useAuth: () => ({ user: { id: 1, role: role.current } }),
}));
vi.mock('../llm-logo-provider/SessionProviderLogo', () => ({ default: () => null }));

import { __resetHarnessAvailabilityStore, getHarnessAvailabilitySnapshot } from '../../stores/harnessAvailabilityStore';
import { getProviderDisplayName } from '../chat/constants/providerCapabilities';

import DefaultHarnessMigrationPrompt from './DefaultHarnessMigrationPrompt';

const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

type State = { enabled: string[]; default: string; revision: number; defaultConfirmed?: boolean };

/** A server that holds one state; a PUT applies the default and the confirmation. */
function serve(initial: State, putStatus = 200) {
  let state = initial;
  fetchMock.mockImplementation(async (_url: string, init?: { method?: string; body?: string }) => {
    if (init?.method !== 'PUT') return json(200, state);
    if (putStatus !== 200) return json(putStatus, {});
    const body = JSON.parse(init.body ?? '{}');
    state = {
      ...state,
      default: body.defaultHarness,
      revision: body.revision + 1,
      defaultConfirmed: state.defaultConfirmed || body.confirmDefault === true,
    };
    return json(200, state);
  });
}

const putBodies = () => fetchMock.mock.calls
  .filter(([, init]) => (init as { method?: string } | undefined)?.method === 'PUT')
  .map(([, init]) => JSON.parse((init as { body: string }).body));
const prompt = () => screen.queryByTestId('default-harness-migration-prompt');
const radio = (id: string) => screen.getByRole('radio', { name: new RegExp(getProviderDisplayName(id)) }) as HTMLInputElement;
const settled = () => waitFor(() => expect(getHarnessAvailabilitySnapshot().source).toBe('live'));

beforeEach(() => {
  role.current = 'owner';
  fetchMock.mockReset();
  window.localStorage.clear();
  __resetHarnessAvailabilityStore();
});

afterEach(cleanup);

describe('one-time default-agent prompt after the update', () => {
  it('upgraded node: the owner sees it once, picks the default, and it never returns', async () => {
    serve({ enabled: ['claude', 'codex', 'opencode'], default: 'codex', revision: 3, defaultConfirmed: false });
    const first = render(<DefaultHarnessMigrationPrompt />);
    await waitFor(() => expect(prompt()).toBeTruthy());
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(radio('codex').checked).toBe(true);

    fireEvent.click(radio('opencode'));
    fireEvent.click(screen.getByRole('button', { name: 'harnessAvailability.defaultPrompt.confirm' }));
    await waitFor(() => expect(prompt()).toBeNull());
    expect(putBodies()).toEqual([{ disabled: ['antigravity', 'dsh'], defaultHarness: 'opencode', revision: 3, confirmDefault: true }]);
    expect(getHarnessAvailabilitySnapshot().default).toBe('opencode');

    // A reload (new mount, fresh GET) does not show it again.
    first.unmount();
    __resetHarnessAvailabilityStore({ keepCache: true });
    render(<DefaultHarnessMigrationPrompt />);
    await settled();
    expect(prompt()).toBeNull();
  });

  it('a member never sees it', async () => {
    role.current = 'user';
    serve({ enabled: ['claude', 'codex'], default: 'codex', revision: 3, defaultConfirmed: false });
    render(<DefaultHarnessMigrationPrompt />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompt()).toBeNull();
    expect(putBodies()).toEqual([]);
  });

  it('an admin, who cannot change the server default, never sees it', async () => {
    role.current = 'admin';
    serve({ enabled: ['claude', 'codex'], default: 'codex', revision: 3, defaultConfirmed: false });
    render(<DefaultHarnessMigrationPrompt />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompt()).toBeNull();
  });

  it('a node whose owner already chose (fresh install after onboarding) never sees it', async () => {
    serve({ enabled: ['claude', 'codex'], default: 'codex', revision: 1, defaultConfirmed: true });
    render(<DefaultHarnessMigrationPrompt />);
    await settled();
    expect(prompt()).toBeNull();
  });

  it('does not show from a cached answer or before the server answers', async () => {
    window.localStorage.setItem('harness-availability.last',
      JSON.stringify({ enabled: ['claude'], default: 'claude', revision: 1, defaultConfirmed: false }));
    __resetHarnessAvailabilityStore({ keepCache: true });
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(<DefaultHarnessMigrationPrompt />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompt()).toBeNull();
  });

  it('a failed save keeps it open with the reason, and "close" hides it for this visit only', async () => {
    serve({ enabled: ['claude', 'codex'], default: 'codex', revision: 3, defaultConfirmed: false }, 503);
    render(<DefaultHarnessMigrationPrompt />);
    await waitFor(() => expect(prompt()).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'harnessAvailability.defaultPrompt.confirm' }));
    expect((await screen.findByRole('alert')).textContent).toContain('harnessAvailability.errors.unavailable');
    expect(screen.getByRole('button', { name: 'harnessAvailability.defaultPrompt.confirm' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'harnessAvailability.defaultPrompt.close' }));
    expect(prompt()).toBeNull();
    expect(getHarnessAvailabilitySnapshot().defaultConfirmed).toBe(false);
  });

  it('M3: no way to put it off before a failure: no "later"/"close", Esc and outside click do nothing', async () => {
    serve({ enabled: ['claude', 'codex'], default: 'codex', revision: 3, defaultConfirmed: false });
    render(<DefaultHarnessMigrationPrompt />);
    await waitFor(() => expect(prompt()).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'harnessAvailability.defaultPrompt.later' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'harnessAvailability.defaultPrompt.close' })).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(prompt()).toBeTruthy();
    const overlay = screen.getByRole('dialog').previousElementSibling as HTMLElement;
    fireEvent.click(overlay);
    expect(prompt()).toBeTruthy();
  });

  it('M3: after a failure, Esc closes it for this visit', async () => {
    serve({ enabled: ['claude', 'codex'], default: 'codex', revision: 3, defaultConfirmed: false }, 503);
    render(<DefaultHarnessMigrationPrompt />);
    await waitFor(() => expect(prompt()).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'harnessAvailability.defaultPrompt.confirm' }));
    await screen.findByRole('alert');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(prompt()).toBeNull();
  });
});
