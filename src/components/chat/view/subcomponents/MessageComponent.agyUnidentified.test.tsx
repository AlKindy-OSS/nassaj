/**
 * B-2183: a new Antigravity chat whose conversation could not be identified still answered. The member
 * reads why it cannot go on, in his language, as a quiet line that "Hide errors" keeps.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { ComponentProps } from 'react';
import { cleanup, render } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedMessage } from '../../../../stores/useSessionStore';
import { normalizedToChatMessages } from '../../hooks/useChatMessages';

import { getHiddenErrorIndexes } from './hideErrors';
import MessageComponent from './MessageComponent';

vi.mock('../../../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('../../../auth/context/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), useAuth: () => ({ user: null }),
}));
vi.mock('../../../auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), useAuth: () => ({ user: null }),
}));
vi.mock('../../../../hooks/useServerActionCatalog', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useServerActionCatalog: () => ({ catalog: [], runAction: async () => ({ status: 'error', code: 'not_initialized' }), liveStatusOf: () => null }),
}));

const LOCALES = path.resolve(__dirname, '../../../../i18n/locales');
const locales = readdirSync(LOCALES);
const common = (locale: string) => JSON.parse(readFileSync(path.join(LOCALES, locale, 'common.json'), 'utf8'));
const own = (locale: string): string => common(locale).chatNotice.agyConversationUnidentified;

const [chat] = normalizedToChatMessages([{
  id: 'n1', sessionId: 's', timestamp: '2026-12-23T10:00:00.000Z', provider: 'antigravity',
  kind: 'notice', noticeCode: 'agy_conversation_unidentified', noticeLevel: 'warning', content: 'server text',
} as unknown as NormalizedMessage]);

/** The row as a member with this language sees it. */
async function show(locale: string) {
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({
    lng: locale, defaultNS: 'common', resources: { [locale]: { common: common(locale), chat: {} } }, interpolation: { escapeValue: false },
  });
  const props = { prevMessage: null, createDiff: () => [], provider: 'antigravity', message: chat } as unknown as ComponentProps<typeof MessageComponent>;
  return render(<I18nextProvider i18n={i18n}><MessageComponent {...props} /></I18nextProvider>).container;
}

afterEach(cleanup);

describe('a chat whose Antigravity conversation could not be identified', () => {
  it.each(locales)('%s: the member reads the reason in his language, not as an error', async (locale) => {
    const row = await show(locale);
    expect(row.querySelector('[data-chat-notice]')?.textContent).toBe(own(locale));
    expect(row.querySelector('.chat-message.error')).toBeNull();
    expect(own(locale)).toContain('Antigravity');
    if (locale !== 'en') expect(own(locale)).not.toBe(own('en'));
  });

  it('covers twelve locales and stays with "Hide errors" on', () => {
    expect(locales).toHaveLength(12);
    expect(getHiddenErrorIndexes([chat], true).size).toBe(0);
  });
});
