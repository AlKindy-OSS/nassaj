import { act, cleanup, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { newestContextUsage } from '../components/chat/hooks/contextUsagePresentation';
import { nativeSnapshot } from '../components/chat/hooks/contextUsagePresentation.fixtures';
import { useChatRealtimeHandlers } from '../components/chat/hooks/useChatRealtimeHandlers';
import TokenUsageSummary from '../components/chat/view/subcomponents/TokenUsageSummary';

import { WebSocketProvider, useWebSocket } from './WebSocketContext';

vi.mock('../components/auth/bearerRevocation', () => ({ resolveBearerRevocation: async () => 'signed_out' }));
vi.mock('../components/auth/context/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('./PaletteOpsContext', () => ({ usePaletteOps: () => ({ refreshProjects: async () => {} }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

const token = `h.${btoa(JSON.stringify({ userId: 7, pwd_iat: 1 })).replace(/=+$/, '')}.s`;
const auth = { token, user: { id: 7, username: 'member' } };
const sockets: FakeSocket[] = [];
class FakeSocket {
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  readyState = 1;
  constructor() { sockets.push(this); }
  send() {}
  close() {}
}

const loading = vi.fn();
const received = vi.fn();
const noop = () => {};
type Usage = Record<string, unknown> | null;

function Probe() {
  const [usage, store] = useState<Usage>(null);
  const { latestMessage, controlEvents, controlFrames } = useWebSocket();
  useChatRealtimeHandlers({
    latestMessage, controlEvents, controlFrames, provider: 'codex',
    selectedSession: { id: 's1', __provider: 'codex' }, currentSessionId: 's1',
    setCurrentSessionId: noop, setIsLoading: loading, setCanAbortSession: noop,
    setClaudeStatus: noop, setPendingPermissionRequests: noop,
    setTokenBudget: (incoming: Usage) => {
      received(incoming);
      store(current => newestContextUsage(current, incoming));
    },
    pendingViewSessionRef: { current: null }, streamTimerRef: { current: null },
    accumulatedStreamRef: { current: new Map() },
    sessionStore: { recordSeq: noop, appendRealtime: noop, updateStreaming: noop, finalizeStreaming: noop },
  } as unknown as Parameters<typeof useChatRealtimeHandlers>[0]);
  return <TokenUsageSummary provider="codex" sessionId="s1" modelId="m1" usage={usage} />;
}

function budget(overrides = {}) {
  return { kind: 'status', text: 'token_budget', provider: 'codex', sessionId: 's1',
    tokenBudget: { contextSnapshot: nativeSnapshot(overrides) } };
}

function deliver(...frames: unknown[]) {
  act(() => {
    for (const frame of frames) sockets[0].onmessage?.({ data: JSON.stringify(frame) });
  });
}

beforeEach(() => {
  localStorage.setItem('auth-token', token);
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.spyOn(console, 'log').mockImplementation(noop);
});

afterEach(() => {
  cleanup();
  sockets.length = 0;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('shows the native reading when aggregate, measurement and completion arrive together once', () => {
  const view = render(<WebSocketProvider><Probe /></WebSocketProvider>);
  act(() => sockets[0].onopen?.());
  deliver(budget({ usageKind: 'unknown', usedTokens: null, windowTokens: null, observedAt: null }),
    budget(), { kind: 'complete', sessionId: 's1', provider: 'codex' });
  expect(loading.mock.calls).toEqual([[false]]);
  expect(received).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
  view.rerender(<WebSocketProvider><Probe key="remounted" /></WebSocketProvider>);
  expect(received).toHaveBeenCalledTimes(2);
  expect(loading).toHaveBeenCalledTimes(1);
});

it('delivers standalone readings once, rejects crossed identities and ignores older samples', () => {
  render(<WebSocketProvider><Probe /></WebSocketProvider>);
  act(() => sockets[0].onopen?.());
  deliver(budget());
  expect(received).toHaveBeenCalledTimes(1);
  deliver({ ...budget(), sessionId: 'background' }, { ...budget(), sessionId: null },
    { ...budget(), provider: 'claude' }, budget({ sessionId: 'other' }), budget({ provider: 'claude' }));
  expect(received).toHaveBeenCalledTimes(1);
  deliver(budget({ usedTokens: 0, observedAt: '2026-09-12T12:00:00Z' }));
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
  expect(loading).not.toHaveBeenCalled();
});

it('does not turn cumulative consumption into occupancy or revive pre-compaction data', () => {
  render(<WebSocketProvider><Probe /></WebSocketProvider>);
  act(() => sockets[0].onopen?.());
  deliver(budget());
  expect(screen.queryByRole('progressbar')).toBeTruthy();
  deliver(budget({ usageKind: 'unknown', usedTokens: null, windowTokens: null, observedAt: null }));
  expect(screen.queryByRole('progressbar')).toBeNull();
  deliver(budget({ usageKind: 'unknown', invalidatedBy: 'compact_boundary', usedTokens: null }), budget());
  expect(screen.queryByRole('progressbar')).toBeNull();
  deliver(budget({ modelId: 'other', observedAt: '2026-09-14T12:00:00Z' }));
  expect(screen.queryByRole('progressbar')).toBeNull();
});
