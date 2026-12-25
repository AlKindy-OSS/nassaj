/**
 * B-2237 — "the message goes out but stays in the composer": the server's
 * acceptance of a steer shared one React batch with the next stream frame, the
 * single-slot `latestMessage` kept only the last one, and the composer waited
 * for the 15 s timeout before clearing. Runs the real WebSocketProvider.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../auth/context/AuthContext', () => ({ useAuth: () => ({ token: 'test-token' }) }));

import { useWebSocket, WebSocketProvider } from '../../contexts/WebSocketContext';

import { useSessionSteer } from './useSessionSteer';

class FakeWebSocket {
  static OPEN = 1;
  static last: FakeWebSocket;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  readyState = FakeWebSocket.OPEN;
  sent: Array<{ type?: string; clientMsgId?: string }> = [];
  constructor() { FakeWebSocket.last = this; }
  send(raw: string): void { this.sent.push(JSON.parse(raw)); }
  close(): void { /* no-op */ }
  deliver(payload: unknown): void { this.onmessage?.({ data: JSON.stringify(payload) }); }
}

let steer: ReturnType<typeof useSessionSteer>;
function Probe() {
  const { controlEvents, controlFrames, sendMessage } = useWebSocket();
  steer = useSessionSteer({ sessionId: 's1', currentUserId: 1, controlEvents, controlFrames, sendMessage });
  return null;
}

const originalWebSocket = globalThis.WebSocket;
beforeEach(() => {
  (globalThis as any).WebSocket = FakeWebSocket;
  localStorage.setItem('auth-token', 'test-token');
});
afterEach(() => {
  cleanup();
  globalThis.WebSocket = originalWebSocket;
});

it('resolves the steer at once when a stream frame lands in the same batch as its result', async () => {
  render(<WebSocketProvider><Probe /></WebSocketProvider>);
  const socket = FakeWebSocket.last;
  act(() => { socket.onopen?.(); });
  act(() => socket.deliver({ type: 'steer-turn-state', sessionId: 's1', turnId: 't1', starterUserId: 1,
    steerable: true, starterSteerable: true, forViewerUserId: null, capability: { midTurnInjection: true } }));

  const settled = vi.fn();
  act(() => { void steer.sendSteer('focus here').then(settled); });
  const { clientMsgId } = socket.sent.find((message) => message.type === 'session-steer')!;

  await act(async () => {
    socket.deliver({ type: 'session-steer-result', sessionId: 's1', turnId: 't1', clientMsgId,
      ok: true, status: 202, deliveryStatus: 'queued' });
    socket.deliver({ kind: 'stream_delta', sessionId: 's1', content: 'next words' });
  });

  expect(settled).toHaveBeenCalledWith({ ok: true, deliveryStatus: 'queued' });
});
