/**
 * T-2201 — acceptance: select part of a rendered message → a "Quote" toolbar
 * appears; "Quote" puts "> selected text" (every line quoted) into the
 * composer, and "Quote in new session" opens a new session carrying it.
 *
 * Wires the real ChatMessagesPane + MessageComponent to a real textarea through
 * the same hook ChatInterface uses, so the path under test is the shipped one.
 * Run: NODE_ENV=test npx vitest run src/components/chat/view/subcomponents/ChatMessagesPane.quoteSelection.test.tsx
 */
import { createRef, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useQuoteInsert } from '../../hooks/useQuoteInsert';
import { assistantText, toChat, userText } from '../../utils/__fixtures__/choicesTranscript';

import ChatMessagesPane from './ChatMessagesPane';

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

const REPLY = 'السطر الأول من الردّ\n\nالسطر الثاني مع `npm test`';
const messages = toChat([userText('u1', 'سؤال المستخدم'), assistantText('a1', REPLY)]);

const rect = () => new DOMRect(100, 200, 200, 40);

function Harness({ onNewSession }: { onNewSession?: () => void }) {
  const [input, setInput] = useState('مسودتي');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const quote = useQuoteInsert({ setInput, textareaRef, onNewSession });
  const pane = {
    scrollContainerRef, onWheel: () => {}, onTouchMove: () => {},
    isLoadingSessionMessages: false, selectedSession: { id: 's1' }, currentSessionId: 's1',
    visibleMessageCount: 100, totalMessages: 0, selectedProject: { name: 'p' }, provider: 'claude',
    displayProvider: 'claude', isLoadingMoreMessages: false, isLoadingAllMessages: false,
    hasMoreMessages: false, createDiff: () => [], chatMessages: messages, visibleMessages: messages,
    onQuoteInReply: quote.quoteInReply, onQuoteInNewSession: quote.quoteInNewSession,
  };
  return (
    <>
      <ChatMessagesPane {...(pane as any)} />
      <textarea aria-label="composer" ref={textareaRef} value={input} onChange={(e) => setInput(e.target.value)} />
    </>
  );
}

/** Selects `needle` inside the rendered text node that holds it, as a mouse drag would. */
function selectText(needle: string) {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node && !(node.textContent ?? '').includes(needle)) node = walker.nextNode();
  if (!node) throw new Error(`text not rendered: ${needle}`);
  const start = (node.textContent ?? '').indexOf(needle);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + needle.length);
  fireEvent.pointerDown(node.parentElement as Element);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.pointerUp(node.parentElement as Element);
}

beforeEach(() => {
  // jsdom does no layout; the toolbar is placed against the selection's rects.
  Range.prototype.getBoundingClientRect = rect;
  Range.prototype.getClientRects = () => [rect()] as unknown as DOMRectList;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 1000, 800));
});
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  cleanup();
});

describe('T-2201 quote a selection', () => {
  it('shows the Quote toolbar for text selected in an assistant reply', async () => {
    render(<Harness />);
    expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => selectText('السطر الأول'));
    expect(await screen.findByRole('button', { name: 'Quote' })).toBeTruthy();
  });

  it('Quote inserts "> selected text" into the composer and focuses it', async () => {
    render(<Harness />);
    const composer = screen.getByLabelText('composer') as HTMLTextAreaElement;
    act(() => selectText('السطر الأول من الردّ'));
    fireEvent.click(await screen.findByRole('button', { name: 'Quote' }));
    expect(composer.value).toBe('مسودتي\n\n> السطر الأول من الردّ\n\n');
    await waitFor(() => expect(document.activeElement).toBe(composer));
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('works on a user message too', async () => {
    render(<Harness />);
    act(() => selectText('سؤال المستخدم'));
    fireEvent.click(await screen.findByRole('button', { name: 'Quote' }));
    expect((screen.getByLabelText('composer') as HTMLTextAreaElement).value).toContain('> سؤال المستخدم');
  });

  it('Quote in new session opens a new session and the composer carries the quote', async () => {
    const onNewSession = vi.fn();
    render(<Harness onNewSession={onNewSession} />);
    act(() => selectText('السطر الثاني'));
    fireEvent.click(await screen.findByRole('button', { name: 'Quote in new session' }));
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('composer') as HTMLTextAreaElement).value).toContain('> السطر الثاني');
  });

  it('hides "new session" when no new session can be started', async () => {
    render(<Harness />);
    act(() => selectText('السطر الأول'));
    await screen.findByRole('button', { name: 'Quote' });
    expect(screen.queryByRole('button', { name: 'Quote in new session' })).toBeNull();
  });

  it('is keyboard reachable: ArrowDown focuses the toolbar, Escape dismisses it', async () => {
    render(<Harness />);
    act(() => selectText('السطر الأول'));
    const button = await screen.findByRole('button', { name: 'Quote' });
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('ignores a selection outside the transcript', async () => {
    const outside = createRef<HTMLParagraphElement>();
    render(<><Harness /><p ref={outside}>نص خارج المحادثة</p></>);
    act(() => selectText('نص خارج'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('toolbar')).toBeNull();
  });
});
