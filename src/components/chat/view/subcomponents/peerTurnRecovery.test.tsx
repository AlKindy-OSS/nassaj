/** B-2321: what a sender sees when a peer reply times out and when reloading a missed steer. */
import { cleanup, render } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, expect, it, vi } from 'vitest';

import ar from '../../../../i18n/locales/ar/chat.json';
import en from '../../../../i18n/locales/en/chat.json';
import { computeMerged, type NormalizedMessage } from '../../../../stores/useSessionStore';
import { normalizedToChatMessages } from '../../hooks/useChatMessages';

import MessageComponent from './MessageComponent';

vi.mock('../../../auth/context/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), useAuth: () => ({ user: { id: 2 } }),
}));
vi.mock('../../../../hooks/useServerActionCatalog', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useServerActionCatalog: () => ({ catalog: [], liveStatusOf: () => null }),
}));

afterEach(cleanup);

const base = { sessionId: 's', timestamp: '2027-01-01T10:00:00.000Z' };

async function display(language: 'ar' | 'en', rows: NormalizedMessage[]) {
  const i18n = i18next.createInstance();
  await i18n.use(initReactI18next).init({ lng: language, defaultNS: 'chat', resources: { ar: { chat: ar }, en: { chat: en } } });
  const messages = normalizedToChatMessages(rows);
  expect(messages).toHaveLength(1);
  const [message] = messages;
  const { container } = render(<I18nextProvider i18n={i18n}>
    <MessageComponent message={message} prevMessage={null} createDiff={() => []} provider={rows[0].provider} />
  </I18nextProvider>);
  return { message, container };
}

it.each([
  ['ar', 'rtl', 'انتهت المهلة المحددة لهذا الرد الذي بدأته جلسة أخرى.'],
  ['en', 'ltr', 'The reply started by another session reached its time limit.'],
] as const)('shows the time limit in %s in the direction of the translation', async (language, dir, text) => {
  const { container } = await display(language, [{
    ...base, id: 'notice', provider: 'claude', kind: 'notice', noticeCode: 'peer_time_limit',
    noticeReason: 'wall_clock_cap', content: 'This reply was started by another session and reached its time limit.',
  }]);
  const line = container.querySelector('[data-chat-notice]');
  expect(line?.textContent).toBe(text);
  expect(line?.querySelector('[dir]')?.getAttribute('dir')).toBe(dir);
});

for (const provider of ['claude', 'codex'] as const) {
  it.each(['rejected', 'unconfirmed'] as const)(provider + ' reload shows one %s steer even if the queue replays it', async deliveryStatus => {
    const row: NormalizedMessage = {
      ...base, id: 'steer-recovery-c1', provider, kind: 'text', role: 'user', userId: 2, content: 'راجع التقرير',
      queuedAt: base.timestamp, injected: true, steerClientMsgId: 'c1', deliveryStatus,
      steerFiles: [{ name: 'report.pdf', size: 64 }],
    };
    const merged = computeMerged([row], [{ ...row, id: 'local_live', deliveryStatus: 'queued' }]);
    const { message, container } = await display('ar', merged);
    expect(message).toMatchObject({ injected: true, steerClientMsgId: 'c1', deliveryStatus });
    const bubble = container.querySelector('[data-steer-injected="true"]');
    expect(bubble?.textContent).toContain(row.content);
    expect(bubble?.textContent).toContain(ar.steer.status[deliveryStatus]);
    expect(bubble?.querySelector('[data-steer-files]')?.textContent).toContain('report.pdf');
  });
}
