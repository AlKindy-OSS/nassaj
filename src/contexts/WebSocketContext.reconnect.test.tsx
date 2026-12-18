// A phone can keep a dead socket that still looks open; `reconnect()` re-dials
// on demand so an unanswered steer can be resent over a live socket.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../components/auth/bearerRevocation', () => ({ resolveBearerRevocation: async () => 'signed_out' }));
const token = `h.${btoa(JSON.stringify({ userId: 7, pwd_iat: 1 })).replace(/=+$/, '')}.s`;
const authState = vi.hoisted(() => ({ token: null as string | null, user: null as { id: number; username: string } | null }));
vi.mock('../components/auth/context/AuthContext', () => ({ useAuth: () => authState }));

import { ExecutionLimitsInfo } from '../components/chat/view/subcomponents/CodexPostureInfo';

import { WebSocketProvider, useWebSocket } from './WebSocketContext';


vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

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

describe('server-confirmed composer limits', () => {
  const limits = { type: 'execution-limits', provider: 'codex', sessionId: 's1', clientMsgId: 'first',
    sandbox: 'workspace-write', network: 'default-off', approval: 'never', enforcement: 'sdk' };
  const scope = { provider: 'codex', sessionId: 's1' as string | null, permissionMode: 'acceptEdits', memberId: '7' };
  const view = (overrides: Partial<typeof scope> = {}) => (
    <WebSocketProvider><Probe /><ExecutionLimitsInfo {...scope} {...overrides} /></WebSocketProvider>
  );
  const send = (clientMsgId: string, sessionId: string | null = 's1') => act(() => {
    if (!api.isConnected) FakeSocket.instances[0].onopen?.();
    expect(api.sendMessage({ type: 'codex-command', sessionId, options: {
      clientMsgId, permissionMode: 'acceptEdits',
    } })).toEqual({ ok: true });
  });
  const receive = (frame: Record<string, unknown>) => act(() => {
    FakeSocket.instances[0].onmessage?.({ data: JSON.stringify(frame) });
  });
  const open = () => {
    const trigger = screen.getByRole('button', { name: 'executionLimits.title' });
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
    return trigger;
  };

  it('rejects stale, malformed and foreign receipts, and clears on the next send', () => {
    render(view());
    const trigger = open();
    receive(limits);
    send('first');
    for (const mismatch of [{ provider: 'claude' }, { sessionId: 's2' }, { clientMsgId: 'old' }, { sandbox: 'fake' }]) {
      receive({ ...limits, ...mismatch });
      expect(screen.getByText('executionLimits.unverified')).toBeTruthy();
    }
    receive(limits);
    expect(screen.getByText('executionLimits.network.default-off')).toBeTruthy();
    expect(screen.getByText('executionLimits.sandbox.workspace-write')).toBeTruthy();
    expect(screen.getByText('executionLimits.approval.never')).toBeTruthy();
    send('second');
    receive(limits);
    expect(screen.getByText('executionLimits.unverified')).toBeTruthy();
    receive({ ...limits, clientMsgId: 'second' });
    expect(screen.getByText('executionLimits.network.default-off')).toBeTruthy();
    receive({ kind: 'text', sessionId: 's1', turnKey: 'next' });
    expect(screen.getByText('executionLimits.unverified')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('correlates the new session to the opening send', () => {
    const app = render(view({ sessionId: null }));
    send('first', null);
    receive({ kind: 'session_created', clientMsgId: 'first', newSessionId: 's1' });
    receive(limits);
    app.rerender(view());
    open();
    expect(screen.getByText('executionLimits.network.default-off')).toBeTruthy();
  });

  it('accepts a matching turn key only when the session announcement has no client id', () => {
    const app = render(view({ sessionId: null }));
    send('first', null);
    receive({ kind: 'session_created', clientMsgId: 'other', turnKey: 'first', newSessionId: 'wrong' });
    receive({ kind: 'session_created', turnKey: 'first', newSessionId: 's1' });
    receive(limits);
    app.rerender(view());
    open();
    expect(screen.getByText('executionLimits.network.default-off')).toBeTruthy();
  });

  const spawn = 'agy_1790531982349_26187fb5';
  const brain = 'e70cd70d-8a4f-4694-9304-37f6e440249e';
  const agy = { provider: 'antigravity', permissionMode: 'default' };
  const handover = { kind: 'session_created', provider: agy.provider, clientMsgId: 'first', turnKey: 'first',
    parentSessionId: spawn, sessionId: brain, newSessionId: brain };

  function finishAgyTurn() {
    const app = render(view({ ...agy, sessionId: null }));
    act(() => {
      FakeSocket.instances[0].onopen?.();
      api.sendMessage({ type: 'antigravity-command', sessionId: null, options: {
        clientMsgId: 'first', permissionMode: agy.permissionMode,
      } });
    });
    receive({ ...handover, parentSessionId: null, sessionId: spawn, newSessionId: spawn });
    app.rerender(view({ ...agy, sessionId: spawn }));
    receive({ ...limits, provider: agy.provider, sessionId: spawn, sandbox: 'unknown', network: 'unknown',
      approval: 'skip', enforcement: 'print' });
    open();
    expect(screen.getByText('executionLimits.approval.skip')).toBeTruthy();
    receive({ kind: 'complete', provider: agy.provider, sessionId: spawn, turnKey: 'first', exitCode: 0 });
    return app;
  }

  it('keeps the one confirmed Antigravity decision after complete and spawn-key adoption', () => {
    const app = finishAgyTurn();
    receive(handover);
    app.rerender(view({ ...agy, sessionId: brain }));
    expect(screen.getByText('executionLimits.approval.skip')).toBeTruthy();
    expect(screen.getByText('executionLimits.network.unknown')).toBeTruthy();
  });

  it.each([{ parentSessionId: 'wrong' }, { provider: 'claude' }, { provider: undefined },
    { clientMsgId: 'different' }, { turnKey: 'different' }, { sessionId: 'wrong' }])(
    'does not transfer a decision on a mismatched handover %o', (mismatch) => {
      const app = finishAgyTurn();
      receive({ ...handover, ...mismatch });
      app.rerender(view({ ...agy, sessionId: brain }));
      expect(screen.getByText('executionLimits.unverified')).toBeTruthy();
    });

  it('cannot transfer the verified turn to a different member', () => {
    const app = finishAgyTurn();
    receive(handover);
    app.rerender(view({ ...agy, memberId: '8', sessionId: brain }));
    expect(screen.getByText('executionLimits.unverified')).toBeTruthy();
  });

  it('follows only the matching turn and parent on a session handover', () => {
    const app = render(view());
    send('first');
    receive({ kind: 'session_created', parentSessionId: 's3', clientMsgId: 'first', newSessionId: 'wrong' });
    receive({ kind: 'session_created', parentSessionId: 's1', clientMsgId: 'first', newSessionId: 'next' });
    receive({ ...limits, sessionId: 'next' });
    app.rerender(view({ sessionId: 'next' }));
    open();
    expect(screen.getByText('executionLimits.network.default-off')).toBeTruthy();
  });

  it.each([{ sessionId: 's2' }, { provider: 'opencode' }, { permissionMode: 'default' }, { memberId: '8' }])(
    'forgets the decision after changing %o even on return', (changed) => {
      const app = render(view());
      send('first');
      receive(limits);
      open();
      expect(screen.getByText('executionLimits.network.default-off')).toBeTruthy();
      app.rerender(view(changed));
      app.rerender(view());
      receive(limits);
      open();
      expect(screen.getByText('executionLimits.unverified')).toBeTruthy();
    });
});

it.each([
  { command: 'نص', options: { images: [{ data: 'base64' }], files: ['a'] } },
  { type: 'session-steer', text: 'نص', images: [{ data: 'base64' }], files: [{ name: 'a' }] },
])('checks serialized text, image data and metadata together before sending an image frame %#', async (frame) => {
  render(<WebSocketProvider><Probe /></WebSocketProvider>);
  const socket = FakeSocket.instances[0];
  await act(async () => { socket.onopen?.(); });
  const bytes = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')!.get!;
  const frameBytes = new TextEncoder().encode(JSON.stringify(frame)).length;
  const size = vi.spyOn(Blob.prototype, 'size', 'get').mockImplementation(function (this: Blob) {
    expect(bytes.call(this)).toBe(frameBytes);
    return 100 * 1024 * 1024 + 1;
  });
  expect(api.sendMessage(frame)).toEqual({ ok: false, reason: 'message_too_large' });
  expect(socket.sent).toHaveLength(0);
  size.mockReturnValue(100 * 1024 * 1024);
  expect(api.sendMessage(frame)).toEqual({ ok: true });
  expect(socket.sent).toEqual([JSON.stringify(frame)]);
});
