// ADR-238 §4/§5: one provider owns capability, fetches, the /ws count slice,
// the stale-response guard and the single polite live region.
import type { ReactNode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../utils/api', () => ({ authenticatedFetch }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => (options?.count !== undefined ? `${key}:${options.count}` : key),
    i18n: { language: 'ar' },
  }),
}));

import WebSocketContext from '../../contexts/WebSocketContext';
import { publishServerCapabilities, resetServerCapabilitiesForTests } from '../../stores/serverCapabilitiesStore';

import { NotificationsProvider } from './NotificationsProvider';
import NotificationBell from './NotificationBell';

type Frame = { unreadCount: number; seq: number } | null;
const response = (payload: unknown, ok = true) => ({ ok, status: ok ? 200 : 404, json: async () => payload });

function wsValue(frame: Frame, reconnectEpoch = 0) {
  return { notificationsCount: frame, reconnectEpoch } as never;
}

function Harness({ frame = null, epoch = 0, children }: { frame?: Frame; epoch?: number; children?: ReactNode }) {
  return (
    <MemoryRouter>
      <WebSocketContext.Provider value={wsValue(frame, epoch)}>
        <NotificationsProvider>
          <NotificationBell variant="sidebar" />
          {children}
        </NotificationsProvider>
      </WebSocketContext.Provider>
    </MemoryRouter>
  );
}

const enableCapability = (notifications: number | null = 1) => publishServerCapabilities({
  capabilities: { internalSessionChat: { supported: true, enabled: true, schema: 1, ...(notifications === null ? {} : { notifications }) } },
});

beforeEach(() => { resetServerCapabilitiesForTests(); });
afterEach(() => { cleanup(); authenticatedFetch.mockReset(); vi.useRealTimers(); });

/** Mention requests only; the reminders list (ADR-281) needs no capability. */
const mentionCalls = () => authenticatedFetch.mock.calls.filter(([url]) => String(url).startsWith('/api/notifications'));

describe('NotificationsProvider capability gate', () => {
  it('keeps the bell but makes no mention request when the capability lacks notifications', async () => {
    enableCapability(null);
    render(<Harness frame={{ unreadCount: 4, seq: 1 }} />);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.getByRole('button', { name: 'notificationCenter.title' })).toBeTruthy();
    expect(mentionCalls()).toHaveLength(0);
  });

  it('keeps the bell but makes no mention request when the chat capability is off', async () => {
    publishServerCapabilities({ capabilities: { internalSessionChat: { supported: true, enabled: false, schema: 1, notifications: 1 } } });
    render(<Harness />);
    expect(screen.getByRole('button', { name: 'notificationCenter.title' })).toBeTruthy();
    expect(mentionCalls()).toHaveLength(0);
  });
});

describe('NotificationsProvider count', () => {
  it('fetches the unread count on mount and labels the bell with it', async () => {
    enableCapability();
    authenticatedFetch.mockResolvedValue(response({ unreadCount: 3 }));
    render(<Harness />);
    await act(async () => {});
    expect(authenticatedFetch).toHaveBeenCalledWith('/api/notifications/unread-count', expect.anything());
    const bell = screen.getByRole('button', { name: 'notificationCenter.bellLabel:3' });
    expect(bell.getAttribute('aria-haspopup')).toBe('dialog');
    expect(bell.getAttribute('aria-expanded')).toBe('false');
    expect(bell.textContent).toContain('3');
  });

  it('caps the badge at 99+', async () => {
    enableCapability();
    authenticatedFetch.mockResolvedValue(response({ unreadCount: 250 }));
    render(<Harness />);
    await act(async () => {});
    expect(screen.getByRole('button').textContent).toContain('99+');
  });

  it('a stale unread-count response does not overwrite a newer frame', async () => {
    enableCapability();
    let resolve!: (value: unknown) => void;
    authenticatedFetch.mockReturnValue(new Promise((r) => { resolve = r; }));
    const view = render(<Harness />);
    await act(async () => {});
    view.rerender(<Harness frame={{ unreadCount: 5, seq: 1 }} />);
    await act(async () => { resolve(response({ unreadCount: 2 })); });
    expect(screen.getByRole('button', { name: 'notificationCenter.bellLabel:5' })).toBeTruthy();
  });

  it('refetches the count after a websocket reconnect and on window focus', async () => {
    enableCapability();
    authenticatedFetch.mockResolvedValue(response({ unreadCount: 1 }));
    const view = render(<Harness />);
    await act(async () => {});
    expect(mentionCalls()).toHaveLength(1);
    view.rerender(<Harness epoch={1} />);
    await act(async () => {});
    expect(mentionCalls()).toHaveLength(2);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(mentionCalls()).toHaveLength(3);
  });
});

describe('NotificationsProvider live region', () => {
  it('announces new arrivals once, batched, and never a decrease', async () => {
    vi.useFakeTimers();
    enableCapability();
    authenticatedFetch.mockResolvedValue(response({ unreadCount: 0 }));
    const view = render(<Harness />);
    await act(async () => { await Promise.resolve(); });
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    view.rerender(<Harness frame={{ unreadCount: 1, seq: 1 }} />);
    view.rerender(<Harness frame={{ unreadCount: 3, seq: 2 }} />);
    expect(region.textContent).toBe('');
    // No new rows to toast (the list answer has none): the count is spoken
    // once, ~3 s after the arrival fetch.
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(region.textContent).toBe('mentionNotifications.announce:3');
    view.rerender(<Harness frame={{ unreadCount: 1, seq: 3 }} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(region.textContent).toBe('mentionNotifications.announce:3');
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });
});

describe('NotificationsProvider first fetch (qa M1/L4)', () => {
  it('a frame already present at mount does not override the first fetch', async () => {
    enableCapability();
    authenticatedFetch.mockResolvedValue(response({ unreadCount: 2 }));
    render(<Harness frame={{ unreadCount: 9, seq: 5 }} />);
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'notificationCenter.bellLabel:2' })).toBeTruthy();
  });

  it('announces nothing for frames that arrive before the first fetch resolves', async () => {
    vi.useFakeTimers();
    enableCapability();
    let resolve!: (value: unknown) => void;
    authenticatedFetch.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const view = render(<Harness />);
    view.rerender(<Harness frame={{ unreadCount: 3, seq: 1 }} />);
    await act(async () => { resolve(response({ unreadCount: 3 })); });
    await act(async () => { vi.advanceTimersByTime(3100); });
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.getByRole('button', { name: 'notificationCenter.bellLabel:3' })).toBeTruthy();
  });
});
