/**
 * B-213 Stage 1 (A3) — when a reply that outlived a server restart ends, the server
 * sends the existing idle `session-status` frame with `runEnded: true`. Nothing streamed
 * that reply to this tab, so the open conversation merges the transcript tail once: the
 * full text appears without a page refresh. A plain idle frame (reconnect answer, normal
 * turn end) keeps today's behaviour and fetches nothing.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */

import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { beforeEach, describe, it, vi } from 'vitest';

vi.mock('../../../contexts/PaletteOpsContext', () => ({
  usePaletteOps: () => ({ refreshProjects: () => Promise.resolve() }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import type { ControlFrameMap } from '../../../contexts/WebSocketContext';

import { resetSessionActivityEpochs } from './sessionActivity';
import { useChatRealtimeHandlers } from './useChatRealtimeHandlers';

const SESSION = 'sess-orphan';

function harness() {
  const merges: Array<[string, unknown]> = [];
  const isLoading: boolean[] = [];
  const sessionStore = {
    recordSeq: () => {},
    appendRealtime: () => {},
    updateStreaming: () => {},
    finalizeStreaming: () => {},
    replaceSessionId: () => {},
    getSessionSlot: () => ({ serverMessages: new Array(30), total: 30 }),
    mergeTailFromServer: (sessionId: string, options: unknown) => { merges.push([sessionId, options]); return Promise.resolve(true); },
  } as any;
  const props = {
    latestMessage: null,
    controlFrames: new Map() as ControlFrameMap,
    provider: 'claude' as const,
    selectedSession: { id: SESSION } as any,
    currentSessionId: SESSION,
    setCurrentSessionId: () => {},
    setIsLoading: (v: boolean) => isLoading.push(v),
    setCanAbortSession: () => {},
    setClaudeStatus: () => {},
    setTokenBudget: () => {},
    setPendingPermissionRequests: () => {},
    pendingViewSessionRef: { current: null } as any,
    streamTimerRef: { current: null } as any,
    accumulatedStreamRef: { current: '' } as any,
    sessionStore,
  };
  const { rerender } = renderHook(
    (frames: ControlFrameMap) => useChatRealtimeHandlers({ ...props, controlFrames: frames }),
    { initialProps: new Map() as ControlFrameMap },
  );
  const send = (seq: number, frame: Record<string, unknown>) => rerender(new Map([[String(frame.sessionId), { seq, frame }]]));
  return { merges, isLoading, send };
}

beforeEach(() => {
  resetSessionActivityEpochs();
});

describe('B-213: the end of a reply that outlived a restart', () => {
  it('runEnded on the open conversation lowers the spinner and merges the tail once', () => {
    const h = harness();
    h.send(1, { type: 'session-status', sessionId: SESSION, isProcessing: true });
    h.send(2, { type: 'session-status', sessionId: SESSION, isProcessing: false, runEnded: true });
    assert.deepEqual(h.isLoading, [true, false]);
    assert.equal(h.merges.length, 1);
    assert.equal(h.merges[0][0], SESSION);
  });

  it('a plain idle frame fetches nothing (unchanged behaviour)', () => {
    const h = harness();
    h.send(1, { type: 'session-status', sessionId: SESSION, isProcessing: false });
    assert.deepEqual(h.merges, []);
  });

  it('runEnded for a conversation that is not open fetches nothing', () => {
    const h = harness();
    h.send(1, { type: 'session-status', sessionId: 'other-session', isProcessing: false, runEnded: true });
    assert.deepEqual(h.merges, []);
  });
});
