/**
 * ADR-249 (T-2165) acceptance, in the owner's terms: a member pastes a session
 * id or link in the composer, sees what will be attached, can drop it, and only
 * what they kept is sent.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionExcerptPreviewItem } from '../../../shared/session-excerpt.contract';

import ExcerptChips from './ExcerptChips';
import { useSessionExcerptPreview } from './useSessionExcerptPreview';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (
      values ? `${key}:${JSON.stringify(values)}` : key
    ),
  }),
}));

const SOURCE = '0f3c2a1e-9b7d-4c55-8e21-6a4d9f0b1c2d';
const OTHER = '7a1b2c3d-4e5f-4061-8a7b-9c0d1e2f3a4b';
const CURRENT = '11111111-2222-4333-8444-555555555555';

type Sent = { type: string; requestId: string; sessionId: string | null; command: string; projectPath?: string };

function makeSocket() {
  const target = new EventTarget();
  const sent: Sent[] = [];
  const reply = (requestId: string, items: SessionExcerptPreviewItem[]) => {
    act(() => {
      target.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'session-excerpt-preview-result', requestId, items }),
      }));
    });
  };
  return { ws: target as unknown as WebSocket, sent, send: (m: unknown) => { sent.push(m as Sent); return { ok: true as const }; }, reply };
}

const item = (over: Partial<SessionExcerptPreviewItem> = {}): SessionExcerptPreviewItem => ({
  sourceSessionId: SOURCE, title: 'خطة الإطلاق', provider: 'claude',
  tokens: 3400, turns: 12, omitted: 0, status: 'will_attach', ...over,
});

let includeOut: string[] = [];

function Harness({ input, socket, sessionId = CURRENT }: {
  input: string; socket: ReturnType<typeof makeSocket>; sessionId?: string | null;
}) {
  const preview = useSessionExcerptPreview({
    input, sessionId, projectPath: '/srv/app', ws: socket.ws, sendMessage: socket.send, debounceMs: 300,
  });
  includeOut = preview.includeIds;
  return <ExcerptChips items={preview.items} onRemove={preview.remove} />;
}

beforeEach(() => { vi.useFakeTimers(); includeOut = []; });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('pasting a session in the composer', () => {
  it('shows a chip for a pasted session id, and sends it by default', () => {
    const socket = makeSocket();
    render(<Harness input={`راجع هذه ${SOURCE}`} socket={socket} />);
    act(() => { vi.advanceTimersByTime(300); });
    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]).toMatchObject({ type: 'session-excerpt-preview', sessionId: CURRENT });
    socket.reply(socket.sent[0].requestId, [item()]);
    expect(screen.getByText('خطة الإطلاق')).toBeTruthy();
    expect(includeOut).toEqual([SOURCE]);
  });

  it('recognises a pasted session link (opencode ids only through a link)', () => {
    const socket = makeSocket();
    render(<Harness input="https://nassaj.example/session/ses_abc123 شوف" socket={socket} />);
    act(() => { vi.advanceTimersByTime(300); });
    expect(socket.sent).toHaveLength(1);
  });

  it('asks nothing for ordinary text, a bare opencode id, or the current conversation', () => {
    const socket = makeSocket();
    const { rerender } = render(<Harness input="مرحبا ses_abc123" socket={socket} />);
    act(() => { vi.advanceTimersByTime(1000); });
    rerender(<Harness input={`هذه الجلسة ${CURRENT}`} socket={socket} />);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(socket.sent).toHaveLength(0);
  });

  it('× removes the chip and the session is not sent', () => {
    const socket = makeSocket();
    render(<Harness input={`${SOURCE} و ${OTHER}`} socket={socket} />);
    act(() => { vi.advanceTimersByTime(300); });
    socket.reply(socket.sent[0].requestId, [item(), item({ sourceSessionId: OTHER, title: 'المراجعة' })]);
    expect(includeOut).toEqual([SOURCE, OTHER]);
    const removeButtons = screen.getAllByRole('button', { name: /sessionExcerpt\.remove/ });
    fireEvent.click(removeButtons[0]);
    expect(screen.queryByText('خطة الإطلاق')).toBeNull();
    expect(includeOut).toEqual([OTHER]);
  });

  it('shows a too-large or refused source muted with its reason, never attached', () => {
    const socket = makeSocket();
    render(<Harness input={`${SOURCE} ${OTHER}`} socket={socket} />);
    act(() => { vi.advanceTimersByTime(300); });
    socket.reply(socket.sent[0].requestId, [
      item({ status: 'too_large' }),
      item({ sourceSessionId: OTHER, title: 'من مشروع آخر', status: 'refused', code: 'excerpt_not_same_project' }),
    ]);
    expect(screen.getByText('sessionExcerpt.reason.too_large')).toBeTruthy();
    expect(screen.getByText('sessionExcerpt.reason.excerpt_not_same_project')).toBeTruthy();
    expect(includeOut).toEqual([]);
  });

  it('waits while typing and ignores a stale reply', () => {
    const socket = makeSocket();
    const { rerender } = render(<Harness input={SOURCE} socket={socket} />);
    act(() => { vi.advanceTimersByTime(300); });
    rerender(<Harness input={`${SOURCE} ${OTHER}`} socket={socket} />);
    act(() => { vi.advanceTimersByTime(100); });
    rerender(<Harness input={`${SOURCE} ${OTHER} `} socket={socket} />);
    act(() => { vi.advanceTimersByTime(300); });
    expect(socket.sent).toHaveLength(2);
    socket.reply(socket.sent[0].requestId, [item({ title: 'قديم' })]);
    expect(screen.queryByText('قديم')).toBeNull();
    socket.reply(socket.sent[1].requestId, [item(), item({ sourceSessionId: OTHER, title: 'المراجعة' })]);
    expect(screen.getByText('المراجعة')).toBeTruthy();
  });

  it('clears the chips when the pasted id is deleted from the text', () => {
    const socket = makeSocket();
    const { rerender } = render(<Harness input={SOURCE} socket={socket} />);
    act(() => { vi.advanceTimersByTime(300); });
    socket.reply(socket.sent[0].requestId, [item()]);
    rerender(<Harness input="بلا جلسة" socket={socket} />);
    expect(screen.queryByText('خطة الإطلاق')).toBeNull();
    expect(includeOut).toEqual([]);
  });

  it('attaches at most three sources', () => {
    const socket = makeSocket();
    const ids = [SOURCE, OTHER, CURRENT.replace('1111', '9999'), '22222222-3333-4444-8555-666666666666'];
    render(<Harness input={ids.join(' ')} socket={socket} sessionId={null} />);
    act(() => { vi.advanceTimersByTime(300); });
    socket.reply(socket.sent[0].requestId, ids.map((id, i) => item({ sourceSessionId: id, title: `ج${i}` })));
    expect(includeOut).toHaveLength(3);
    expect(screen.getByText('sessionExcerpt.reason.limit')).toBeTruthy();
  });
});
