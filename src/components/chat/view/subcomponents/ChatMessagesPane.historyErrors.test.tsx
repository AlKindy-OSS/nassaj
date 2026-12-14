import { createRef } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../../participants', () => ({ useSessionParticipants: () => ({ participants: [] }) }));
vi.mock('./MessageComponent', () => ({
  default: ({ message, hiddenAsError }: any) => (hiddenAsError ? null : <p>{message.content}</p>),
}));
vi.mock('./ProviderSelectionEmptyState', () => ({ default: () => <div>ordinary-empty-state</div> }));
import ChatMessagesPane from './ChatMessagesPane';
const props = { scrollContainerRef: createRef<HTMLDivElement>(), onWheel: () => {}, onTouchMove: () => {},
  isLoadingSessionMessages: false, chatMessages: [], visibleMessages: [], selectedSession: { id: 's1' },
  currentSessionId: 's1', visibleMessageCount: 100, totalMessages: 0, selectedProject: {},
  isLoadingMoreMessages: false, isLoadingAllMessages: false, hasMoreMessages: false } as any;
afterEach(() => { cleanup(); vi.useRealTimers(); });

// T-1821: زرّ إعادة المحاولة انتقل إلى ChatComposer (jump-down الموحَّد).
// ChatMessagesPane يعرض النصّ فقط — لا زرّ.
describe('history pane error state (T-1821)', () => {
  it.each([[413, 'HISTORY_BUDGET_EXCEEDED', 'budget'], [409, 'HISTORY_SOURCE_INCOMPLETE', 'incomplete'],
    [503, 'HISTORY_BUSY', 'busy'], [504, 'HISTORY_TIMEOUT', 'timeout']])(
    'renders %i %s as an accessible error banner with no button (button in jump-down)', (status, code, key) => {
      // T-1821: retryHistory prop removed — banner is text-only.
      render(<ChatMessagesPane {...props} historyError={{ ok: false, status: Number(status), code: String(code), retryAfterMs: null, retryAt: 0, operation: 'initial' }} />);
      expect(screen.getByRole('alert').textContent).toContain(`session.historyError.${key}`);
      expect(screen.queryByText('ordinary-empty-state')).toBeNull();
      // No interactive button in the banner — only text.
      expect(screen.queryByRole('button')).toBeNull();
    });

  it.each([['HISTORY_REVISION_CHANGED'], ['CURSOR_STALE']])('hides the banner for %s — the jump-down arrow alone signals refresh', (code) => {
    render(<ChatMessagesPane {...props} historyError={{ ok: false, status: 409, code, retryAfterMs: null, retryAt: 0, operation: 'initial' }} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('ordinary-empty-state')).toBeNull();
  });

  it('keeps held rows visible while historyError is set', () => {
    const message = { id: 'held', type: 'assistant', content: 'held reply', timestamp: new Date() };
    render(<ChatMessagesPane {...props} chatMessages={[message]} visibleMessages={[message]}
      historyError={{ ok: false, status: 503, code: 'HISTORY_BUSY', retryAfterMs: 5000, retryAt: Date.now() + 5000, operation: 'older' }} />);
    expect(screen.getByText('held reply')).toBeTruthy();
  });

  it('shows no empty state when historyError is present with zero messages (fix-1 coverage)', () => {
    // Zero messages + historyError → no ordinary-empty-state, and banner is shown.
    render(<ChatMessagesPane {...props} chatMessages={[]} visibleMessages={[]}
      historyError={{ ok: false, status: 503, code: 'HISTORY_BUSY', retryAfterMs: null, retryAt: 0, operation: 'initial' }} />);
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText('ordinary-empty-state')).toBeNull();
  });
});

describe('removed-harness conversation (ADR-229 S5)', () => {
  it('shows the removed-tool message, not the generic read failure or an empty chat', () => {
    render(<ChatMessagesPane {...props} historyError={{ ok: false, status: 410, code: 'PROVIDER_REMOVED', retryAfterMs: null, retryAt: 0, operation: 'initial' }} />);
    expect(screen.getByRole('alert').textContent).toContain('session.historyError.removed');
    expect(screen.getByRole('alert').textContent).not.toContain('session.historyError.unavailable');
    expect(screen.queryByText('ordinary-empty-state')).toBeNull();
  });
});

describe('"Hide errors" preference', () => {
  const busy = { ok: false, status: 503, code: 'HISTORY_BUSY', retryAfterMs: null, retryAt: 0, operation: 'initial' } as const;
  const user = { id: 'u', type: 'user', content: 'go', timestamp: new Date() };
  const failure = { id: 'e1', type: 'error', content: 'quiet failure', errorCode: 'provider_failed', timestamp: new Date() };
  const failure2 = { id: 'e2', type: 'error', content: 'second failure', errorCode: 'network', timestamp: new Date() };
  const list = [user, failure, failure2];

  it('keeps the history error banner while the preference is on (actionable: reload)', () => {
    render(<ChatMessagesPane {...props} hideErrors historyError={busy} />);
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('keeps the banner while the preference is off', () => {
    render(<ChatMessagesPane {...props} hideErrors={false} historyError={busy} />);
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('shows a chip counting the hidden errors, and reveals them on click for this chat only', () => {
    render(<ChatMessagesPane {...props} hideErrors chatMessages={list} visibleMessages={list} />);
    const chip = screen.getByRole('button', { name: /hiddenErrors.reveal/ });
    expect(chip.textContent).toContain('hiddenErrors.count');
    expect(screen.queryByText('quiet failure')).toBeNull();
    fireEvent.click(chip);
    expect(screen.getByText('quiet failure')).toBeTruthy();
    expect(screen.getByText('second failure')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /hiddenErrors.reveal/ })).toBeNull();
  });

  it('shows no chip while the preference is off or nothing is hidden', () => {
    render(<ChatMessagesPane {...props} hideErrors={false} chatMessages={list} visibleMessages={list} />);
    expect(screen.queryByRole('button', { name: /hiddenErrors.reveal/ })).toBeNull();
    cleanup();
    render(<ChatMessagesPane {...props} hideErrors chatMessages={[user]} visibleMessages={[user]} />);
    expect(screen.queryByRole('button', { name: /hiddenErrors.reveal/ })).toBeNull();
  });

  it('hides the chip again when another chat opens (reveal is per chat)', () => {
    const { rerender } = render(<ChatMessagesPane {...props} hideErrors chatMessages={list} visibleMessages={list} />);
    fireEvent.click(screen.getByRole('button', { name: /hiddenErrors.reveal/ }));
    rerender(<ChatMessagesPane {...props} hideErrors currentSessionId="s2" selectedSession={{ id: 's2' }}
      chatMessages={list} visibleMessages={list} />);
    expect(screen.getByRole('button', { name: /hiddenErrors.reveal/ })).toBeTruthy();
  });
});
