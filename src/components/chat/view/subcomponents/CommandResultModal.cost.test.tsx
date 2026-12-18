import { cleanup, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import ar from '../../../../i18n/locales/ar/chat.json';
import en from '../../../../i18n/locales/en/chat.json';
import type { CostCommandData } from '../../hooks/useChatComposerState';

import CommandResultModal from './CommandResultModal';

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { chat: en }, ar: { chat: ar } } });
});
afterEach(cleanup);

function show(data: CostCommandData) {
  render(<I18nextProvider i18n={i18n}>
    <CommandResultModal payload={{ kind: 'cost', data: { provider: 'codex', ...data } }}
      onClose={vi.fn()} providerModelCatalog={{}} providerModelCacheCatalog={{}}
      providerModelsRefreshing={false} providerModelsFallbackProviders={[]}
      onHardRefreshProviderModels={vi.fn()} currentSessionId="test" onSelectProviderModel={vi.fn()} />
  </I18nextProvider>);
}

describe('Codex /cost', () => {
  it('shows totals and last request separately with explicit zero and missing counts', () => {
    show({ sessionUsage: { input: 150, output: 0, total: 150 }, lastRequestUsage: { input: 24, output: null, total: null } });
    const session = within(screen.getByRole('row', { name: /Session total/ }));
    expect(session.getByText('0')).toBeTruthy();
    expect(session.getAllByText('150')).toHaveLength(2);
    const last = within(screen.getByRole('row', { name: /Last request/ }));
    expect(last.getByText('24')).toBeTruthy();
    expect(last.getAllByText('Unavailable')).toHaveLength(2);
  });

  it.each([{}, { tokenUsage: { used: 987 } }, { sessionUsage: null, lastRequestUsage: null }])(
    'does not invent missing totals or guess the scope of legacy data %j', data => {
      show(data);
      expect(screen.queryByText('0')).toBeNull();
      expect(screen.queryByText('987')).toBeNull();
      expect(screen.getAllByText('Unavailable')).toHaveLength(2);
    });

  it('labels an isolated last request in Arabic without promoting it to a session total', async () => {
    await i18n.changeLanguage('ar');
    try {
      show({ lastRequestUsage: { input: 6, output: 5, total: 11 } });
      expect(within(screen.getByRole('row', { name: /إجمالي الجلسة/ })).getByText('غير متاح')).toBeTruthy();
      expect(within(screen.getByRole('row', { name: /آخر طلب/ })).getByText('11')).toBeTruthy();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('keeps the non-Codex view', () => {
    show({ provider: 'claude', tokenUsage: { used: 123 } });
    expect(screen.getByText('123')).toBeTruthy();
    expect(screen.queryByText('Last request')).toBeNull();
  });
});
