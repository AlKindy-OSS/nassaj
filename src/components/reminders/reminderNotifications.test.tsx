// ADR-281 §6/§9: one toast once, claimed only when it can be seen; bell sum; panel group.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../utils/api', () => ({ authenticatedFetch }));
vi.mock('react-i18next', () => {
  const t = (key: string, options?: { count?: number; text?: string }) => {
    if (options?.text !== undefined) return `${key}|${options.text}`;
    return options?.count !== undefined ? `${key}:${options.count}` : key;
  };
  return { useTranslation: () => ({ t, i18n: { language: 'ar' } }) };
});

import WebSocketContext from '../../contexts/WebSocketContext';
import { publishServerCapabilities, resetServerCapabilitiesForTests } from '../../stores/serverCapabilitiesStore';
import NotificationBell from '../mention-notifications/NotificationBell';
import { NotificationsProvider } from '../mention-notifications/NotificationsProvider';

import type { Reminder } from './remindersApi';

const response = (payload: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => payload });
const make = (id: number, extra: Partial<Reminder> = {}): Reminder => ({
  id, text: `تذكير رقم ${id}`, dueAt: '2026-12-23T09:00:00Z', firedAt: '2026-12-23T09:00:02Z',
  readAt: null, toastPending: true, projectId: 'a', ...extra,
});

/** A small server: a claim takes each pending reminder once. */
let rows: Reminder[] = [];
let mentionCount = 0;
let claimFails = false;
const calls = (key: string) => authenticatedFetch.mock.calls
  .filter(([url, init]) => `${(init as RequestInit)?.method ?? 'GET'} ${url}` === key).length;
const claims = () => calls('POST /api/reminders/claim-toasts');

async function server(url: string) {
  if (url === '/api/reminders') return response({ items: rows, unreadCount: rows.filter((r) => !r.readAt).length, timeZone: null });
  if (url.endsWith('/claim-toasts')) {
    if (claimFails) return response({}, false);
    const items = rows.filter((r) => r.toastPending);
    rows = rows.map((r) => ({ ...r, toastPending: false }));
    return response({ items });
  }
  if (url === '/api/reminders/read-all') { rows = rows.map((r) => ({ ...r, readAt: 'now' })); return response({ unreadCount: 0 }); }
  if (url.startsWith('/api/notifications/')) {
    if (url.endsWith('/read-all')) mentionCount = 0;
    return response({ unreadCount: mentionCount });
  }
  return response({ items: [], nextCursor: null, unreadCount: mentionCount });
}

function Harness({ seq = 0, epoch = 0 }: { seq?: number; epoch?: number }) {
  return (
    <MemoryRouter>
      <WebSocketContext.Provider value={{ notificationsCount: null, reconnectEpoch: epoch, remindersSeq: seq } as never}>
        <NotificationsProvider><NotificationBell variant="sidebar" /></NotificationsProvider>
      </WebSocketContext.Provider>
    </MemoryRouter>
  );
}

const settle = (ms = 60) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const toasts = () => [...document.querySelectorAll('[data-reminder-toast]')];
const bell = () => screen.getByRole('button', { name: /notificationCenter\.(bellLabel|title)/ });
const click = (element: Element) => act(async () => { fireEvent.click(element); });
const setVisibility = (state: string) => Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
const mentionsOn = () => publishServerCapabilities({ capabilities: { internalSessionChat: { supported: true, enabled: true, schema: 1, notifications: 1 } } });

async function mount() {
  const view = render(<Harness />);
  await settle();
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  resetServerCapabilitiesForTests();
  rows = []; mentionCount = 0; claimFails = false;
  setVisibility('visible');
  authenticatedFetch.mockImplementation(server);
});
afterEach(() => { cleanup(); authenticatedFetch.mockReset(); vi.useRealTimers(); });

describe('claiming', () => {
  it('claims nothing when no reminder is waiting', async () => {
    rows = [make(1, { toastPending: false })];
    await mount();
    expect(claims()).toBe(0);
    expect(toasts()).toHaveLength(0);
  });

  it('shows a due reminder with mentions switched off, and it never hides itself', async () => {
    rows = [make(1)];
    await mount();
    expect(toasts()[0].textContent).toContain('تذكير رقم 1');
    await settle(60_000);
    expect(toasts()).toHaveLength(1);
    expect(claims()).toBe(1);
  });

  it('waits while the tab is hidden and claims once it is seen', async () => {
    setVisibility('hidden');
    rows = [make(1)];
    await mount();
    expect(claims()).toBe(0);
    setVisibility('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await settle();
    expect(claims()).toBe(1);
    expect(toasts()).toHaveLength(1);
  });

  it('waits while the panel is open and claims when it closes', async () => {
    const view = await mount();
    await click(bell());
    rows = [make(1)];
    view.rerender(<Harness seq={1} />);
    await settle();
    expect(claims()).toBe(0);
    await click(bell());
    await settle();
    expect(claims()).toBe(1);
    expect(toasts()).toHaveLength(1);
  });

  it('a failed claim is not repeated until something changes', async () => {
    claimFails = true;
    rows = [make(1)];
    const view = await mount();
    await settle(60_000);
    expect(claims()).toBe(1);
    claimFails = false;
    view.rerender(<Harness epoch={1} />);
    await settle();
    expect(claims()).toBe(2);
    expect(toasts()).toHaveLength(1);
  });

  it('an empty claim (another tab won) does not repeat', async () => {
    authenticatedFetch.mockImplementation(async (url: string) => (url.endsWith('/claim-toasts') ? response({ items: [] }) : server(url)));
    rows = [make(1)];
    await mount();
    await settle(60_000);
    expect(claims()).toBe(1);
    expect(toasts()).toHaveLength(0);
  });
});

describe('the toast', () => {
  it('queues several one at a time; closing leaves them unread', async () => {
    rows = [make(1), make(2)];
    await mount();
    expect(toasts()).toHaveLength(1);
    await click(within(toasts()[0] as HTMLElement).getByRole('button', { name: 'reminders.dismiss' }));
    expect(toasts()[0].textContent).toContain('تذكير رقم 2');
    await click(within(toasts()[0] as HTMLElement).getByRole('button', { name: 'reminders.dismiss' }));
    expect(toasts()).toHaveLength(0);
    expect(bell().getAttribute('aria-label')).toBe('notificationCenter.bellLabel:2');
  });

  it('leaves the screen when the reminder was read in another tab', async () => {
    rows = [make(1)];
    const view = await mount();
    rows = [make(1, { toastPending: false, readAt: 'now' })];
    view.rerender(<Harness seq={1} />);
    await settle();
    expect(toasts()).toHaveLength(0);
  });

  it('links to the reminder and is spoken once through the single live region', async () => {
    rows = [make(5)];
    await mount();
    await settle(100);
    expect(within(toasts()[0] as HTMLElement).getByRole('link').getAttribute('href')).toBe('/?reminder=5');
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe('reminders.announce|تذكير رقم 5');
  });

  it('gives the text its own direction', async () => {
    rows = [make(1, { text: 'Review the contract with أحمد' })];
    await mount();
    expect(toasts()[0].querySelector('bdi')?.getAttribute('dir')).toBe('ltr');
  });
});

describe('the bell and the panel', () => {
  it('counts mentions and reminders together', async () => {
    mentionsOn();
    mentionCount = 3;
    rows = [make(1, { toastPending: false }), make(2, { toastPending: false, readAt: 'x' })];
    await mount();
    expect(bell().getAttribute('aria-label')).toBe('notificationCenter.bellLabel:4');
  });

  it('lists reminders without any mention request when mentions are off', async () => {
    rows = [make(1, { toastPending: false }), make(2, { toastPending: false, readAt: 'x' })];
    await mount();
    await click(bell());
    const links = within(screen.getByRole('dialog')).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/?reminder=1', '/?reminder=2']);
    expect(within(links[0]).getByText('notificationCenter.unread')).toBeTruthy();
    expect(within(links[1]).queryByText('notificationCenter.unread')).toBeNull();
    expect(authenticatedFetch.mock.calls.some(([url]) => String(url).startsWith('/api/notifications'))).toBe(false);
  });

  it('marks both kinds read with one button', async () => {
    mentionsOn();
    mentionCount = 1;
    rows = [make(1, { toastPending: false })];
    await mount();
    await click(bell());
    await click(screen.getByRole('button', { name: 'notificationCenter.markAllRead' }));
    await settle();
    expect(calls('POST /api/notifications/read-all')).toBe(1);
    expect(calls('POST /api/reminders/read-all')).toBe(1);
    expect(bell().getAttribute('aria-label')).toBe('notificationCenter.title');
  });

  it('says so when reminders cannot load, and retries', async () => {
    authenticatedFetch.mockImplementation(async () => response({}, false));
    await mount();
    await click(bell());
    expect(screen.getByText('notificationCenter.error')).toBeTruthy();
    authenticatedFetch.mockImplementation(server);
    await click(screen.getByRole('button', { name: 'notificationCenter.retry' }));
    await settle();
    expect(screen.getByText('notificationCenter.empty')).toBeTruthy();
  });
});
