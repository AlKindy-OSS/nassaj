/**
 * Acceptance (owner request): "Local models" has the same hide switch as every
 * agent in the update center, and hiding it removes its tile from Settings > Agents.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, role } = vi.hoisted(() => ({ fetchMock: vi.fn(), role: { current: 'owner' } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
vi.mock('../../../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('../../../auth', () => ({ useAuth: () => ({ user: { id: 1, role: role.current } }) }));
vi.mock('../../../../hooks/useHarnessUpdateAvailability', () => ({
  useHarnessUpdateAvailability: () => new Set<string>(),
}));
vi.mock('../../../llm-logo-provider/SessionProviderLogo', () => ({ default: () => <svg /> }));
vi.mock('./agents-settings/sections/AgentCategoryTabsSection', () => ({ default: () => null }));
vi.mock('./agents-settings/sections/AgentCategoryContentSection', () => ({ default: () => null }));
vi.mock('./agents-settings/sections/content/DelegationModeSection', () => ({ default: () => null }));
vi.mock('./local-models/LocalModelsSettingsTab', () => ({
  default: () => <div data-testid="local-models-panel" />,
}));

import DialogHost from '../../../../shared/dialogs/DialogHost';
import { __resetHarnessAvailabilityStore } from '../../../../stores/harnessAvailabilityStore';

import AgentsSettingsTab from './agents-settings/AgentsSettingsTab';
import type { AgentsSettingsTabProps } from './agents-settings/types';
import HarnessAvailabilitySection from './HarnessAvailabilitySection';

const server = { enabled: true, canManage: true, readFails: false, writeFails: false };
const json = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
const feature = () => ({
  success: true,
  data: {
    enabled: server.enabled, canManage: server.canManage,
    consentVersion: '1', requiredConsentVersion: '1', bodies: { claude: false, codex: false, dsh: false },
  },
});

const authStatus = { authenticated: false };
const agentsProps = {
  providerAuthStatus: Object.fromEntries(
    ['claude', 'codex', 'antigravity', 'opencode', 'deepseek', 'glm', 'sakana', 'dsh'].map((id) => [id, authStatus]),
  ),
  onProviderLogin: vi.fn(),
  onRefreshAuthStatus: vi.fn(),
  claudePermissions: { allowedTools: [], disallowedTools: [], skipPermissions: false, allowVendorDelegation: false },
  onClaudePermissionsChange: vi.fn(),
  codexPermissionMode: 'default',
  onCodexPermissionModeChange: vi.fn(),
  projects: [],
} as unknown as AgentsSettingsTabProps;

const screenUnderTest = (extra: Partial<AgentsSettingsTabProps> = {}) => render(
  <>
    <HarnessAvailabilitySection />
    <AgentsSettingsTab {...agentsProps} {...extra} />
    <DialogHost />
  </>,
);

const tile = () => screen.queryByRole('button', { name: 'mainTabs.localModels' });
const localSwitch = () => screen.queryByRole('switch', { name: 'localModels.enable' });
const writes = () => fetchMock.mock.calls
  .filter(([, init]) => (init as { method?: string } | undefined)?.method === 'PUT')
  .map(([url, init]) => [url, JSON.parse((init as { body: string }).body)]);
const answer = async (label: string) => {
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: label }));
};

beforeEach(() => {
  role.current = 'owner';
  Object.assign(server, { enabled: true, canManage: true, readFails: false, writeFails: false });
  window.localStorage.clear();
  __resetHarnessAvailabilityStore();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (url !== '/api/providers/local/settings') {
      return json(200, { enabled: ['claude', 'codex'], default: 'claude', revision: 1 });
    }
    if (init?.method === 'PUT') {
      if (server.writeFails) return json(500, {});
      server.enabled = (JSON.parse(init.body as string) as { enabled: boolean }).enabled;
      return json(200, feature());
    }
    return server.readFails ? json(500, {}) : json(200, feature());
  });
});

afterEach(cleanup);

describe('Local models switch in the agent update center', () => {
  it('turns off after confirmation and the Agents tile disappears', async () => {
    screenUnderTest();
    await waitFor(() => expect(localSwitch()?.getAttribute('aria-checked')).toBe('true'));
    expect(tile()).toBeTruthy();

    fireEvent.click(localSwitch()!);
    expect(writes()).toEqual([]);
    await answer('localModels.switch.offConfirm');

    await waitFor(() => expect(tile()).toBeNull());
    expect(writes()).toEqual([['/api/providers/local/settings', { enabled: false, consentVersion: '1' }]]);
    expect(localSwitch()?.getAttribute('aria-checked')).toBe('false');
  });

  it('sends nothing when the confirmation is cancelled', async () => {
    screenUnderTest();
    await waitFor(() => expect(localSwitch()).toBeTruthy());
    fireEvent.click(localSwitch()!);
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getAllByRole('button').find(
      (button) => button.textContent !== 'localModels.switch.offConfirm',
    )!);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(writes()).toEqual([]);
    expect(tile()).toBeTruthy();
  });

  it('asks for consent when turning on, then brings the tile back', async () => {
    server.enabled = false;
    screenUnderTest();
    await waitFor(() => expect(tile()).toBeNull());
    await waitFor(() => expect(localSwitch()).toBeTruthy());

    fireEvent.click(localSwitch()!);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('localModels.disclosure');
    expect(dialog.textContent).toContain('localModels.consent');
    expect(writes()).toEqual([]);
    await answer('localModels.switch.onConfirm');

    await waitFor(() => expect(tile()).toBeTruthy());
    expect(writes()).toEqual([['/api/providers/local/settings', { enabled: true, consentVersion: '1' }]]);
  });

  it('shows the failure and keeps the switch truthful when saving fails', async () => {
    server.writeFails = true;
    screenUnderTest();
    await waitFor(() => expect(localSwitch()).toBeTruthy());
    fireEvent.click(localSwitch()!);
    await answer('localModels.switch.offConfirm');
    expect(await screen.findByText('localModels.settingsFailed')).toBeTruthy();
    expect(localSwitch()?.getAttribute('aria-checked')).toBe('true');
    expect(tile()).toBeTruthy();
  });

  it('gives a non-manager no switch', async () => {
    server.canManage = false;
    server.enabled = false;
    screenUnderTest();
    await waitFor(() => expect(tile()).toBeNull());
    expect(localSwitch()).toBeNull();
  });

  it('keeps the tile and offers no switch when the status cannot be read', async () => {
    server.readFails = true;
    screenUnderTest();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/providers/local/settings', expect.anything()));
    expect(tile()).toBeTruthy();
    expect(localSwitch()).toBeNull();
  });

  it('still opens the panel from an explicit link while off', async () => {
    server.enabled = false;
    screenUnderTest({ initialLocalModels: true });
    await waitFor(() => expect(tile()).toBeNull());
    expect(screen.getByTestId('local-models-panel')).toBeTruthy();
  });
});
