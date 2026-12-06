// A phone can keep a dead socket that still looks open; `reconnect()` re-dials
// on demand so an unanswered steer can be resent over a live socket.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../components/auth/bearerRevocation', () => ({ resolveBearerRevocation: async () => 'signed_out' }));
const token = `h.${btoa(JSON.stringify({ userId: 7, pwd_iat: 1 })).replace(/=+$/, '')}.s`;
const authState = vi.hoisted(() => ({ token: null as string | null, user: null as { id: number; username: string } | null }));
vi.mock('../components/auth/context/AuthContext', () => ({ useAuth: () => authState }));

import { WebSocketProvider, useWebSocket } from './WebSocketContext';

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 1;
  sent: string[] = [];
  closed = false;
  constructor(public url: string) { FakeSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.closed = true; this.readyState = 3; }
}

let api: ReturnType<typeof useWebSocket>;
function Probe() { api = useWebSocket(); return null; }

beforeEach(() => {
  FakeSocket.instances = [];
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
  vi.useRealTimers();
});

describe('WebSocketProvider reconnect()', () => {
  it('drops the suspect socket, dials a new one and resolves true once it opens', async () => {
    render(<WebSocketProvider><Probe /></WebSocketProvider>);
    const stale = FakeSocket.instances[0];
    await act(async () => { stale.onopen?.(); });
    let ready: Promise<boolean>;
    act(() => { ready = api.reconnect(); });
    const fresh = FakeSocket.instances[1];
    expect(stale.closed).toBe(true);
    expect(fresh).toBeDefined();
    await act(async () => { fresh.onopen?.(); });
    await expect(ready!).resolves.toBe(true);
    expect(api.sendMessage({ type: 'ping' })).toEqual({ ok: true });
    expect(fresh.sent).toHaveLength(1);
    expect(stale.sent).toHaveLength(0);
  });

  it('resolves false when the new socket never opens', async () => {
    vi.useFakeTimers();
    render(<WebSocketProvider><Probe /></WebSocketProvider>);
    await act(async () => { FakeSocket.instances[0].onopen?.(); });
    let ready: Promise<boolean>;
    act(() => { ready = api.reconnect(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    await expect(ready!).resolves.toBe(false);
  });
});
