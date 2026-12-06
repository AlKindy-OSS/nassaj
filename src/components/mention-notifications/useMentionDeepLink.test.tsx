// ADR-238 §6: /session/<id>?im=<messageId> — keyed on (sessionId, im, location.key),
// cancellable, capped paging, two distinct failure messages, URL ownership.
import { useEffect, useRef } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { InternalMessage } from '../internal-session-chat/internalSessionChatApi';

import { useMentionDeepLink, type DeepLinkHistory, type DeepLinkRoom } from './useMentionDeepLink';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const message = (n: number, createdAt = '2026-12-01T10:00:00Z'): InternalMessage => ({
  id: uuid(n), sequence: n, body: `m${n}`, authorUserId: 2, createdAt,
});

function makeRoom(overrides: Partial<DeepLinkRoom> = {}): DeepLinkRoom {
  return {
    whenLoaded: async () => true,
    fetchMessage: async (_session, id) => message(Number(id.slice(-12))),
    floor: () => 1,
    floorEpoch: () => 0,
    loadOlder: async () => 0,
    ...overrides,
  };
}
function makeHistory(overrides: Partial<DeepLinkHistory> = {}): DeepLinkHistory {
  return { epoch: () => 0, firstVisibleMs: () => null, olderHidden: () => false, revealOlder: async () => 'exhausted', ...overrides };
}

let navigateRef: NavigateFunction | null = null;
const onFailed = vi.fn();

function Probe({ sessionId, room, history, rendered }: {
  sessionId: string; room: DeepLinkRoom; history: DeepLinkHistory; rendered: number[];
}) {
  const location = useLocation();
  navigateRef = useNavigate();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const searchScrollActiveRef = useRef(false);
  const searchScrollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { failure, statusRef } = useMentionDeepLink({
    sessionId, enabled: true, ready: true, room, history,
    scrollContainerRef, searchScrollActiveRef, searchScrollTimeoutRef, onFailed,
  });
  useEffect(() => { (window as never as { __active: boolean }).__active = searchScrollActiveRef.current; });
  return (
    <div>
      <span data-testid="url">{`${location.pathname}${location.search}`}</span>
      {failure && <div role="status" tabIndex={-1} ref={statusRef}>{failure}</div>}
      <div ref={scrollContainerRef}>
        {rendered.map((n) => <article key={n} data-internal-message-id={uuid(n)} tabIndex={-1}>{`m${n}`}</article>)}
      </div>
    </div>
  );
}

function mount(url: string, props: { sessionId?: string; room?: DeepLinkRoom; history?: DeepLinkHistory; rendered?: number[] } = {}) {
  const all = { sessionId: 's1', room: makeRoom(), history: makeHistory(), rendered: [] as number[], ...props };
  const view = render(<MemoryRouter initialEntries={[url]}><Probe {...all} /></MemoryRouter>);
  return {
    ...view,
    rerenderWith: (next: Partial<typeof all>) => {
      Object.assign(all, next);
      view.rerender(<MemoryRouter initialEntries={[url]}><Probe {...all} /></MemoryRouter>);
    },
  };
}

const settle = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

Element.prototype.scrollIntoView = vi.fn();
afterEach(() => { cleanup(); vi.useRealTimers(); onFailed.mockReset(); (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mockReset(); });

describe('useMentionDeepLink', () => {
  it('scrolls to, focuses and highlights the target, then removes im', async () => {
    vi.useFakeTimers();
    mount(`/session/s1?im=${uuid(7)}`, { rendered: [6, 7] });
    await settle(500);
    const target = document.querySelector(`[data-internal-message-id="${uuid(7)}"]`) as HTMLElement;
    expect(target.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
    expect(document.activeElement).toBe(target);
    expect(target.classList.contains('mention-target')).toBe(true);
    expect(screen.getByTestId('url').textContent).toBe('/session/s1');
    expect((window as never as { __active: boolean }).__active).toBe(false);
  });

  it('keeps the highlight until focus leaves the bubble', async () => {
    vi.useFakeTimers();
    mount(`/session/s1?im=${uuid(7)}`, { rendered: [6, 7] });
    await settle(500);
    const target = document.querySelector(`[data-internal-message-id="${uuid(7)}"]`) as HTMLElement;
    await settle(10_000);
    expect(target.classList.contains('mention-target')).toBe(true);
    const other = document.querySelector(`[data-internal-message-id="${uuid(6)}"]`) as HTMLElement;
    act(() => { other.focus(); });
    expect(target.classList.contains('mention-target')).toBe(false);
  });

  it('a second notification while the same session is open re-targets', async () => {
    vi.useFakeTimers();
    mount(`/session/s1?im=${uuid(7)}`, { rendered: [6, 7] });
    await settle(500);
    await act(async () => { navigateRef!(`/session/s1?im=${uuid(6)}`); });
    await settle(500);
    const second = document.querySelector(`[data-internal-message-id="${uuid(6)}"]`) as HTMLElement;
    expect(document.activeElement).toBe(second);
    expect(screen.getByTestId('url').textContent).toBe('/session/s1');
  });

  it('a deleted id ends in "no longer available", clears im and refetches the panel', async () => {
    vi.useFakeTimers();
    mount(`/session/s1?im=${uuid(9)}`, { room: makeRoom({ fetchMessage: async () => null }) });
    await settle(500);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('gone');
    expect(document.activeElement).toBe(status);
    expect(screen.getByTestId('url').textContent).toBe('/session/s1');
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('a target never rendered ends in "no longer available" after the retry loop', async () => {
    vi.useFakeTimers();
    mount(`/session/s1?im=${uuid(9)}`, { rendered: [] });
    await settle(15 * 200 + 500);
    expect(screen.getByRole('status').textContent).toBe('gone');
  });

  it('team paging past 50 pages ends in "too far back"', async () => {
    vi.useFakeTimers();
    let floor = 10_000;
    const loadOlder = vi.fn(async (_session: string, _before: number) => { floor -= 100; return 100; });
    mount(`/session/s1?im=${uuid(1)}`, { room: makeRoom({ floor: () => floor, loadOlder }) });
    await settle(1000);
    expect(screen.getByRole('status').textContent).toBe('tooOld');
    expect(loadOlder).toHaveBeenCalledTimes(50);
    expect(screen.getByTestId('url').textContent).toBe('/session/s1');
  });

  it('pages team messages back with beforeSequence until the floor reaches the target', async () => {
    vi.useFakeTimers();
    let floor = 301;
    const loadOlder = vi.fn(async (_session: string, before: number) => { floor = Math.max(1, before - 100); return 100; });
    mount(`/session/s1?im=${uuid(150)}`, { room: makeRoom({ floor: () => floor, loadOlder }), rendered: [150] });
    await settle(500);
    expect(loadOlder.mock.calls.map((call) => call[1])).toEqual([301, 201]);
    expect(loadOlder.mock.calls.every((call) => call[0] === 's1')).toBe(true);
    expect(document.activeElement?.getAttribute('data-internal-message-id')).toBe(uuid(150));
  });

  it('history paging past 40 pages ends in "too far back"', async () => {
    vi.useFakeTimers();
    const revealOlder = vi.fn(async () => 'revealed' as const);
    const history = makeHistory({ olderHidden: () => true, firstVisibleMs: () => Date.parse('2026-12-05T00:00:00Z'), revealOlder });
    mount(`/session/s1?im=${uuid(3)}`, { history });
    await settle(1000);
    expect(screen.getByRole('status').textContent).toBe('tooOld');
    expect(revealOlder).toHaveBeenCalledTimes(40);
  });

  it('reveals older history until the first visible timestamp is at or before the target', async () => {
    vi.useFakeTimers();
    let first = Date.parse('2026-12-03T00:00:00Z');
    const revealOlder = vi.fn(async () => { first -= 86_400_000; return 'revealed' as const; });
    const history = makeHistory({ olderHidden: () => true, firstVisibleMs: () => first, revealOlder });
    mount(`/session/s1?im=${uuid(3)}`, { history, rendered: [3] });
    await settle(500);
    expect(revealOlder).toHaveBeenCalledTimes(2);
    expect(document.activeElement?.getAttribute('data-internal-message-id')).toBe(uuid(3));
  });

  it('a busy history page is retried, not reported as gone (qa M3)', async () => {
    vi.useFakeTimers();
    let first = Date.parse('2026-12-03T00:00:00Z');
    const results = ['busy', 'busy', 'revealed'] as const;
    const revealOlder = vi.fn(async () => {
      const next = results[Math.min(revealOlder.mock.calls.length - 1, 2)];
      if (next === 'revealed') first = Date.parse('2026-11-30T00:00:00Z');
      return next;
    });
    const history = makeHistory({ olderHidden: () => true, firstVisibleMs: () => first, revealOlder });
    mount(`/session/s1?im=${uuid(3)}`, { history, rendered: [3] });
    await settle(5000);
    expect(revealOlder).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.activeElement?.getAttribute('data-internal-message-id')).toBe(uuid(3));
  });

  it('history that stays busy ends in "too far back", never "no longer available" (qa M3)', async () => {
    vi.useFakeTimers();
    const history = makeHistory({
      olderHidden: () => true, firstVisibleMs: () => Date.parse('2026-12-05T00:00:00Z'), revealOlder: async () => 'busy',
    });
    mount(`/session/s1?im=${uuid(3)}`, { history, rendered: [3] });
    await settle(60_000);
    expect(screen.getByRole('status').textContent).toBe('tooOld');
  });

  it('a session switch mid-attempt stops silently and leaves the new URL untouched', async () => {
    vi.useFakeTimers();
    let resolve!: (value: InternalMessage | null) => void;
    const room = makeRoom({ fetchMessage: () => new Promise((r) => { resolve = r; }) });
    const view = mount(`/session/s1?im=${uuid(7)}`, { room, rendered: [7] });
    await settle(50);
    await act(async () => { navigateRef!('/session/s2?tab=x'); });
    view.rerenderWith({ sessionId: 's2' });
    await act(async () => { resolve(message(7)); });
    await settle(500);
    expect(screen.getByTestId('url').textContent).toBe('/session/s2?tab=x');
    expect(screen.queryByRole('status')).toBeNull();
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it('ignores an im that is not a message id and strips it', async () => {
    vi.useFakeTimers();
    const fetchMessage = vi.fn(async () => message(1));
    mount('/session/s1?im=..%2Fx', { room: makeRoom({ fetchMessage }) });
    await settle(500);
    expect(fetchMessage).not.toHaveBeenCalled();
    expect(screen.getByTestId('url').textContent).toBe('/session/s1');
  });
});
