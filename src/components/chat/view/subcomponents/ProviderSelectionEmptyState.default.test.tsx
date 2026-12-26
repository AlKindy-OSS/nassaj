import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { __resetHarnessAvailabilityStore, applyHarnessAvailabilityResponse, getHarnessAvailabilitySnapshot, refreshHarnessAvailability } from '../../../../stores/harnessAvailabilityStore';
import { disabledOf } from '../../../harness-choice/harnessChoice';
import HarnessAvailabilitySection from '../../../settings/view/tabs/HarnessAvailabilitySection';
import ProviderSelectionEmptyState from './ProviderSelectionEmptyState';

const api = vi.hoisted(() => ({ fetch: vi.fn(), role: 'owner' }));
vi.mock("../../../../contexts/ThemeContext", () => ({ useTheme: () => ({}) }));
vi.mock('../../../../utils/api', () => ({ authenticatedFetch: api.fetch }));
vi.mock('../../../auth', () => ({ useOptionalAuth: () => ({ user: { role: api.role } }), useAuth: () => ({ user: { role: api.role } }) }));
vi.mock('react-i18next', () => ({
  Trans: () => null,
  useTranslation: () => ({ t: (key: string, opts?: {name?: string}) => opts?.name ? key + opts.name : key }),
}));
vi.mock('../../../../contexts/PaletteOpsContext', () => ({ usePaletteOps: () => ({}) }));
vi.mock('../../../provider-auth/hooks/useLinkMode', () => ({ useUnifiedKeysEnabled: () => false }));
vi.mock('../../../provider-auth/hooks/useVendorKeyStatuses', () => ({
  useVendorKeyStatuses: () => ({ statuses: {}, refresh: vi.fn() }),
}));
vi.mock('../../../../hooks/useFavoriteModels', () => ({ useFavoriteModels: () => ({ favorites: [] }) }));
vi.mock('../../hooks/useAntigravityActiveModel', () => ({ useAntigravityActiveModel: () => ({}) }));
vi.mock('../../hooks/useNewChatLocalBlocks', () => ({
  useNewChatLocalBlocks: () => ({ overlays: { claude: [] }, blocks: { claude: [], codex: [] } }),
}));

afterEach(() => {
  cleanup();
  __resetHarnessAvailabilityStore();
  vi.unstubAllGlobals();
  api.role = 'owner';
});

function openPicker(status = 200) {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const enabled = ['claude', 'codex'];
  const writes: unknown[] = [];
  api.fetch.mockImplementation(async (_, init) => {
    const change = init?.body && JSON.parse(init.body);
    if (change) writes.push(change);
    return {
      ok: !change || status === 200, status: change ? status : 200,
      json: async () => ({ enabled, default: change?.defaultHarness ?? 'claude', revision: 3 + writes.length }),
    };
  });
  const select = vi.fn();
  const catalog = { OPTIONS: [{ value: 'a', label: 'A' }], DEFAULT: 'a' };
  const ready = { installed: true, authenticated: true };
  const props = {
    provider: 'claude', claudeModel: 'a', codexModel: 'a', setProvider: select,
    providerModelCatalog: { claude: catalog, codex: catalog },
    providerAuthStatus: { claude: ready, codex: ready },
    onRefreshProviderModels: vi.fn(), onHardRefreshProviderModels: vi.fn(), onRefreshAuthStatus: vi.fn(),
  } as unknown as React.ComponentProps<typeof ProviderSelectionEmptyState>;
  render(<><HarnessAvailabilitySection /><ProviderSelectionEmptyState {...props} /></>);
  fireEvent.click(screen.getByRole('button', { name: /Claude.*A/ }));
  return { writes, select, enabled };
}

it('changes the new-chat default from either surface without selecting a model or expanding the group', async () => {
  const { writes, select, enabled } = openPicker();
  const settings = screen.getByLabelText('harnessAvailability.defaultLabel') as HTMLSelectElement;
  const action = await screen.findByLabelText('providerSelection.setDefaultLabelCodex');
  const disclosure = screen.getByRole('button', { name: /Codex$/, expanded: false });
  const expanded = disclosure.getAttribute('aria-expanded');
  fireEvent.click(action);
  await waitFor(() => expect(settings.value).toBe('codex'));
  expect(writes).toEqual([{ disabled: disabledOf(enabled), defaultHarness: 'codex', revision: 3 }]);
  expect(disclosure.getAttribute('aria-expanded')).toBe(expanded);
  expect(select).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.change(settings, { target: { value: 'claude' } });
  expect(await screen.findByLabelText('providerSelection.setDefaultLabelCodex')).toBeTruthy();
});

it('keeps the saved default and reports failed changes', async () => {
  const { writes } = openPicker(403);
  const action = await screen.findByLabelText('providerSelection.setDefaultLabelCodex');
  fireEvent.keyDown(action, { key: 'Enter' });
  fireEvent.click(action);
  expect(await screen.findByText('harnessAvailability.errors.forbidden')).toBeTruthy();
  expect(screen.getByLabelText('providerSelection.defaultLabelAnthropic').getAttribute('aria-pressed')).toBe('true');
  expect(writes).toHaveLength(1);
});

it('B-2111: the refresh button reads the harness availability again after a failed read', async () => {
  openPicker();
  await screen.findByLabelText('providerSelection.setDefaultLabelCodex');
  api.fetch.mockImplementationOnce(async () => { throw new Error('offline'); });
  await act(async () => { await refreshHarnessAvailability(); });
  expect(screen.getByRole('dialog').textContent).toContain('harnessAvailability.errors.readFailed');
  fireEvent.click(screen.getByRole('button', { name: 'providerSelection.refresh.button' }));
  expect(await screen.findByLabelText('providerSelection.setDefaultLabelCodex')).toBeTruthy();
  expect(screen.getByRole('dialog').textContent).not.toContain('harnessAvailability.errors.readFailed');
});

it('does not expose the server default action to admins', async () => {
  api.role = 'admin';
  openPicker();
  expect(await screen.findByRole('button', { name: /Codex$/, expanded: false })).toBeTruthy();
  expect(screen.queryByLabelText('providerSelection.setDefaultLabelCodex')).toBeNull();
});

it('keeps both surfaces and the reload cache on the saved default when the opening GET resolves late', async () => {
  const initial = { enabled: ['claude', 'codex'], default: 'claude', revision: 3 };
  applyHarnessAvailabilityResponse(initial);
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  api.fetch.mockImplementationOnce(async () => {
    await delayed;
    return { ok: true, json: async () => initial };
  });
  openPicker();
  const pending = refreshHarnessAvailability();
  const settings = screen.getByLabelText('harnessAvailability.defaultLabel') as HTMLSelectElement;
  fireEvent.click(screen.getByLabelText('providerSelection.setDefaultLabelCodex'));
  await waitFor(() => expect(settings.value).toBe('codex'));
  await act(async () => { release(); await pending; });
  expect(settings.value).toBe('codex');
  expect(screen.getByLabelText('providerSelection.defaultLabelCodex').getAttribute('aria-pressed')).toBe('true');
  cleanup();
  __resetHarnessAvailabilityStore({ keepCache: true });
  expect(getHarnessAvailabilitySnapshot()).toMatchObject({ default: 'codex', revision: 4, source: 'cached' });
});
