/**
 * HarnessAvailabilitySection.test.tsx — ADR-258 K3 (T-2231): the owner's
 * switch per harness inside the agent update center.
 *
 *  - owner only; one toggle per harness of the contract's closed list;
 *  - turning one off goes through a confirm dialog with the fixed warning and
 *    the features that depend on that harness; turning on saves directly;
 *  - the default picker offers enabled harnesses only;
 *  - the toggle of the last enabled harness and of the current default is
 *    disabled with its reason; a server refusal reason is shown in words;
 *  - 409: the current state from the server replaces the local one.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import arSettings from '../../../../i18n/locales/ar/settings.json';
import enSettings from '../../../../i18n/locales/en/settings.json';
import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../../../shared/harness-availability.contract';
import { sortByHarnessOrder } from '../../../../../shared/harnessOrder';

const { fetchMock, role } = vi.hoisted(() => ({ fetchMock: vi.fn(), role: { current: 'owner' } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && Object.keys(options).length ? `${key} ${JSON.stringify(options)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('../../../auth', () => ({
  useAuth: () => ({ user: { id: 1, role: role.current } }),
}));

import {
  __resetHarnessAvailabilityStore,
  getHarnessAvailabilitySnapshot,
} from '../../../../stores/harnessAvailabilityStore';
import { getProviderDisplayName } from '../../../chat/constants/providerCapabilities';

import HarnessAvailabilitySection from './HarnessAvailabilitySection';
import { HARNESS_DEPENDENT_FEATURES } from './harnessDependentFeatures';

const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const ALL = [...OWNER_TOGGLEABLE_HARNESS_IDS];
const state = (enabled: string[], fallback: string, revision = 4) => ({ enabled, default: fallback, revision });

function serve(get: unknown, put?: { status: number; body: unknown }) {
  fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => {
    if (init?.method === 'PUT') return json(put?.status ?? 200, put?.body ?? {});
    return json(200, get);
  });
}

const toggle = (id: string) => screen.getByRole('switch', {
  name: `harnessAvailability.toggleLabel ${JSON.stringify({ name: getProviderDisplayName(id) })}`,
});
const putBodies = () => fetchMock.mock.calls
  .filter(([, init]) => (init as { method?: string } | undefined)?.method === 'PUT')
  .map(([, init]) => JSON.parse((init as { body: string }).body));

beforeEach(() => {
  role.current = 'owner';
  fetchMock.mockReset();
  window.localStorage.clear();
  __resetHarnessAvailabilityStore();
});

afterEach(cleanup);

describe('HarnessAvailabilitySection', () => {
  it('renders nothing for a non-owner', () => {
    role.current = 'admin';
    serve(state(ALL, 'claude'));
    const { container } = render(<HarnessAvailabilitySection />);
    expect(container.innerHTML).toBe('');
  });

  it('lists every harness of the closed list with its state', async () => {
    serve(state(['claude', 'opencode', 'dsh'], 'claude'));
    render(<HarnessAvailabilitySection />);
    await waitFor(() => expect(toggle('codex').getAttribute('aria-checked')).toBe('false'));
    for (const id of ALL) expect(toggle(id)).toBeTruthy();
    expect(toggle('opencode').getAttribute('aria-checked')).toBe('true');
  });

  it('lists the toggles and the default picker in the one display order (owner 2026-12-19)', async () => {
    serve(state(ALL, 'claude'));
    render(<HarnessAvailabilitySection />);
    const select = await screen.findByLabelText('harnessAvailability.defaultLabel') as HTMLSelectElement;
    const ordered = sortByHarnessOrder(ALL);
    await waitFor(() => expect([...select.options].map((option) => option.value)).toEqual(ordered));
    const switches = screen.getAllByRole('switch');
    expect(ordered.map((id) => switches.indexOf(toggle(id)))).toEqual(ordered.map((_id, index) => index));
  });

  it('offers only enabled harnesses as the default, and saves a new default', async () => {
    serve(state(['claude', 'opencode'], 'claude'), { status: 200, body: state(['claude', 'opencode'], 'opencode', 5) });
    render(<HarnessAvailabilitySection />);
    const select = await screen.findByLabelText('harnessAvailability.defaultLabel') as HTMLSelectElement;
    await waitFor(() => expect([...select.options].map((option) => option.value)).toEqual(['claude', 'opencode']));
    fireEvent.change(select, { target: { value: 'opencode' } });
    await waitFor(() => expect(putBodies()).toEqual([{ disabled: ['codex', 'antigravity', 'dsh'], defaultHarness: 'opencode', revision: 4 }]));
    await waitFor(() => expect(getHarnessAvailabilitySnapshot().default).toBe('opencode'));
  });

  it.each(ALL.filter((id) => id !== 'claude'))('turning %s off asks first, with the fixed warning and its features', async (off) => {
    serve(state(ALL, 'claude'), { status: 200, body: state(ALL.filter((id) => id !== off), 'claude', 5) });
    render(<HarnessAvailabilitySection />);
    await waitFor(() => expect(toggle(off).hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle(off));

    const dialog = await screen.findByRole('alertdialog');
    for (const key of ['refused', 'running', 'scheduled', 'features', 'history', 'installed', 'notSandbox']) {
      expect(within(dialog).getByText(`harnessAvailability.confirmOff.${key}`)).toBeTruthy();
    }
    for (const feature of HARNESS_DEPENDENT_FEATURES[off as keyof typeof HARNESS_DEPENDENT_FEATURES] ?? []) {
      expect(within(dialog).getByText(`harnessAvailability.dependents.${feature}`)).toBeTruthy();
    }
    expect(putBodies()).toEqual([]);

    fireEvent.click(within(dialog).getByRole('button', { name: 'harnessAvailability.confirmOff.confirm' }));
    await waitFor(() => expect(putBodies()).toEqual([{ disabled: [off], defaultHarness: 'claude', revision: 4 }]));
    await waitFor(() => expect(toggle(off).getAttribute('aria-checked')).toBe('false'));
  });

  it('cancel keeps the harness on and sends nothing', async () => {
    serve(state(ALL, 'claude'));
    render(<HarnessAvailabilitySection />);
    await waitFor(() => expect(toggle('codex').hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle('codex'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'harnessAvailability.confirmOff.cancel' }));
    expect(putBodies()).toEqual([]);
    expect(toggle('codex').getAttribute('aria-checked')).toBe('true');
  });

  it('turning a harness on saves without a dialog', async () => {
    serve(state(['claude'], 'claude'), { status: 200, body: state(['claude', 'dsh'], 'claude', 5) });
    render(<HarnessAvailabilitySection />);
    await waitFor(() => expect(toggle('dsh').getAttribute('aria-checked')).toBe('false'));
    fireEvent.click(toggle('dsh'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(putBodies()).toEqual([{ disabled: ['opencode', 'codex', 'antigravity'], defaultHarness: 'claude', revision: 4 }]));
  });

  it('disables the toggle of the default and of the last enabled harness, and says why', async () => {
    serve(state(['opencode', 'dsh'], 'dsh'));
    render(<HarnessAvailabilitySection />);
    await waitFor(() => expect(toggle('dsh').hasAttribute('disabled')).toBe(true));
    expect(screen.getByText('harnessAvailability.reasons.default_disabled')).toBeTruthy();
    expect(toggle('opencode').hasAttribute('disabled')).toBe(false);

    cleanup();
    __resetHarnessAvailabilityStore();
    serve(state(['codex'], 'codex'));
    render(<HarnessAvailabilitySection />);
    await waitFor(() => expect(toggle('codex').hasAttribute('disabled')).toBe(true));
    expect(screen.getByText('harnessAvailability.reasons.last_enabled')).toBeTruthy();
  });

  it.each(['last_enabled', 'default_disabled'])('shows the server refusal %s in words', async (reason) => {
    serve(state(['claude', 'codex'], 'claude'), {
      status: 400,
      body: { error: { code: 'invalid_harness_availability', reason } },
    });
    render(<HarnessAvailabilitySection />);
    await waitFor(() => expect(toggle('dsh').getAttribute('aria-checked')).toBe('false'));
    fireEvent.click(toggle('dsh'));
    expect((await screen.findByRole('alert')).textContent).toContain(`harnessAvailability.reasons.${reason}`);
  });

  it('on 409 shows the current state from the server and says so', async () => {
    serve(state(ALL, 'claude'), { status: 409, body: state(['claude', 'opencode'], 'claude', 9) });
    render(<HarnessAvailabilitySection />);
    await waitFor(() => expect(toggle('codex').hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle('codex'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'harnessAvailability.confirmOff.confirm' }));
    expect((await screen.findByRole('alert')).textContent).toContain('harnessAvailability.errors.conflict');
    await waitFor(() => expect(getHarnessAvailabilitySnapshot().revision).toBe(9));
    expect(toggle('dsh').getAttribute('aria-checked')).toBe('false');
  });

  it('the dependent-features table covers the whole closed list', () => {
    expect(Object.keys(HARNESS_DEPENDENT_FEATURES).sort()).toEqual([...ALL].sort());
    expect(HARNESS_DEPENDENT_FEATURES.opencode).toContain('glmCarrier');
  });

  it('every key it uses exists in Arabic and English', () => {
    for (const locale of [arSettings, enSettings]) {
      const block = (locale as Record<string, unknown>).harnessAvailability as Record<string, unknown>;
      expect(block, 'harnessAvailability block').toBeTruthy();
      for (const group of ['confirmOff', 'reasons', 'errors', 'dependents']) expect(block[group]).toBeTruthy();
    }
  });

  it('the warning text names no harness (all harnesses are treated the same)', () => {
    for (const locale of [arSettings, enSettings]) {
      const confirm = ((locale as Record<string, unknown>).harnessAvailability as Record<string, Record<string, string>>).confirmOff;
      for (const text of Object.values(confirm)) expect(text).not.toMatch(/claude|anthropic|كلود/i);
    }
  });

  it('refetches the current state on mount', async () => {
    serve(state(['codex'], 'codex', 11));
    await act(async () => { render(<HarnessAvailabilitySection />); });
    await waitFor(() => expect(getHarnessAvailabilitySnapshot().revision).toBe(11));
  });
});
