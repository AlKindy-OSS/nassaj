/**
 * ADR-276 D10 point 8 — the version row follows the update offer of this
 * computer: a button only where Nassaj can update, else the terminal command
 * or a plain "not yet", and never a button that does nothing.
 * RUNNER: vitest (jsdom).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'ar' } }) }));
vi.mock('../../../../../auth/context/AuthContext', () => ({ useOptionalAuth: () => ({ user: { role: 'owner' } }) }));
vi.mock('../../../../../../utils/api', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

import { offersFor } from '../../../../../../hooks/__fixtures__/harnessInstallOffers';
import { SettingsNavigationProvider } from '../../../SettingsNavigationContext';
import type { AgentProvider } from '../../../../types/types';

import HarnessVersionSection from './HarnessVersionSection';

const wire = (provider: string, over = {}) => ({
  provider, state: 'updatable', installedVersion: '1.2.0', latestVersion: '1.3.0', upToDate: false, updatable: true,
  reason: null, checkedAt: '2026-12-25T00:00:00.000Z', updating: false, activeJobId: null,
  restoreCompatible: { version: '1.1.0', verified: true }, notices: { dataNotBackedUp: true }, ...over,
});

async function show(agent: AgentProvider, offers: unknown, over = {}) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/install-offers')) {
      return offers ? { ok: true, status: 200, json: async () => offers } : { ok: false, status: 500, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => wire(agent, over) };
  });
  render(<HarnessVersionSection agent={agent} viewerRole="owner" />);
  await screen.findByText('1.2.0');
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/providers/install-offers'));
}
const ACTIONS = ['harnessVersion.update', 'harnessVersion.restoreCompatible.button', 'harnessVersion.rollback.panelToggle'];
const noActions = () => ACTIONS.forEach((name) => expect(screen.queryByRole('button', { name })).toBeNull());

describe('HarnessVersionSection and the update offer', () => {
  afterEach(() => { cleanup(); fetchMock.mockReset(); });

  it('terminal: version, sentence and command with copy; no update, restore or rollback', async () => {
    await show('claude', offersFor('windows'));
    expect((await screen.findByText('claude update')).getAttribute('dir')).toBe('ltr');
    expect(screen.getByText('harnessVersion.offer.terminal')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'harnessInstall.copy' })).toBeTruthy();
    expect(screen.queryByTestId('harness-notice-dataNotBackedUp')).toBeNull();
    noActions();
  });

  it('unavailable: one sentence, and it is not called "managed outside Nassaj"', async () => {
    await show('codex', offersFor('windows'), { updatable: false });
    expect(await screen.findByText('harnessVersion.offer.unavailable')).toBeTruthy();
    expect(screen.queryByText('harnessVersion.managedExternal')).toBeNull();
    noActions();
  });

  it('button: the actions stay as they were', async () => {
    await show('codex', offersFor('linux'));
    for (const name of ACTIONS) expect(await screen.findByRole('button', { name })).toBeTruthy();
    expect(screen.queryByText(/harnessVersion\.offer/)).toBeNull();
  });

  it('offer not readable: says so with a retry, without a false "unavailable"', async () => {
    await show('claude', null);
    expect((await screen.findByRole('alert')).textContent).toBe('harnessVersion.offer.failed');
    expect(screen.queryByText('harnessVersion.offer.unavailable')).toBeNull();
    noActions();
    fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => offersFor('linux') }));
    fireEvent.click(screen.getByRole('button', { name: 'harnessInstall.retry' }));
    expect(await screen.findByRole('button', { name: 'harnessVersion.update' })).toBeTruthy();
  });

  it('agent page on Windows: the sentence itself instead of a button to the update center', async () => {
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true, status: 200, json: async () => (url.endsWith('/install-offers') ? offersFor('windows') : wire('claude')),
    }));
    const navigation = { openAgentAccount: vi.fn(), openVendors: vi.fn(), openHarnessUpdates: vi.fn() };
    render(<SettingsNavigationProvider value={navigation}><HarnessVersionSection agent="claude" viewerRole={undefined} /></SettingsNavigationProvider>);
    expect(await screen.findByText('claude update')).toBeTruthy();
    expect(screen.queryByText('maintenance.openUpdates')).toBeNull();
  });
});
