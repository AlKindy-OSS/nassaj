/**
 * B-2133 — the composer's switcher never shows an old list as current: a list that failed or is
 * still loading says so, whichever of the lists on screen it is.
 */
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import enChat from '../../../../i18n/locales/en/chat.json';

import InlineModelSwitcher from './InlineModelSwitcher';

const keys = vi.hoisted(() => ({ statuses: {} as Record<string, boolean> }));
vi.mock('../../../provider-auth/hooks/useVendorKeyStatuses', () => ({
  useVendorKeyStatuses: () => ({ statuses: keys.statuses, loading: false, refresh: vi.fn() }),
}));
vi.mock('../../../provider-auth/hooks/useLinkMode', () => ({ useUnifiedKeysEnabled: () => false }));

const def = (...values: string[]) => ({ OPTIONS: values.map((value) => ({ value, label: value })), DEFAULT: values[0] });
const FULL = {
  antigravity: def('auto', 'gemini-august'), claude: def('default', 'sonnet'),
  glm: def('glm-5.2'), kimi: def('kimi-k2.6'), deepseek: def('deepseek-chat'),
};
const OFFERED = { ...FULL, antigravity: def('auto') };
type Props = ComponentProps<typeof InlineModelSwitcher>;

const i18n = i18next.createInstance();
beforeEach(async () => {
  keys.statuses = {};
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
  await i18n.use(initReactI18next).init({
    lng: 'en', fallbackLng: 'en', defaultNS: 'chat', resources: { en: { chat: enChat } }, interpolation: { escapeValue: false },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function open(over: Partial<Props> = {}) {
  const onRetryModels = vi.fn(async () => {});
  const props: Props = {
    provider: 'antigravity', currentModel: 'auto', catalog: FULL, offeredCatalog: OFFERED,
    onSelect: async () => ({ scope: 'default', model: 'auto' }), onRetryModels, ...over,
  };
  render(<I18nextProvider i18n={i18n}><InlineModelSwitcher {...props} /></I18nextProvider>);
  fireEvent.click(screen.getByRole('button', { name: /Switch model/ }));
  return { onRetryModels };
}
const rows = () => screen.queryAllByRole('option').map((row) => row.textContent);
const notices = () => screen.queryAllByTestId('models-failed');
const choiceOf = (models: unknown) => ({
  shown: true, models, modelsProvider: 'antigravity', retryModels: vi.fn(async () => {}), view: null, dismiss: () => {}, openRequest: 0,
  settings: { tab: 'vendors' },
}) as unknown as Props['credentialChoice'];

it('offers only the default of a failed Antigravity list, says so and retries it', async () => {
  const { onRetryModels } = open({ modelStatus: { antigravity: 'failed' } });
  expect(rows()).toEqual(['auto']);
  expect(notices()).toHaveLength(1);
  expect(notices()[0].textContent).toContain('Only the default model is offered');
  await act(async () => { fireEvent.click(within(notices()[0]).getByRole('button')); });
  expect(onRetryModels).toHaveBeenCalledExactlyOnceWith('antigravity');
});

it('treats a fallback list of the account in use the same way', () => {
  open({ credentialChoice: choiceOf({ ...FULL.antigravity, degraded: true }) });
  expect(rows()).toEqual(['auto']);
  expect(notices()).toHaveLength(1);
});

it('says of every engine with rows on screen that its list failed, also when Claude\'s is live', async () => {
  keys.statuses = { glm: true, kimi: true, deepseek: false };
  const { onRetryModels } = open({
    provider: 'claude', currentModel: 'default', modelStatus: { claude: 'ready', glm: 'failed', kimi: 'failed', deepseek: 'failed' },
  });
  expect(rows()).toEqual(expect.arrayContaining(['glm-5.2', 'kimi-k2.6']));
  expect(rows()).not.toContain('deepseek-chat');
  const texts = notices().map((notice) => notice.textContent ?? '');
  expect(texts).toHaveLength(2);
  expect(texts.some((text) => /GLM.*may be out of date/.test(text))).toBe(true);
  const glm = notices().find((notice) => notice.textContent?.includes('GLM'))!;
  await act(async () => { fireEvent.click(within(glm).getByRole('button')); });
  expect(onRetryModels).toHaveBeenCalledExactlyOnceWith('glm');
});

it('says that a list is loading, and opens even before it has a row', () => {
  open({ modelStatus: { antigravity: 'loading' } });
  expect(rows()).toEqual(['auto']);
  expect(screen.getByText('Loading models…')).toBeTruthy();
  cleanup();
  open({ provider: 'codex', currentModel: 'gpt', offeredCatalog: {}, modelStatus: { codex: 'loading' } });
  expect(screen.getByText('Loading models…')).toBeTruthy();
  expect(screen.queryByText('No models available')).toBeNull();
});

it('says nothing about a live list', () => {
  open({ modelStatus: { antigravity: 'ready' } });
  expect(notices()).toHaveLength(0);
  expect(screen.queryByText('Loading models…')).toBeNull();
});

it('keeps the notice and its button out of the list of choices', () => {
  open({ modelStatus: { antigravity: 'failed' } });
  expect(notices()[0].closest('[role="listbox"]')).toBeNull();
  expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
});

it('reads the models again once per open, keeping the rows and the focus', () => {
  const first = vi.fn(() => new Promise<void>(() => {}));
  const later = vi.fn(async () => {});
  const switcher = (over: Partial<Props>) => (
    <I18nextProvider i18n={i18n}>
      <InlineModelSwitcher
        provider="antigravity" currentModel="auto" catalog={FULL} modelStatus={{ antigravity: 'ready' }}
        onSelect={async () => ({ scope: 'default', model: 'auto' })} {...over}
      />
    </I18nextProvider>
  );
  const { rerender } = render(switcher({ onRefreshModels: first }));
  const trigger = screen.getByRole('button', { name: /Switch model/ });
  expect(first).not.toHaveBeenCalled();

  trigger.focus();
  fireEvent.click(trigger);
  expect(first).toHaveBeenCalledExactlyOnceWith();
  expect(rows()).toEqual(['auto', 'gemini-august']);
  expect(document.activeElement).toBe(trigger);

  rerender(switcher({ onRefreshModels: later, modelStatus: { antigravity: 'loading' } }));
  expect(first).toHaveBeenCalledTimes(1);
  expect(later).not.toHaveBeenCalled();
  expect(rows()).toEqual(['auto', 'gemini-august']);

  fireEvent.click(trigger);
  expect(later).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  expect(later).toHaveBeenCalledTimes(1);
});

it('also reads them when a notice opens it', () => {
  const onRefreshModels = vi.fn(async () => {});
  const switcher = (openRequest: number) => (
    <I18nextProvider i18n={i18n}>
      <InlineModelSwitcher
        provider="antigravity" currentModel="auto" catalog={FULL} onRefreshModels={onRefreshModels}
        onSelect={async () => ({ scope: 'default', model: 'auto' })}
        credentialChoice={{ ...choiceOf(null), openRequest } as Props['credentialChoice']}
      />
    </I18nextProvider>
  );
  const { rerender } = render(switcher(0));
  expect(onRefreshModels).not.toHaveBeenCalled();
  rerender(switcher(1));
  expect(onRefreshModels).toHaveBeenCalledTimes(1);
});
