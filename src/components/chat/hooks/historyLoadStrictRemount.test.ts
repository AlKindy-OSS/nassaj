/**
 * B-1877: a session opened by a typed URL stayed on «جارٍ تحميل رسائل الجلسة…».
 *
 * Proven chain (real-stack e2e, instrumented): the hook mounted with the session
 * already selected and the history capability already resolved, so the load
 * effect started the initial request at once. React's effect re-run on remount
 * (StrictMode in development) then ran the unmount cleanup
 * `cancelHistoryPipeline`, which aborted that request and bumped the epoch —
 * but left `lastLoadedSessionKeyRef` on the session. The re-run load effect hit
 * the "already loaded" guard and returned, so no request was ever re-issued and
 * `isLoadingSessionMessages` stayed true with zero messages.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */

import assert from 'node:assert/strict';
import { StrictMode, createElement, type ReactNode } from 'react';

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, it } from 'vitest';

import { useChatSessionState } from './useChatSessionState';

const PROJECT = { projectId: 'proj-1', fullPath: '/tmp/p', path: '/tmp/p' } as any;
const SESSION = { id: 'long-session', __provider: 'claude' } as any;

function makeStore() {
  const slot: any = {
    serverMessages: [], realtimeMessages: [], total: 0, hasMore: false,
    status: 'idle', fetchedAt: Date.now(), offset: 0,
  };
  const calls: { aborted: () => boolean }[] = [];
  const store = {
    calls,
    setActiveSession: () => {},
    getMessages: () => slot.serverMessages,
    getSessionSlot: () => slot,
    getSlot: () => slot,
    appendRealtime: () => {},
    clearRealtime: () => {},
    recordSeq: () => {},
    getLastSeq: () => 0,
    has: () => true,
    isStale: () => false,
    setStatus: () => {},
    beginHistoryRequest: () => { slot.historyGeneration = (slot.historyGeneration ?? 0) + 1; return slot.historyGeneration; },
    isHistoryRequestCurrent: (_id: string, generation: number) => slot.historyGeneration === generation,
    requestHistorySnapshot: (_id: string, opts: { signal?: AbortSignal }) => {
      calls.push({ aborted: () => Boolean(opts.signal?.aborted) });
      return new Promise((resolve) => setTimeout(() => resolve(opts.signal?.aborted
        ? { ok: false, status: 499, code: 'HISTORY_ABORTED', retryAfterMs: null }
        : { ok: true, snapshot: { messages: [{ type: 'user', message: { content: 'hi' } }], total: 1, hasMore: false, payloadMode: 'full' } }), 5));
    },
    applyHistorySnapshot: () => { slot.total = 1; return slot; },
    setHistoryError: () => {},
    replaceSessionId: () => {},
    refreshFromServer: async () => {},
    mergeTailFromServer: async () => true,
    fetchMore: async () => ({ ok: true, slot }),
    fetchFromServer: async () => ({ ok: true, slot }),
  } as any;
  return store;
}

beforeEach(() => {
  localStorage.setItem('selected-provider', 'claude');
});

describe('B-1877: history load survives an effect re-run on remount', () => {
  it('re-issues the aborted initial load and clears the loading flag under StrictMode', async () => {
    const store = makeStore();
    const wrapper = ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children);
    const { result } = renderHook(() => useChatSessionState({
      selectedProject: PROJECT,
      selectedSession: SESSION,
      ws: null,
      sendMessage: () => {},
      resetStreamingState: () => {},
      pendingViewSessionRef: { current: null } as any,
      sessionStore: store,
    }), { wrapper });

    await waitFor(() => assert.equal(result.current.isLoadingSessionMessages, false), { timeout: 1000 });
    assert.ok(store.calls.some((call: { aborted: () => boolean }) => !call.aborted()),
      `every history request was aborted (${store.calls.length} issued)`);
  });
});
