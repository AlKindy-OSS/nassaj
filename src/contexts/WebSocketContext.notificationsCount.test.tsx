// ADR-238 §4 (M6): `notifications.count` has its own slice and never reaches
// the single-valued `latestMessage` (B-208/B-829 swallowing, participants refetch).
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../components/auth/bearerRevocation', () => ({ resolveBearerRevocation: async () => 'signed_out' }));
const token = `h.${btoa(JSON.stringify({ userId: 7, pwd_iat: 1 })).replace(/=+$/, '')}.s`;
const authState = vi.hoisted(() => ({ token: null as string | null, user: null as { id: number; username: string } | null }));
vi.mock('../components/auth/context/AuthContext', () => ({ useAuth: () => authState }));

import { WebSocketProvider, useWebSocket } from './WebSocketContext';

class FakeSocket {
  static instances: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 1;
  constructor(public url: string) { FakeSocket.instances.push(this); }
  send() {}
  close() {}
}

const seen: { latest: unknown[]; counts: unknown[]; reminders: number[] } = { latest: [], counts: [], reminders: [] };
function Probe() {
  const { latestMessage, notificationsCount, remindersSeq } = useWebSocket();
  seen.latest.push(latestMessage);
  seen.counts.push(notificationsCount);
  seen.reminders.push(remindersSeq);
  return null;
}

beforeEach(() => {
  FakeSocket.instances = [];
  seen.latest = []; seen.counts = []; seen.reminders = [];
  authState.token = token;
  authState.user = { id: 7, username: 'member' };
  localStorage.setItem('auth-token', token);
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('WebSocketProvider notifications.count (ADR-238 §4)', () => {
  it('updates its own slice and never reaches latestMessage', async () => {
    render(<WebSocketProvider><Probe /></WebSocketProvider>);
    const socket = FakeSocket.instances[0];
    await act(async () => { socket.onopen?.(); });
    await act(async () => {
      socket.onmessage?.({ data: JSON.stringify({ type: 'notifications.count', unreadCount: 3 }) });
    });
    const last = seen.counts.at(-1) as { unreadCount: number; seq: number } | null;
    expect(last?.unreadCount).toBe(3);
    expect(seen.latest.some((value) => (value as { type?: string } | null)?.type === 'notifications.count')).toBe(false);
  });

  it('a repeated identical count is still a new frame (seq advances)', async () => {
    render(<WebSocketProvider><Probe /></WebSocketProvider>);
    const socket = FakeSocket.instances[0];
    await act(async () => { socket.onopen?.(); });
    await act(async () => { socket.onmessage?.({ data: JSON.stringify({ type: 'notifications.count', unreadCount: 2 }) }); });
    const first = seen.counts.at(-1) as { seq: number };
    await act(async () => { socket.onmessage?.({ data: JSON.stringify({ type: 'notifications.count', unreadCount: 2 }) }); });
    const second = seen.counts.at(-1) as { seq: number };
    expect(second.seq).toBeGreaterThan(first.seq);
  });

  it('drops a malformed count without touching latestMessage', async () => {
    render(<WebSocketProvider><Probe /></WebSocketProvider>);
    const socket = FakeSocket.instances[0];
    await act(async () => { socket.onopen?.(); });
    await act(async () => { socket.onmessage?.({ data: JSON.stringify({ type: 'notifications.count', unreadCount: 'x' }) }); });
    expect(seen.counts.at(-1)).toBeNull();
    expect(seen.latest.some((value) => (value as { type?: string } | null)?.type === 'notifications.count')).toBe(false);
  });
});

describe('notifications.count across an identity change (qa M1)', () => {
  const frame = async (socket: FakeSocket, unreadCount: number) => {
    await act(async () => { socket.onmessage?.({ data: JSON.stringify({ type: 'notifications.count', unreadCount }) }); });
  };

  it('is cleared on auth:identity-changing', async () => {
    render(<WebSocketProvider><Probe /></WebSocketProvider>);
    const socket = FakeSocket.instances[0];
    await act(async () => { socket.onopen?.(); });
    await frame(socket, 4);
    expect((seen.counts.at(-1) as { unreadCount: number }).unreadCount).toBe(4);
    await act(async () => { window.dispatchEvent(new Event('auth:identity-changing')); });
    expect(seen.counts.at(-1)).toBeNull();
  });

  it('is cleared when the signed-in identity changes', async () => {
    const view = render(<WebSocketProvider><Probe /></WebSocketProvider>);
    const socket = FakeSocket.instances[0];
    await act(async () => { socket.onopen?.(); });
    await frame(socket, 4);
    const other = `h.${btoa(JSON.stringify({ userId: 8, pwd_iat: 1 })).replace(/=+$/, '')}.s`;
    authState.token = other;
    authState.user = { id: 8, username: 'other' };
    localStorage.setItem('auth-token', other);
    view.rerender(<WebSocketProvider><Probe /></WebSocketProvider>);
    await act(async () => {});
    expect(seen.counts.at(-1)).toBeNull();
  });
});

describe('reminders.changed (ADR-281 §5)', () => {
  it('advances its own slice per frame and never reaches latestMessage', async () => {
    render(<WebSocketProvider><Probe /></WebSocketProvider>);
    const socket = FakeSocket.instances[0];
    await act(async () => { socket.onopen?.(); });
    const before = seen.reminders.at(-1)!;
    for (let i = 0; i < 2; i += 1) {
      await act(async () => { socket.onmessage?.({ data: JSON.stringify({ type: 'reminders.changed' }) }); });
    }
    expect(seen.reminders.at(-1)).toBe(before + 2);
    expect(seen.latest.some((value) => (value as { type?: string } | null)?.type === 'reminders.changed')).toBe(false);
  });
});
