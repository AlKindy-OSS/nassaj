/**
 * B-2133 — what a member sees and can press when a provider's model list did not load: the new-chat
 * picker, the /models panel, and the account switches that make the open chat read again.
 */
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import arChat from '../../i18n/locales/ar/chat.json';
import enChat from '../../i18n/locales/en/chat.json';
import { api } from '../../utils/api';
import CommandResultModal from '../chat/view/subcomponents/CommandResultModal';
import { COLLAPSE_STORAGE_KEY } from '../chat/view/subcomponents/providerGroupCollapse';
import ProviderSelectionEmptyState from '../chat/view/subcomponents/ProviderSelectionEmptyState';
import { useCredentialGrants } from '../settings/hooks/useCredentialGrants';
import AgyConnectionSection from '../settings/view/tabs/agents-settings/sections/content/AgyConnectionSection';
import ClaudeConnectionSection from '../settings/view/tabs/agents-settings/sections/content/ClaudeConnectionSection';

import { onProviderAccountChanged, type ProviderAccountChange } from './providerAccountEvents';

const state = vi.hoisted(() => ({ favorites: [] as string[], onAgyExit: null as null | (() => void), onClaudeExit: null as null | ((exitCode: number) => void) }));
vi.mock('./hooks/useVendorKeyStatuses', () => ({
  useVendorKeyStatuses: () => ({ statuses: { glm: true }, loading: false, refresh: async () => {} }),
}));
vi.mock('../../hooks/useFavoriteModels', () => ({
  useFavoriteModels: () => ({ favorites: state.favorites, handleToggleFavorite: vi.fn(), isLoading: false }),
}));
vi.mock('../chat/hooks/useAntigravityActiveModel', () => ({ useAntigravityActiveModel: () => ({}) }));
vi.mock('../../contexts/PaletteOpsContext', () => ({ usePaletteOps: () => ({ openSettings: vi.fn() }) }));
vi.mock('../llm-logo-provider/SessionProviderLogo', () => ({ default: () => null }));
vi.mock('../settings/view/tabs/agents-settings/sections/content/AccountContent', () => ({ default: () => null }));
vi.mock('../settings/view/tabs/agents-settings/sections/content/AgySetupModal', () => ({
  default: ({ onComplete }: { onComplete: () => void }) => { state.onAgyExit = onComplete; return null; },
}));

vi.mock('./view/ProviderLoginModal', () => ({
  default: ({ onComplete }: { onComplete: (exitCode: number) => void }) => { state.onClaudeExit = onComplete; return null; },
}));

const def = (...values: string[]) => ({ OPTIONS: values.map((value) => ({ value, label: value })), DEFAULT: values[0] });
const FULL = { antigravity: def('auto', 'gemini-august'), codex: def('gpt-a', 'gpt-b'), claude: def('default'), glm: def('glm-5.2') };
const OFFERED = { ...FULL, antigravity: def('auto') };
const ready = { installed: true, authenticated: true };
type Props = ComponentProps<typeof ProviderSelectionEmptyState>;

const i18n = i18next.createInstance();
beforeEach(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en', fallbackLng: 'en', ns: ['chat', 'settings'], defaultNS: 'chat',
    resources: { en: { chat: enChat, settings: {} }, ar: { chat: arChat, settings: {} } }, interpolation: { escapeValue: false },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  window.localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify({ antigravity: false, codex: false, claude: false }));
  Element.prototype.scrollIntoView = () => {};
  state.favorites = [];
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function openPicker(over: Partial<Props> = {}) {
  const props = {
    provider: 'antigravity', antigravityModel: 'auto', codexModel: 'gpt-a', claudeModel: 'default',
    setProvider: vi.fn(), setEngineProvider: vi.fn(), setAntigravityModel: vi.fn(), textareaRef: { current: null },
    providerModelCatalog: FULL, offeredModelCatalog: OFFERED,
    providerModelStatus: { antigravity: 'failed', codex: 'ready', claude: 'ready', glm: 'ready' },
    providerAuthStatus: { antigravity: ready, codex: ready, claude: ready },
    onRefreshProviderModels: async () => {}, onRefreshAuthStatus: async () => {}, onHardRefreshProviderModels: vi.fn(),
    onRetryProviderModels: vi.fn(async () => {}), ...over,
  } as unknown as Props;
  render(<I18nextProvider i18n={i18n}><ProviderSelectionEmptyState {...props} /></I18nextProvider>);
  fireEvent.click(screen.getAllByRole('button').find((node) => node.getAttribute('aria-haspopup') === 'dialog') ?? screen.getAllByRole('button')[0]);
  return props;
}
const rowLabels = () => screen.getAllByRole('option').map((row) => row.textContent ?? '');

it('offers no fallback row, says so, and retries that provider alone', async () => {
  state.favorites = ['antigravity:gemini-august'];
  const { onRetryProviderModels } = openPicker();
  expect(rowLabels().some((text) => text.includes('gemini-august'))).toBe(false);
  expect(rowLabels().some((text) => text.includes('gpt-b'))).toBe(true);
  expect(screen.getByRole('status').textContent).toContain('Antigravity');
  const notice = screen.getByTestId('models-failed');
  expect(notice.textContent).toContain('Only the default model is offered');
  fireEvent.click(within(notice).getByRole('button'));
  expect(onRetryProviderModels).toHaveBeenCalledExactlyOnceWith('antigravity');
  await waitFor(() => expect(within(notice).getByRole('button').textContent).toBe('Try again'));
});

it('names the engine whose list failed under the Claude group, and keeps its rows', () => {
  openPicker({ providerModelStatus: { antigravity: 'ready', glm: 'failed' } });
  expect(screen.getByTestId('models-failed').textContent).toMatch(/GLM.*may be out of date/);
  expect(rowLabels().some((text) => text.includes('glm-5.2'))).toBe(true);
});

it('says the failure in Arabic', async () => {
  await i18n.changeLanguage('ar');
  openPicker();
  expect(within(screen.getByTestId('models-failed')).getByText(/تعذّر تحميل قائمة نماذج/)).toBeTruthy();
});

it('goes through with a refresh pressed while the refresh of the opened dialog is pending', async () => {
  const { onHardRefreshProviderModels } = openPicker({ onRefreshProviderModels: () => new Promise(() => {}) });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh models and auth status' }));
  await act(async () => {});
  expect(onHardRefreshProviderModels).toHaveBeenCalledTimes(1);
});

it('offers the same reduced list, notice and retry in the /models panel', () => {
  const retry = vi.fn(async () => {});
  render(
    <I18nextProvider i18n={i18n}>
      <CommandResultModal
        payload={{ kind: 'models', data: { current: { provider: 'antigravity', providerLabel: 'Antigravity', model: 'auto' }, availableModels: ['auto', 'gemini-august'] } }}
        onClose={() => {}} providerModelCatalog={FULL} offeredModelCatalog={OFFERED} providerModelCacheCatalog={{}}
        providerModelStatus={{ antigravity: 'failed' }} onRetryProviderModels={retry} providerModelsRefreshing={false}
        onHardRefreshProviderModels={() => {}} currentSessionId={null} onSelectProviderModel={vi.fn()}
      />
    </I18nextProvider>,
  );
  expect(screen.queryByText('gemini-august')).toBeNull();
  fireEvent.click(within(screen.getByTestId('models-failed')).getByRole('button'));
  expect(retry).toHaveBeenCalledExactlyOnceWith('antigravity');
});

function heard(): ProviderAccountChange[] {
  const changes: ProviderAccountChange[] = [];
  onProviderAccountChanged((change) => changes.push(change));
  return changes;
}

it('announces a credential switch once the server saved it, and not a refused one', async () => {
  const changes = heard();
  const use = vi.spyOn(api.credentialGrants, 'use').mockResolvedValue(new Response('{"error":"no"}', { status: 404 }));
  const { result } = renderHook(() => useCredentialGrants(false));
  await act(async () => { await result.current.selectGrant('gemini', 1); });
  expect(changes).toEqual([]);
  use.mockResolvedValue(new Response('{"data":{}}', { status: 200 }));
  await act(async () => { await result.current.selectGrant('gemini', 1); });
  expect(changes).toEqual([{ provider: 'antigravity', bypassCache: false }]);
});

it('reads the Antigravity models past the cache after a sign-in in its terminal', async () => {
  vi.spyOn(api.user, 'agyConnection').mockResolvedValue(new Response('{"connected":true}'));
  const changes = heard();
  render(<AgyConnectionSection authStatus={{} as never} onLogin={() => {}} />);
  await act(async () => { state.onAgyExit?.(); });
  expect(changes).toEqual([{ provider: 'antigravity', bypassCache: true }]);
});

it('does the same after a Claude sign-in', async () => {
  vi.spyOn(api.user, 'claudeConnection').mockImplementation(async () => new Response('{"connected":true}'));
  const changes = heard();
  render(<ClaudeConnectionSection authStatus={{} as never} onLogin={() => {}} />);
  await act(async () => { state.onClaudeExit?.(0); });
  expect(changes).toEqual([{ provider: 'claude', bypassCache: true }]);
});
