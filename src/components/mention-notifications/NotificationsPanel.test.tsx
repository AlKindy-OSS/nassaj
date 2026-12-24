// ADR-238 §5/§7: panel states, rows as links, mark-all, load more, Esc focus.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../utils/api', () => ({ authenticatedFetch }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number; title?: string }) => {
      if (options?.title !== undefined) return `${key}|${options.title}`;
      return options?.count !== undefined ? `${key}:${options.count}` : key;
    },
    i18n: { language: 'ar' },
  }),
}));

import WebSocketContext from '../../contexts/WebSocketContext';
import { publishServerCapabilities, resetServerCapabilitiesForTests } from '../../stores/serverCapabilitiesStore';

import { NotificationsProvider } from './NotificationsProvider';
import NotificationBell from './NotificationBell';

const response = (payload: unknown, ok = true) => ({ ok, status: ok ? 200 : 404, json: async () => payload });
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (n: number, readAt: string | null = null) => ({
  id: n, kind: 'internal_mention', sessionId: `s${n}`, messageId: uuid(n), sequence: n,
  sessionTitle: `Session ${n}`, actor: { userId: 2, username: 'sara' }, excerpt: `<b>hi ${n}</b>`,
  createdAt: new Date().toISOString(), readAt,
});

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
}

function Harness() {
  return (
    <MemoryRouter>
      <WebSocketContext.Provider value={{ notificationsCount: null, reconnectEpoch: 0 } as never}>
        <NotificationsProvider>
          <NotificationBell variant="sidebar" />
          <LocationProbe />
        </NotificationsProvider>
      </WebSocketContext.Provider>
    </MemoryRouter>
  );
}

type Route = (url: string, init?: RequestInit) => unknown;
function routes(map: Record<string, Route | unknown>) {
  authenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    const hit = Object.entries(map).find(([pattern]) => key.startsWith(pattern));
    if (!hit) return response(url === '/api/reminders' ? { items: [], unreadCount: 0 } : { unreadCount: 0 });
    const value = typeof hit[1] === 'function' ? (hit[1] as Route)(url, init) : hit[1];
    return value instanceof Promise ? value : value;
  });
}

async function openPanel() {
  await act(async () => {});
  const bell = screen.getByRole('button', { name: /notificationCenter\.(bellLabel|title)/ });
  await act(async () => { fireEvent.click(bell); });
  return bell;
}

beforeEach(() => {
  resetServerCapabilitiesForTests();
  publishServerCapabilities({ capabilities: { internalSessionChat: { supported: true, enabled: true, schema: 1, notifications: 1 } } });
});
afterEach(() => { cleanup(); authenticatedFetch.mockReset(); });

describe('NotificationsPanel', () => {
  it('opens as a dialog tied to the bell, busy while loading', async () => {
    let release!: (value: unknown) => void;
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 1 }),
      'GET /api/notifications?': () => new Promise((r) => { release = r; }),
    });
    render(<Harness />);
    const bell = await openPanel();
    const dialog = screen.getByRole('dialog');
    expect(bell.getAttribute('aria-expanded')).toBe('true');
    expect(bell.getAttribute('aria-controls')).toBe(dialog.id);
    expect(dialog.getAttribute('aria-modal')).toBeNull();
    expect(dialog.querySelector('[aria-busy="true"]')).not.toBeNull();
    await act(async () => { release(response({ items: [], nextCursor: null, unreadCount: 0 })); });
    expect(within(dialog).getByText('notificationCenter.empty')).toBeTruthy();
  });

  it('renders rows as links with plain-text excerpt in bdi and an sr-only unread marker', async () => {
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 1 }),
      'GET /api/notifications?': response({ items: [item(1), item(2, '2026-12-01T00:00:00Z')], nextCursor: null, unreadCount: 1 }),
    });
    render(<Harness />);
    await openPanel();
    const links = within(screen.getByRole('dialog')).getAllByRole('link');
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute('href')).toBe(`/session/s1?im=${uuid(1)}`);
    expect(within(links[0]).getByText('notificationCenter.unread').className).toContain('sr-only');
    expect(within(links[1]).queryByText('notificationCenter.unread')).toBeNull();
    const excerpt = within(links[0]).getByText('<b>hi 1</b>', { selector: 'bdi' });
    expect(excerpt.tagName).toBe('BDI');
    expect(links[0].querySelector('b')).toBeNull();
    expect(within(links[0]).getByText('Session 1').tagName).toBe('BDI');
    expect(links[0].textContent).toContain('mentionNotifications.mentionedYouIn|');
    expect(links[0].querySelector('time')).not.toBeNull();
  });

  it('ADR-243: a chat_note row says it is a note and opens its session', async () => {
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 1 }),
      'GET /api/notifications?': response({
        items: [{ ...item(1), kind: 'chat_note', messageId: null, sequence: null, noteId: 9, excerpt: '@ayat الصور' }],
        nextCursor: null, unreadCount: 1,
      }),
    });
    render(<Harness />);
    await openPanel();
    const [link] = within(screen.getByRole('dialog')).getAllByRole('link');
    expect(link.getAttribute('href')).toBe('/session/s1');
    expect(link.textContent).toContain('mentionNotifications.notedYouIn|');
  });

  it('isolates each @token of the excerpt as an LTR run', async () => {
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 1 }),
      'GET /api/notifications?': response({ items: [{ ...item(1), excerpt: '@sara مرحباً' }], nextCursor: null, unreadCount: 1 }),
    });
    render(<Harness />);
    await openPanel();
    const token = within(screen.getByRole('link')).getByText('@sara');
    expect(token.tagName).toBe('BDI');
    expect(token.getAttribute('dir')).toBe('ltr');
  });

  it('activating a row posts read and navigates to the deep link without waiting', async () => {
    const posted: string[] = [];
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 1 }),
      'GET /api/notifications?': response({ items: [item(1)], nextCursor: null, unreadCount: 1 }),
      'POST /api/notifications/1/read': (url: string) => { posted.push(url); return new Promise(() => {}); },
    });
    render(<Harness />);
    await openPanel();
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('link')); });
    expect(posted).toEqual(['/api/notifications/1/read']);
    expect(screen.getByTestId('location').textContent).toBe(`/session/s1?im=${uuid(1)}`);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows an error with retry and keeps the last known badge', async () => {
    let fail = true;
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 7 }),
      'GET /api/notifications?': () => (fail ? response({}, false) : response({ items: [item(1)], nextCursor: null, unreadCount: 7 })),
    });
    render(<Harness />);
    const bell = await openPanel();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('notificationCenter.error')).toBeTruthy();
    expect(bell.getAttribute('aria-label')).toBe('notificationCenter.bellLabel:7');
    fail = false;
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'notificationCenter.retry' })); });
    expect(within(dialog).getAllByRole('link')).toHaveLength(1);
  });

  it('mark all read is disabled at zero and posts read-all otherwise', async () => {
    let unread = 2;
    routes({
      'GET /api/notifications/unread-count': () => response({ unreadCount: unread }),
      'GET /api/notifications?': () => response({ items: [item(1)], nextCursor: null, unreadCount: unread }),
      'POST /api/notifications/read-all': () => { unread = 0; return response({ unreadCount: 0 }); },
    });
    render(<Harness />);
    const bell = await openPanel();
    const button = within(screen.getByRole('dialog')).getByRole('button', { name: 'notificationCenter.markAllRead' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => { fireEvent.click(button); });
    expect(authenticatedFetch).toHaveBeenCalledWith('/api/notifications/read-all', expect.objectContaining({ method: 'POST' }));
    expect(button.disabled).toBe(true);
    expect(bell.getAttribute('aria-label')).toBe('notificationCenter.title');
    expect(within(screen.getByRole('dialog')).queryByText('notificationCenter.unread')).toBeNull();
  });

  it('load more appends via nextCursor and focuses the first appended row', async () => {
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 0 }),
      'GET /api/notifications?before=5': response({ items: [item(4), item(3)], nextCursor: null, unreadCount: 0 }),
      'GET /api/notifications?': response({ items: [item(6), item(5)], nextCursor: 5, unreadCount: 0 }),
    });
    render(<Harness />);
    await openPanel();
    const dialog = screen.getByRole('dialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'mentionNotifications.more' })); });
    const links = within(dialog).getAllByRole('link');
    expect(links).toHaveLength(4);
    expect(document.activeElement).toBe(links[2]);
    expect(within(dialog).queryByRole('button', { name: 'mentionNotifications.more' })).toBeNull();
  });

  it('when "more" returns no rows, focus moves to the last row instead of the body', async () => {
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 0 }),
      'GET /api/notifications?before=5': response({ items: [], nextCursor: null, unreadCount: 0 }),
      'GET /api/notifications?': response({ items: [item(6), item(5)], nextCursor: 5, unreadCount: 0 }),
    });
    render(<Harness />);
    await openPanel();
    const dialog = screen.getByRole('dialog');
    const more = within(dialog).getByRole('button', { name: 'mentionNotifications.more' });
    more.focus();
    await act(async () => { fireEvent.click(more); });
    const links = within(dialog).getAllByRole('link');
    expect(document.activeElement).toBe(links[links.length - 1]);
  });

  it('when "more" fails, focus stays on the button and the error is shown', async () => {
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 0 }),
      'GET /api/notifications?before=5': response({}, false),
      'GET /api/notifications?': response({ items: [item(6), item(5)], nextCursor: 5, unreadCount: 0 }),
    });
    render(<Harness />);
    await openPanel();
    const dialog = screen.getByRole('dialog');
    const more = within(dialog).getByRole('button', { name: 'mentionNotifications.more' });
    more.focus();
    await act(async () => { fireEvent.click(more); });
    expect(within(dialog).getByText('mentionNotifications.moreError')).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'mentionNotifications.more' }));
  });

  it('when "more" returns no rows but a further cursor, focus stays on the button', async () => {
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 0 }),
      'GET /api/notifications?before=5': response({ items: [], nextCursor: 3, unreadCount: 0 }),
      'GET /api/notifications?': response({ items: [item(6), item(5)], nextCursor: 5, unreadCount: 0 }),
    });
    render(<Harness />);
    await openPanel();
    const dialog = screen.getByRole('dialog');
    const more = within(dialog).getByRole('button', { name: 'mentionNotifications.more' });
    more.focus();
    await act(async () => { fireEvent.click(more); });
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'mentionNotifications.more' }));
  });

  it('Escape closes the panel and returns focus to the bell that opened it', async () => {
    routes({
      'GET /api/notifications/unread-count': response({ unreadCount: 0 }),
      'GET /api/notifications?': response({ items: [], nextCursor: null, unreadCount: 0 }),
    });
    render(<Harness />);
    const bell = await openPanel();
    await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(bell);
    expect(bell.getAttribute('aria-expanded')).toBe('false');
  });

  it('on a narrow viewport the panel is a modal sheet that traps focus', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query.includes('max-width'), media: query, addEventListener() {}, removeEventListener() {} })) as never;
    try {
      routes({
        'GET /api/notifications/unread-count': response({ unreadCount: 0 }),
        'GET /api/notifications?': response({ items: [item(1)], nextCursor: null, unreadCount: 0 }),
      });
      render(<Harness />);
      await openPanel();
      const dialog = screen.getByRole('dialog');
      expect(dialog.getAttribute('aria-modal')).toBe('true');
      expect(dialog.contains(document.activeElement)).toBe(true);
      const focusables = dialog.querySelectorAll<HTMLElement>('a[href], button:not([disabled])');
      const last = focusables[focusables.length - 1];
      last.focus();
      fireEvent.keyDown(dialog, { key: 'Tab' });
      expect(document.activeElement).toBe(focusables[0]);
    } finally {
      window.matchMedia = original;
    }
  });
});
