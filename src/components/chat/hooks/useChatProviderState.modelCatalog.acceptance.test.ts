/**
 * B-2133 — one slow or hanging provider must not hold back the others' catalogs, a fallback list
 * is never offered as if it were live, and an account switch or a refresh always ends on the new list.
 *
 * The replies follow the server's contract: a read during a running probe joins it, an expired
 * list is served at once with `revalidating: true`, a valid degraded one with `revalidating: false`.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { authenticatedFetch } from '../../../utils/api';
import { announceProviderAccountChanged } from '../../provider-auth/providerAccountEvents';

import { useChatProviderState } from './useChatProviderState';

vi.mock('../../../utils/api', async (original) => ({
  ...(await original<typeof import('../../../utils/api')>()),
  authenticatedFetch: vi.fn(),
}));

const CACHE = { updatedAt: '2026-12-23T09:33:00Z', expiresAt: '2026-12-24T09:33:00Z', source: 'memory' };
const LIVE = {
  OPTIONS: [
    { value: 'auto', label: 'agy default' },
    { value: 'gemini-helium-high', label: 'Gemini Helium (High)' },
    { value: 'gemini-hydrogen-high', label: 'Gemini Hydrogen (High)' },
  ],
  DEFAULT: 'auto',
};
const OTHER = { OPTIONS: [{ value: 'other', label: 'Other' }], DEFAULT: 'other' };

const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) }) as never;
const providerOf = (url: string) => /providers\/([^/]+)\/models/.exec(url)?.[1] ?? '';
const agyLabels = (catalog: { antigravity?: { OPTIONS: { label: string }[] } }) =>
  (catalog.antigravity?.OPTIONS ?? []).map((option) => option.label);
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => { window.localStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); });

it('shows a provider as soon as it answers, while another one hangs', async () => {
  vi.mocked(authenticatedFetch).mockImplementation((url: string) => (
    providerOf(url) === 'codex'
      ? new Promise(() => {}) as never
      : Promise.resolve(reply({ models: providerOf(url) === 'antigravity' ? LIVE : OTHER, cache: CACHE, revalidating: false }))
  ));
  const { result } = renderHook(() => useChatProviderState({ selectedSession: null, selectedProject: null }));
  await tick(1_000);
  expect(agyLabels(result.current.providerModelCatalog)).toEqual(LIVE.OPTIONS.map((option) => option.label));
});

const AUGUST = {
  OPTIONS: [
    { value: 'auto', label: 'agy default' },
    { value: 'gemini-3.1-pro-high', label: 'gemini-3.1-pro-high' },
  ],
  DEFAULT: 'auto',
  degraded: true,
};
type Reply = { models: unknown; cache: typeof CACHE; revalidating: boolean };
const answer = (models: unknown, revalidating = false): Reply => ({ models, cache: CACHE, revalidating });
const degradedOther = (value: string) => ({ OPTIONS: [{ value, label: value }], DEFAULT: value, degraded: true });
const setup = () => renderHook(() => useChatProviderState({ selectedSession: null, selectedProject: null }));

/** Serves every provider; `handlers` replaces the plain live answer of the ones it names. */
function serve(handlers: Record<string, (url: string, call: number) => Promise<Reply | number>>) {
  const calls: Record<string, string[]> = {};
  vi.mocked(authenticatedFetch).mockImplementation(((url: string) => {
    const provider = providerOf(url);
    const seen = (calls[provider] ??= []);
    seen.push(url);
    const result = handlers[provider]?.(url, seen.length) ?? Promise.resolve(answer(OTHER));
    return result.then((data) => (typeof data === 'number'
      ? { ok: false, status: data, json: async () => ({ success: false }) }
      : reply(data)));
  }) as never);
  return calls;
}
const later = (ms: number, data: Reply | number) => new Promise<Reply | number>((resolve) => { setTimeout(() => resolve(data), ms); });
const switchAccount = (unit: string) => act(async () => { announceProviderAccountChanged(unit); });

it('offers only the default of a fallback Antigravity list, and says which reads failed', async () => {
  serve({
    antigravity: async () => answer(AUGUST),
    claude: async () => answer({ ...AUGUST, DEFAULT: 'default', OPTIONS: [{ value: 'default', label: 'Default' }, { value: 'sonnet', label: 'Sonnet' }] }),
    codex: async () => 500,
  });
  const { result } = setup();
  await tick(100);
  expect(result.current.providerModelStatus).toMatchObject({ antigravity: 'failed', claude: 'failed', codex: 'failed', opencode: 'ready' });
  expect(agyLabels(result.current.offeredModelCatalog)).toEqual(['agy default']);
  // The others keep their rows, Claude's aliases included; the full catalog stays for the engine guard.
  expect(result.current.offeredModelCatalog.claude?.OPTIONS.map((option) => option.value)).toEqual(['default', 'sonnet']);
  expect(result.current.offeredModelCatalog.codex?.OPTIONS.length).toBeGreaterThan(1);
  expect(agyLabels(result.current.providerModelCatalog)).toEqual(['agy default', 'gemini-3.1-pro-high']);
});

it('ends a hanging read as failed, and the refresh with it', async () => {
  serve({ codex: () => new Promise(() => {}) });
  const { result } = setup();
  await tick(1_000);
  act(() => { void result.current.hardRefreshProviderModels(); });
  expect(result.current.providerModelsRefreshing).toBe(true);
  await tick(31_000);
  expect(result.current.providerModelStatus.codex).toBe('failed');
  expect(result.current.providerModelsRefreshing).toBe(false);
  expect(result.current.providerModelsLoading).toBe(false);
});

it('is loading, not failed, while the server replaces an expired fallback list', async () => {
  serve({ antigravity: (_, call) => (call === 1 ? Promise.resolve(answer(AUGUST, true)) : later(1_700, answer(LIVE))) });
  const { result } = setup();
  await tick(500);
  expect(result.current.providerModelStatus.antigravity).toBe('loading');
  expect(agyLabels(result.current.offeredModelCatalog)).toEqual(['agy default']);
  await tick(5_000);
  expect(result.current.providerModelStatus.antigravity).toBe('ready');
  expect(agyLabels(result.current.offeredModelCatalog)).toHaveLength(3);
});

it('asks again at most twice when the read after an expired list fails', async () => {
  const calls = serve({ antigravity: async (_, call) => (call === 1 ? answer(AUGUST, true) : 502) });
  const { result } = setup();
  await tick(60_000);
  expect(calls.antigravity).toHaveLength(4);
  expect(result.current.providerModelStatus.antigravity).toBe('failed');
});

it('keeps the last good list of the same account when a later read fails', async () => {
  serve({ antigravity: async (_, call) => (call === 1 ? answer(LIVE) : answer(AUGUST)) });
  const { result } = setup();
  await tick(100);
  act(() => { void result.current.refreshProviderModels(); });
  await tick(100);
  expect(result.current.providerModelStatus.antigravity).toBe('failed');
  expect(agyLabels(result.current.offeredModelCatalog)).toHaveLength(3);
});

it('drops the old account\'s list at once and ignores its late answer', async () => {
  const NEW = { OPTIONS: [{ value: 'auto', label: 'agy default' }, { value: 'neon', label: 'Neon' }], DEFAULT: 'auto' };
  serve({
    antigravity: (_, call) => {
      if (call === 1) return Promise.resolve(answer(LIVE));
      return call === 2 ? later(5_000, answer(LIVE)) : later(2_000, answer(NEW));
    },
  });
  const { result } = setup();
  await tick(100);
  act(() => { void result.current.hardRefreshProviderModels(); });
  await switchAccount('gemini');
  expect(result.current.providerModelStatus.antigravity).toBe('loading');
  expect(agyLabels(result.current.offeredModelCatalog)).toEqual(['agy default']);
  await tick(2_100);
  expect(agyLabels(result.current.offeredModelCatalog)).toEqual(['agy default', 'Neon']);
  await tick(5_000);
  expect(agyLabels(result.current.offeredModelCatalog)).toEqual(['agy default', 'Neon']);
});

it('does not lose a hard refresh to an ordinary read begun after it', async () => {
  serve({ antigravity: (url) => (url.includes('bypassCache') ? later(3_000, answer(LIVE)) : Promise.resolve(answer(AUGUST))) });
  const { result } = setup();
  await tick(100);
  act(() => { void result.current.hardRefreshProviderModels(); });
  await tick(500);
  act(() => { void result.current.refreshProviderModels(); });
  await tick(4_000);
  expect(agyLabels(result.current.offeredModelCatalog)).toHaveLength(3);
});

it.each([
  ['antigravity', 'antigravity-model', 'gemini-hydrogen-high'],
  ['codex', 'codex-model', 'gpt-newer'],
  ['kimi', 'kimi-model', 'kimi-newer'],
])('keeps the saved %s model through a failed read, and uses it once the list is live', async (provider, key, saved) => {
  window.localStorage.setItem(key, saved);
  const live = { OPTIONS: [{ value: 'first', label: 'First' }, { value: saved, label: saved }], DEFAULT: 'first' };
  serve({ [provider]: async (_, call) => answer(call === 1 ? degradedOther('first') : live) });
  const { result } = setup();
  await tick(100);
  expect(window.localStorage.getItem(key)).toBe(saved);
  act(() => { void result.current.hardRefreshProviderModels(); });
  await tick(100);
  expect(window.localStorage.getItem(key)).toBe(saved);
  expect({ antigravity: result.current.antigravityModel, codex: result.current.codexModel, kimi: result.current.kimiModel }).toMatchObject({ [provider]: saved });
});

it('moves an Antigravity model the live list no longer has to the default', async () => {
  window.localStorage.setItem('antigravity-model', 'gemini-3.1-pro-high');
  serve({ antigravity: async () => answer(LIVE) });
  const { result } = setup();
  await tick(100);
  expect(result.current.antigravityModel).toBe('auto');
  expect(window.localStorage.getItem('antigravity-model')).toBe('auto');
});

it('saves an Antigravity default picked outside the new-chat picker under its own key', async () => {
  window.localStorage.setItem('opencode-model', 'other');
  serve({ antigravity: async () => answer(LIVE) });
  const { result } = setup();
  await tick(100);
  await act(async () => { await result.current.selectProviderModel('antigravity', 'gemini-helium-high', null); });
  expect(result.current.antigravityModel).toBe('gemini-helium-high');
  expect(window.localStorage.getItem('opencode-model')).toBe('other');
});
