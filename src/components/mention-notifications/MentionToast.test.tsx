// T-2142 (owner 2026-12-05): a short toast on a new mention. One at a time,
// coalesced, never on first load or identity change, not for a message already
// on screen, announced once through the provider's single live region.
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../utils/api', () => ({ authenticatedFetch }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number; name?: string; title?: string }) => {
      if (options?.name !== undefined) return `${key}|${options.name}|${options.title}`;
      return options?.count !== undefined ? `${key}:${options.count}` : key;
    },
    i18n: { language: 'ar' },
  }),
}));

import WebSocketContext from '../../contexts/WebSocketContext';
import { publishServerCapabilities, resetServerCapabilitiesForTests } from '../../stores/serverCapabilitiesStore';

import { NotificationsProvider } from './NotificationsProvider';
import NotificationBell from './NotificationBell';

type Frame = { unreadCount: number; seq: number } | null;
const response = (payload: unknown, ok = true) => ({ ok, status: ok ? 200 : 404, json: async () => payload });
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (n: number, readAt: string | null = null) => ({
  id: n, kind: 'internal_mention', sessionId: `s${n}`, messageId: uuid(n), sequence: n,
  sessionTitle: `Session ${n}`, actor: { userId: 2, username: 'sara' }, excerpt: 'hi', createdAt: '2026-12-05T10:00:00Z', readAt,
});

let page: { items: unknown[]; nextCursor: number | null; unreadCount: number } = { items: [], nextCursor: null, unreadCount: 0 };
let unread = 0;
function routes() {
  authenticatedFetch.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/notifications/unread-count')) return response({ unreadCount: unread });
    if (url.startsWith('/api/notifications?')) return response(page);
    return response({});
  });
}

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
}

function Harness({ frame = null, url = '/', children }: { frame?: Frame; url?: string; children?: ReactNode }) {
  return (
    <MemoryRouter initialEntries={[url]}>
      <WebSocketContext.Provider value={{ notificationsCount: frame, reconnectEpoch: 0 } as never}>
        <NotificationsProvider>
          <NotificationBell variant="sidebar" />
          <LocationProbe />
          {children}
        </NotificationsProvider>
      </WebSocketContext.Provider>
    </MemoryRouter>
  );
}

const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const toast = () => document.querySelector<HTMLElement>('[data-mention-toast]');

beforeEach(() => {
  vi.useFakeTimers();
  resetServerCapabilitiesForTests();
  publishServerCapabilities({ capabilities: { internalSessionChat: { supported: true, enabled: true, schema: 1, notifications: 1 } } });
  unread = 0; page = { items: [], nextCursor: null, unreadCount: 0 };
  routes();
});
afterEach(() => { cleanup(); authenticatedFetch.mockReset(); vi.useRealTimers(); });

async function arrive(view: ReturnType<typeof render>, frame: Frame, extra: { url?: string; children?: ReactNode } = {}) {
  view.rerender(<Harness frame={frame} {...extra} />);
  await flush(1000);
}

describe('MentionToast', () => {
  it('shows one new mention with an open link and announces it once in the live region', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    await arrive(view, { unreadCount: 1, seq: 1 });
    expect(toast()?.textContent).toContain('mentionNotifications.toast.single|sara|Session 9');
    expect(toast()?.getAttribute('role')).toBeNull();
    expect(toast()?.querySelector('[aria-live]')).toBeNull();
    const open = screen.getByRole('link', { name: 'mentionNotifications.toast.open' });
    expect(open.getAttribute('href')).toBe(`/session/s9?im=${uuid(9)}`);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe('mentionNotifications.toast.single|sara|Session 9');
    await flush(3500);
    expect(screen.getByRole('status').textContent).toBe('mentionNotifications.toast.single|sara|Session 9');
  });

  it('ADR-243: a chat_note toast uses the note wording, not "mentioned you"', async () => {
    const view = render(<Harness />);
    await flush();
    const noteItem = { ...item(9), kind: 'chat_note', messageId: null, sequence: null, noteId: 4 };
    unread = 1; page = { items: [noteItem], nextCursor: null, unreadCount: 1 };
    await arrive(view, { unreadCount: 1, seq: 1 });
    expect(toast()?.textContent).toContain('mentionNotifications.toast.singleNote|sara|Session 9');
    expect(toast()?.textContent).not.toContain('mentionNotifications.toast.single|');
    expect(screen.getByRole('status').textContent).toBe('mentionNotifications.toast.singleNote|sara|Session 9');
    expect(screen.getByRole('link', { name: 'mentionNotifications.toast.open' }).getAttribute('href')).toBe('/session/s9');
  });

  it('disappears after about five seconds', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    await arrive(view, { unreadCount: 1, seq: 1 });
    expect(toast()).not.toBeNull();
    await flush(5500);
    expect(toast()).toBeNull();
  });

  it('coalesces several new mentions into one toast', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 2; page = { items: [item(11), item(10)], nextCursor: null, unreadCount: 2 };
    await arrive(view, { unreadCount: 2, seq: 1 });
    expect(toast()?.textContent).toContain('mentionNotifications.toast.many:2');
    unread = 3; page = { items: [item(12), item(11), item(10)], nextCursor: null, unreadCount: 3 };
    await arrive(view, { unreadCount: 3, seq: 2 });
    expect(document.querySelectorAll('[data-mention-toast]')).toHaveLength(1);
    expect(toast()?.textContent).toContain('mentionNotifications.toast.many:3');
  });

  it('is not shown for a frame present at first load or before the first count settled', async () => {
    unread = 4; page = { items: [item(9)], nextCursor: null, unreadCount: 4 };
    const view = render(<Harness frame={{ unreadCount: 4, seq: 3 }} />);
    await flush(1000);
    expect(toast()).toBeNull();
    view.rerender(<Harness frame={{ unreadCount: 4, seq: 3 }} />);
    await flush(1000);
    expect(toast()).toBeNull();
  });

  it('is not shown after an identity change', async () => {
    const view = render(<Harness frame={{ unreadCount: 0, seq: 1 }} />);
    await flush();
    view.rerender(<Harness frame={null} />);
    await flush();
    unread = 2; page = { items: [item(20), item(19)], nextCursor: null, unreadCount: 2 };
    await arrive(view, { unreadCount: 2, seq: 2 });
    expect(toast()).toBeNull();
  });

  it('is not shown when that session is open with the message on screen', async () => {
    const view = render(<Harness url="/session/s9" />);
    await flush();
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    const onScreen = (
      <article data-internal-message-id={uuid(9)} ref={(el) => {
        if (el) el.getBoundingClientRect = () => ({ top: 100, bottom: 150, left: 0, right: 200, width: 200, height: 50 }) as DOMRect;
      }}
      />
    );
    await arrive(view, { unreadCount: 1, seq: 1 }, { url: '/session/s9', children: onScreen });
    expect(toast()).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('dismisses on its button and on «open», which navigates to the deep link', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    await arrive(view, { unreadCount: 1, seq: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'mentionNotifications.toast.dismiss' }));
    expect(toast()).toBeNull();
    unread = 2; page = { items: [item(10), item(9)], nextCursor: null, unreadCount: 2 };
    await arrive(view, { unreadCount: 2, seq: 2 });
    fireEvent.click(screen.getByRole('link', { name: 'mentionNotifications.toast.open' }));
    expect(screen.getByTestId('location').textContent).toBe(`/session/s10?im=${uuid(10)}`);
    expect(toast()).toBeNull();
  });

  it('pauses its timer while hovered or focused', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    await arrive(view, { unreadCount: 1, seq: 1 });
    fireEvent.mouseEnter(toast()!);
    await flush(8000);
    expect(toast()).not.toBeNull();
    fireEvent.mouseLeave(toast()!);
    await flush(5500);
    expect(toast()).toBeNull();
  });

  it('sits at the top, end-aligned under the header, never over the composer', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    await arrive(view, { unreadCount: 1, seq: 1 });
    const classes = toast()!.parentElement!.className.split(/\s+/);
    expect(classes.some((c) => c.startsWith('bottom-'))).toBe(false);
    expect(classes).toContain('top-[calc(env(safe-area-inset-top)+3.25rem)]');
    expect(classes).toContain('md:end-4');
    expect(classes).toContain('max-md:inset-x-3');
    expect(classes.some((c) => /^(left|right)-/.test(c))).toBe(false);
  });

  it('with several new mentions «open» opens the panel; with one it deep-links', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 2; page = { items: [item(11), item(10)], nextCursor: null, unreadCount: 2 };
    await arrive(view, { unreadCount: 2, seq: 1 });
    expect(screen.queryByRole('link', { name: 'mentionNotifications.toast.open' })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'mentionNotifications.toast.open' })); });
    await flush();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByTestId('location').textContent).toBe('/');
    expect(toast()).toBeNull();
  });

  it('opening the panel clears a visible toast so it does not come back after closing', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    await arrive(view, { unreadCount: 1, seq: 1 });
    expect(toast()).not.toBeNull();
    const bell = screen.getByRole('button', { name: /bellLabel/ });
    await act(async () => { fireEvent.click(bell); });
    await flush();
    await act(async () => { fireEvent.click(bell); });
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toast()).toBeNull();
  });

  it('opening the panel cancels a pending toast fetch', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    view.rerender(<Harness frame={{ unreadCount: 1, seq: 1 }} />);
    await flush(100);
    const bell = screen.getByRole('button', { name: /bellLabel/ });
    await act(async () => { fireEvent.click(bell); });
    await flush(1000);
    await act(async () => { fireEvent.click(bell); });
    await flush();
    expect(toast()).toBeNull();
  });

  it('respects reduced motion', async () => {
    const view = render(<Harness />);
    await flush();
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    await arrive(view, { unreadCount: 1, seq: 1 });
    expect(toast()?.className).toContain('motion-reduce:transition-none');
  });
});

describe('open panel stays in sync (review cleanup)', () => {
  it('a frame while the panel is open refetches the list without a loading flash', async () => {
    unread = 1; page = { items: [item(9)], nextCursor: null, unreadCount: 1 };
    const view = render(<Harness />);
    await flush();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /bellLabel/ })); });
    await flush();
    expect(screen.getByRole('dialog').querySelectorAll('a[href]')).toHaveLength(1);
    unread = 2; page = { items: [item(10), item(9)], nextCursor: null, unreadCount: 2 };
    view.rerender(<Harness frame={{ unreadCount: 2, seq: 1 }} />);
    expect(screen.getByRole('dialog').querySelector('[aria-busy="true"]')).toBeNull();
    await flush(1000);
    expect(screen.getByRole('dialog').querySelectorAll('a[href]')).toHaveLength(2);
  });
});
