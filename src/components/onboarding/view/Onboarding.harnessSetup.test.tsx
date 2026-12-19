/**
 * T-2237 acceptance, in the owner's terms: the person setting up Nassaj picks
 * which agents are enabled and which one starts new chats, inside onboarding.
 * Choosing X and Y with Y as default saves enabled = {X, Y}, default = Y, and
 * records that the default was chosen, so the post-update prompt never shows
 * on this node. A member's onboarding has no such step.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, role } = vi.hoisted(() => ({ fetchMock: vi.fn(), role: { current: 'owner' } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'name' in options ? `${key} ${String(options.name)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('../../auth', () => ({
  useAuth: () => ({ user: { id: 1, role: role.current } }),
}));
vi.mock('../../provider-auth/hooks/useProviderAuthStatus', () => ({
  useProviderAuthStatus: () => ({
    providerAuthStatus: {},
    checkProviderAuthStatus: vi.fn(),
    refreshProviderAuthStatuses: vi.fn(),
  }),
}));
vi.mock('../../provider-auth/view/ProviderLoginModal', () => ({ default: () => null }));
vi.mock('../../llm-logo-provider/SessionProviderLogo', () => ({ default: () => null }));
vi.mock('./subcomponents/AgentConnectionCard', () => ({
  default: ({ provider }: { provider: string }) => <div data-testid="card" data-provider={provider} />,
}));

import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../../shared/harness-availability.contract';
import { __resetHarnessAvailabilityStore, getHarnessAvailabilitySnapshot } from '../../../stores/harnessAvailabilityStore';
import { getProviderDisplayName } from '../../chat/constants/providerCapabilities';
import DefaultHarnessMigrationPrompt from '../../harness-choice/DefaultHarnessMigrationPrompt';

import Onboarding from './Onboarding';

const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ALL = [...OWNER_TOGGLEABLE_HARNESS_IDS];

/** A fresh node: every agent on, nothing chosen yet. The PUT is applied like the server does. */
function serveFreshNode() {
  let state = { enabled: ALL as string[], default: 'antigravity', revision: 0, defaultConfirmed: false };
  fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (url === '/api/user/git-config') return json(200, { gitName: 'Sara', gitEmail: 'sara@example.com' });
    if (url === '/api/user/complete-onboarding') return json(200, {});
    if (init?.method !== 'PUT') return json(200, state);
    const body = JSON.parse(init.body ?? '{}');
    state = {
      enabled: ALL.filter((id) => !body.disabled.includes(id)),
      default: body.defaultHarness,
      revision: body.revision + 1,
      defaultConfirmed: state.defaultConfirmed || body.confirmDefault === true,
    };
    return json(200, state);
  });
}

const putBodies = () => fetchMock.mock.calls
  .filter(([url, init]) => url === '/api/harness-availability' && (init as { method?: string } | undefined)?.method === 'PUT')
  .map(([, init]) => JSON.parse((init as { body: string }).body));
const next = () => fireEvent.click(screen.getByRole('button', { name: /onboarding\.buttons\.next/ }));
const toggle = (id: string) => screen.getByRole('switch', { name: new RegExp(getProviderDisplayName(id).replace(/[()]/g, '\\$&')) });
const radio = (id: string) => screen.getByRole('radio', { name: new RegExp(getProviderDisplayName(id).replace(/[()]/g, '\\$&')) }) as HTMLInputElement;
const cards = () => screen.queryAllByTestId('card').map((card) => card.dataset.provider);

async function passGitStep() {
  await waitFor(() => expect((screen.getByLabelText(/onboarding\.git\.nameLabel/) as HTMLInputElement).value).toBe('Sara'));
  next();
}

beforeEach(() => {
  role.current = 'owner';
  fetchMock.mockReset();
  window.localStorage.clear();
  __resetHarnessAvailabilityStore();
});

afterEach(cleanup);

describe('onboarding: the owner chooses the enabled agents and the default', () => {
  it('choosing codex and opencode with opencode as default saves exactly that and marks it chosen', async () => {
    serveFreshNode();
    const onComplete = vi.fn();
    render(<Onboarding onComplete={onComplete} />);
    await passGitStep();

    await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(ALL.length));
    fireEvent.click(radio('opencode'));
    for (const id of ['antigravity', 'claude', 'dsh']) fireEvent.click(toggle(id));
    expect(toggle('codex').getAttribute('aria-checked')).toBe('true');
    expect(putBodies()).toEqual([]);

    next();
    await waitFor(() => expect(cards()).toEqual(['codex', 'opencode']));
    expect(putBodies()).toEqual([{
      disabled: ALL.filter((id) => id !== 'codex' && id !== 'opencode'),
      defaultHarness: 'opencode',
      revision: 0,
      confirmDefault: true,
    }]);
    const saved = getHarnessAvailabilitySnapshot();
    expect([...saved.enabled].sort()).toEqual(['codex', 'opencode']);
    expect(saved.default).toBe('opencode');
    expect(saved.defaultConfirmed).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /onboarding\.buttons\.complete/ }));
    await waitFor(() => expect(onComplete).toHaveBeenCalled());

    // Fresh node after onboarding: the post-update prompt has nothing to ask.
    render(<DefaultHarnessMigrationPrompt />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('default-harness-migration-prompt')).toBeNull();
  });

  it('keeps one agent enabled and never lets the default be switched off', async () => {
    serveFreshNode();
    render(<Onboarding />);
    await passGitStep();
    await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(ALL.length));

    expect(radio('antigravity').checked).toBe(true);
    expect((toggle('antigravity') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(toggle('codex'));
    expect(radio('codex').disabled).toBe(true);
    for (const id of ['claude', 'dsh', 'opencode']) fireEvent.click(toggle(id));
    expect(screen.getAllByRole('switch').filter((item) => item.getAttribute('aria-checked') === 'true')).toHaveLength(1);
  });

  it('a failed save stays on the step and says why', async () => {
    serveFreshNode();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) =>
      (url === '/api/harness-availability' && init?.method === 'PUT' ? json(503, {}) : base(url, init)));
    render(<Onboarding />);
    await passGitStep();
    await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(ALL.length));
    next();
    expect((await screen.findByRole('alert')).textContent).toContain('harnessAvailability.errors.unavailable');
    expect(screen.getAllByRole('switch')).toHaveLength(ALL.length);
    expect(cards()).toEqual([]);
  });

  it('a member has no agent-choice step and saves nothing', async () => {
    role.current = 'user';
    serveFreshNode();
    render(<Onboarding />);
    await passGitStep();
    await waitFor(() => expect(cards().length).toBeGreaterThan(0));
    expect(screen.queryAllByRole('switch')).toEqual([]);
    expect(putBodies()).toEqual([]);
  });
});
