/**
 * B-2322: a reply another session started ended at its spend limit after a person joined it. The
 * viewer reads one line in his language, with the limit that applied and what to do next, laid out
 * in the direction of the text he reads (never of the server's English one).
 *
 * RUNNER: vitest.
 */
import { cleanup, render } from '@testing-library/react';
import i18next from 'i18next';
import type { ComponentProps } from 'react';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, expect, it, vi } from 'vitest';

import ar from '../../../../i18n/locales/ar/chat.json';
import en from '../../../../i18n/locales/en/chat.json';
import type { NormalizedMessage } from '../../../../stores/useSessionStore';
import { normalizedToChatMessages } from '../../hooks/useChatMessages';

import MessageComponent from './MessageComponent';

vi.mock('../../../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('../../../auth/context/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), useAuth: () => ({ user: null }) }));
vi.mock('../../../auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), useAuth: () => ({ user: null }) }));
vi.mock('../../../../hooks/useServerActionCatalog', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useServerActionCatalog: () => ({ catalog: [], runAction: async () => ({ status: 'error', code: 'not_initialized' }), liveStatusOf: () => null }),
}));

afterEach(cleanup);

const SERVER_TEXT = 'This reply was started by another session and reached its spend limit of $2.50, so it ended.';
const SPEND = { noticeCode: 'peer_spend_limit', content: SERVER_TEXT };

/** The notice as the server sends it, through the same path as every live row; what the viewer gets of it. */
async function shown(language: 'ar' | 'en', fields: Record<string, unknown>) {
  const i18n = i18next.createInstance();
  await i18n.use(initReactI18next).init({ lng: language, fallbackLng: 'en', defaultNS: 'chat',
    resources: { ar: { chat: ar }, en: { chat: en } }, interpolation: { escapeValue: false } });
  const [message] = normalizedToChatMessages([{ id: 'n1', sessionId: 's', provider: 'claude', kind: 'notice',
    timestamp: '2027-01-01T10:00:00.000Z', ...fields } as unknown as NormalizedMessage]);
  const { container } = render(<I18nextProvider i18n={i18n}>
    <MessageComponent {...({ prevMessage: null, createDiff: () => [], provider: 'claude', message } as unknown as ComponentProps<typeof MessageComponent>)} />
  </I18nextProvider>);
  const line = container.querySelector('[data-chat-notice]')!;
  const result = { raw: line.textContent ?? '', dir: line.querySelector('[dir]')?.getAttribute('dir') };
  cleanup();
  return { ...result, text: result.raw.replace(/[\u200e\u200f\u061c\u2068\u2069]/gu, '').replace(/\u00a0/gu, ' ') };
}

it('says in English what happened, the limit that applied, and how to go on, left to right', async () => {
  const { text, dir } = await shown('en', { ...SPEND, spendLimitUsd: 2.5 });
  expect(text).toBe('This reply was started by another session and reached its spend limit of $2.50, so it ended. '
    + 'Send a message, for example “continue”, to go on without that limit. If your last message went unanswered, send it again.');
  expect(dir).toBe('ltr');
});

it('يقول بالعربية ما حدث والحدّ المطبَّق وكيف يكمل، من اليمين إلى اليسار', async () => {
  const { text, dir } = await shown('ar', { ...SPEND, spendLimitUsd: 7 });
  expect(text).toBe('هذا الرد بدأته جلسة أخرى، وقد بلغ حدّ الإنفاق الخاص به (7.00 US$) فانتهى. '
    + 'أرسل رسالة، مثل «تابع»، لمواصلة العمل دون هذا الحدّ. وإن لم تلقَ رسالتك الأخيرة ردّاً فأرسلها مرة أخرى.');
  expect(dir).toBe('rtl');
});

it('isolates the amount, so it cannot move the words around it', async () => {
  for (const language of ['ar', 'en'] as const) {
    expect((await shown(language, { ...SPEND, spendLimitUsd: 2.5 })).raw).toMatch(/\u2068[^\u2069]*2\.50[^\u2069]*\u2069/u);
  }
});

it('adds that background work was stopped, only when there was some', async () => {
  const stopped = { ...SPEND, spendLimitUsd: 5, noticeReason: 'background_stopped' };
  expect((await shown('en', stopped)).text).toMatch(/send it again\. Background work this reply had started was stopped too\.$/u);
  expect((await shown('ar', stopped)).text).toMatch(/مرة أخرى\. وتوقّف أيضاً ما بدأه هذا الرد من عمل في الخلفية\.$/u);
});

it('without a readable limit it shows the server text rather than a wrong number', async () => {
  expect(await shown('ar', SPEND)).toMatchObject({ text: SERVER_TEXT, dir: 'ltr' });
});

it('every other notice reads in the direction of what is shown: its translation, or the server text as sent', async () => {
  const translated = [
    { noticeCode: 'scheduled_wakeup', content: 'Scheduled wake-up' },
    { noticeCode: 'scheduled_wakeup_closed', noticeReason: 'expired', content: 'The scheduled wake-up did not fire in time.' },
    { noticeCode: 'background_hold_closed', noticeReason: 'drain_proven_idle', content: 'The wait for background tasks ended.' },
    { noticeCode: 'shared_write_link_replaced', content: 'This turn was saved to a private copy.' },
    { noticeCode: 'redaction_hook_drift', noticeReason: 'codex_transport', content: 'Secret redaction is not supported.' },
  ];
  for (const fields of translated) {
    expect([fields.noticeCode, (await shown('ar', fields)).dir, (await shown('en', fields)).dir]).toEqual([fields.noticeCode, 'rtl', 'ltr']);
  }
  const asSent = [['أُوقفت الجولة. العمليات المُوقفة: sleep (4321).', 'rtl'], ['Turn stopped. Processes stopped: sleep (4321).', 'ltr']];
  for (const [content, dir] of asSent) {
    for (const language of ['ar', 'en'] as const) expect((await shown(language, { content })).dir).toBe(dir);
  }
});
