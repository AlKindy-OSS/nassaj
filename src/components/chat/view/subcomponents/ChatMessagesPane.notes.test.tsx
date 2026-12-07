/**
 * ADR-243 §5: person notes render inline by time in their own note style, and
 * live only in the note store, never in the conversation's message array.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key),
    i18n: { language: 'ar' },
  }),
}));
vi.mock('../../../participants', () => ({ useSessionParticipants: () => ({ participants: [] }) }));
vi.mock('./MessageComponent', () => ({
  default: ({ message }: any) => <p data-testid="row">{message.content}</p>,
}));
vi.mock('./ProviderSelectionEmptyState', () => ({ default: () => null }));
vi.mock('../../../../utils/api', () => ({ authenticatedFetch: vi.fn(async () => ({ ok: false, json: async () => ({}) })) }));

import { ingestSessionNoteFrame, resetSessionNotes } from '../../../chat-notes/sessionNoteStore';

import ChatMessagesPane from './ChatMessagesPane';

const chat = (id: string, content: string, at: string) => ({ id, type: 'assistant', content, timestamp: at });
const noteFrame = (id: number, body: string, at: string) => ({
  type: 'session.note.created', sessionId: 's1',
  note: {
    id, sessionId: 's1', author: { userId: 2, username: 'nawras' }, addressees: [{ userId: 3, username: 'ayat' }],
    body, clientMsgId: `c${id}`, createdAt: at,
  },
});

const props = (visibleMessages: any[]) => ({
  scrollContainerRef: { current: null }, onWheel: () => {}, onTouchMove: () => {},
  isLoadingSessionMessages: false, chatMessages: visibleMessages, visibleMessages,
  selectedSession: { id: 's1' }, currentSessionId: 's1', visibleMessageCount: 100,
  totalMessages: visibleMessages.length, selectedProject: {}, isLoadingMoreMessages: false,
  isLoadingAllMessages: false, hasMoreMessages: false,
}) as any;

const timeline = (container: HTMLElement) => [...container.querySelectorAll('[data-testid="row"], [data-session-note] [data-note-body]')]
  .map((node) => node.textContent);

afterEach(() => { cleanup(); resetSessionNotes(); });

describe('person notes in the timeline', () => {
  it('interleaves notes with chat rows by time, in a distinct note bubble', () => {
    act(() => {
      ingestSessionNoteFrame(noteFrame(1, '@ayat الصور كثيرة', '2026-12-07T10:05:00Z'));
      ingestSessionNoteFrame(noteFrame(2, '@ayat تمام', '2026-12-07T10:20:00Z'));
    });
    const rows = [chat('c1', 'chat-1', '2026-12-07T10:00:00Z'), chat('c2', 'chat-2', '2026-12-07T10:10:00Z')];
    const { container } = render(<ChatMessagesPane {...props(rows)} />);
    expect(timeline(container)).toEqual(['chat-1', '@ayat الصور كثيرة', 'chat-2', '@ayat تمام']);
    const bubble = container.querySelector('[data-session-note="1"]')!;
    expect(bubble.querySelector('article')!.className).toContain('--session-note-accent');
    expect(bubble.textContent).toContain('nawras');
    expect(screen.getAllByText(/chatNotes\.bubbleLabel/).length).toBe(2);
  });

  it('a live note frame appears without touching the conversation message array', () => {
    const rows = [chat('c1', 'chat-1', '2026-12-07T10:00:00Z')];
    const frozen = Object.freeze([...rows]);
    const { container } = render(<ChatMessagesPane {...props(frozen as any[])} />);
    act(() => { ingestSessionNoteFrame(noteFrame(7, '@ayat live', '2026-12-07T10:30:00Z')); });
    expect(timeline(container)).toEqual(['chat-1', '@ayat live']);
    expect(frozen).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="row"]')).toHaveLength(1);
  });
});
