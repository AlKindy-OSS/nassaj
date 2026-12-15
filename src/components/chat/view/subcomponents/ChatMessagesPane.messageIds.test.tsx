/**
 * T-2217 — copyable message ids: every saved user message and only the FINAL
 * assistant text reply of each settled turn carry a small id chip.
 * Run: NODE_ENV=test npx vitest run src/components/chat/view/subcomponents/ChatMessagesPane.messageIds.test.tsx
 */
import { createRef } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '../../types/types';
import { assistantText, toChat, toolUse, userText } from '../../utils/__fixtures__/choicesTranscript';

import ChatMessagesPane from './ChatMessagesPane';

const copyTextToClipboard = vi.fn(async (_text: string) => true);
vi.mock('../../../../utils/clipboard', () => ({ copyTextToClipboard: (text: string) => copyTextToClipboard(text) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => (opts && opts.defaultValue) || key,
    i18n: { language: 'ar' },
  }),
}));
vi.mock('../../../participants', () => ({ useSessionParticipants: () => ({ participants: [] }) }));
vi.mock('../../../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('../../../auth/context/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ user: null }),
}));
vi.mock('../../../../hooks/useServerActionCatalog', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useServerActionCatalog: () => ({ catalog: [], runAction: async () => ({ status: 'error' }), liveStatusOf: () => null }),
}));

const USER_1 = '6f1c2a9e-1111-4c4c-8d8d-000000000001';
const USER_2 = '7a2b3c4d-2222-4c4c-8d8d-000000000002';
const base = {
  scrollContainerRef: createRef<HTMLDivElement>(), onWheel: () => {}, onTouchMove: () => {},
  isLoadingSessionMessages: false, selectedSession: { id: 'session-choices-1' }, currentSessionId: 'session-choices-1',
  visibleMessageCount: 100, totalMessages: 0, selectedProject: { name: 'p' }, provider: 'claude', displayProvider: 'claude',
  isLoadingMoreMessages: false, isLoadingAllMessages: false, hasMoreMessages: false, createDiff: () => [],
};
const renderPane = (messages: ChatMessage[], extra: Record<string, unknown> = {}) =>
  render(<ChatMessagesPane {...({ ...base, chatMessages: messages, visibleMessages: messages, ...extra } as any)} />);
const chipIds = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-message-id-chip]')).map((node) => node.getAttribute('data-message-id-chip'));

/** Two turns; the first answers in two waves around a tool call. */
const twoTurns = () => toChat([
  userText(USER_1, 'q1'), assistantText('a1', 'wave one'), toolUse('t1'), assistantText('a2', 'final one'),
  userText(USER_2, 'q2'), assistantText('a3', 'wave two'), assistantText('a4', 'final two'),
]);

afterEach(() => { cleanup(); copyTextToClipboard.mockClear(); });

describe('message id chips (T-2217)', () => {
  it('shows ids on user messages and only on the final reply of each turn', () => {
    const view = renderPane(twoTurns());
    expect(chipIds(view.container)).toEqual([USER_1, 'uuid-a2', USER_2, 'uuid-a4']);
  });

  it('shows the short form with a leading #', () => {
    const view = renderPane(twoTurns());
    const chip = view.container.querySelector(`[data-message-id-chip="${USER_1}"]`);
    expect(chip?.textContent).toContain('#6f1c2a9e');
    expect(chip?.textContent).not.toContain(USER_1);
  });

  it('while the last turn is still streaming, its reply gets no chip', () => {
    const view = renderPane(twoTurns(), { isStreaming: true });
    expect(chipIds(view.container)).toEqual([USER_1, 'uuid-a2', USER_2]);
  });

  it('a turn whose last row is a tool call has no final reply yet', () => {
    const view = renderPane(toChat([userText(USER_1, 'q1'), assistantText('a1', 'wave'), toolUse('t9')]));
    expect(chipIds(view.container)).toEqual([USER_1]);
  });

  it('no stable id → no chip (optimistic send, reply without transcript id)', () => {
    const rows = toChat([userText('cmid_abc123', 'q1'), assistantText('a1', 'answer')]);
    delete rows[1].transcriptMessageId;
    const view = renderPane(rows);
    expect(chipIds(view.container)).toEqual([]);
  });

  it('copies the full id', async () => {
    const view = renderPane(twoTurns());
    const chip = view.container.querySelector('[data-message-id-chip="uuid-a4"]') as HTMLElement;
    const button = chip.querySelector('button') as HTMLButtonElement;
    expect(button.getAttribute('aria-label')).toBeTruthy();
    await act(async () => { fireEvent.click(button); });
    expect(copyTextToClipboard).toHaveBeenCalledWith('uuid-a4');
  });
});
