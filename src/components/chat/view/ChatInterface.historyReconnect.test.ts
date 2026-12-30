import { readFileSync } from 'node:fs';

import { act, cleanup, renderHook } from '@testing-library/react';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ControlEventLog, ControlFrameMap } from '../../../contexts/WebSocketContext';
import { useSessionProtection } from '../../../hooks/useSessionProtection';
import { canAutomaticallyReadHistory, historyRetryDelay, type HistoryError, type HistoryFailure, useSessionStore } from '../../../stores/useSessionStore';
import {
  bumpSessionActivityEpoch, readSessionTurnEpoch, resetSessionActivityEpochs,
  runSessionActivityProbe, shouldClearLoadingAfterRecovery,
} from '../hooks/sessionActivity';
import { useChatRealtimeHandlers } from '../hooks/useChatRealtimeHandlers';
import { clearOutbox, getOutboxSnapshot, hasOutboxDeliveryEvidence, recordOutboxEntry,
  setOutboxUser, verifyOutboxReceipt } from '../utils/messageOutbox';

// Exercise the actual callback with controlled dependencies; this is not an app-boot test.
function callbackSource(name = 'handleWebSocketReconnect') {
  const source = ts.createSourceFile('ChatInterface.tsx', readFileSync('src/components/chat/view/ChatInterface.tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name
      && node.initializer && ts.isCallExpression(node.initializer)) callback = node.initializer.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!callback) throw new Error(`Callback not found: ${name}`);
  return ts.transpileModule(`(${callback.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}
function mount(failure: HistoryFailure | null, activity: Record<string, unknown> = {}) {
  const controllerRef = { current: null as AbortController | null };
  const sessionRef = { current: 's1' };
  const merge = vi.fn(async () => false);
  const clear = vi.fn();
  const deps = {
    selectedProject: { projectId: 'p1' }, selectedSession: { id: 's1', __provider: 'claude' },
    reconnectInFlightRef: { current: false }, reconnectControllerRef: controllerRef, reconnectSessionRef: sessionRef,
    historyRetryDelay, canAutomaticallyReadHistory, sendMessage: vi.fn(), bumpSessionActivityEpoch: vi.fn(), readSessionTurnEpoch,
    sessionStore: { mergeTailFromServer: merge, getLastSeq: () => 0, getSessionSlot: () => ({ historyError: merge.mock.calls.length ? failure : null }) },
    probeSessionActivity: vi.fn(async () => 'idle'), shouldClearLoadingAfterRecovery: () => true,
    setIsLoading: clear, setCanAbortSession: clear, applySessionIdleRef: { current: clear },
    // T-1660: the reconnect callback now also nudges the sticky-banner recovery
    // loop (useHistoryAutoRetry). It is a free variable of the extracted source,
    // so the eval harness must provide it; a no-op spy keeps these assertions
    // (which are about mergeTailFromServer + timers) unaffected.
    recoverHistoryNow: vi.fn(),
    // ADR-258 D7: the one client resolver; the session's own provider wins.
    resolveHarness: (sessionProvider: string) => sessionProvider,
    ...activity,
  };
  const handler = new Function(...Object.keys(deps), `return ${callbackSource()}`)(...Object.values(deps));
  return { handler, merge, clear, controllerRef, sessionRef };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

type ActivityFrames = {
  latestMessage?: { kind: 'status'; text: string; sessionId: string };
  controlEvents?: ControlEventLog;
  controlFrames?: ControlFrameMap;
};

function mountActivity(fetchActivity = async () => ({ isProcessing: false })) {
  const setIsLoading = vi.fn();
  const setCanAbortSession = vi.fn();
  const setClaudeStatus = vi.fn();
  const { result, rerender } = renderHook((frames: ActivityFrames) => {
    const protection = useSessionProtection();
    const handlers = useChatRealtimeHandlers({
      latestMessage: null, ...frames, provider: 'claude', currentSessionId: 's1', selectedSession: { id: 's1' },
      setIsLoading, setCanAbortSession, setClaudeStatus, setCurrentSessionId: vi.fn(),
      setTokenBudget: vi.fn(), setPendingPermissionRequests: vi.fn(),
      onSessionInactive: protection.markSessionAsInactive, onSessionActive: protection.markSessionAsActive,
      onSessionProcessing: protection.markSessionAsProcessing, onSessionNotProcessing: protection.markSessionAsNotProcessing,
      pendingViewSessionRef: { current: null }, streamTimerRef: { current: null }, accumulatedStreamRef: { current: new Map() },
      sessionStore: useSessionStore(),
    });
    return { ...protection, ...handlers };
  }, { initialProps: { controlFrames: new Map(), controlEvents: { events: [], droppedBeforeSeq: 0 } } as ActivityFrames });
  const status = (isProcessing: boolean, seq: number) => rerender({
    controlFrames: new Map([['s1', { seq, frame: { type: 'session-status', sessionId: 's1', isProcessing } }]]),
  });
  status(true, 1);
  act(() => {
    result.current.markSessionAsActive('s2');
    result.current.markSessionAsProcessing('s2');
  });
  const reconnect = mount(null, {
    applySessionIdleRef: { current: result.current.applySessionIdle },
    bumpSessionActivityEpoch, shouldClearLoadingAfterRecovery,
    probeSessionActivity: (sessionId: string) => runSessionActivityProbe({ sessionId, onActive: vi.fn(), fetchActivity }),
  });
  return { ...reconnect, result, rerender, status, setIsLoading, setCanAbortSession, setClaudeStatus };
}

describe('session activity after losing the completion frame while offline', () => {
  beforeEach(resetSessionActivityEpochs);
  afterEach(cleanup);

  it('removes the recovered session from both running sets so its indicator stays off', async () => {
    const h = mountActivity();
    expect(h.result.current.processingSessions.has('s1')).toBe(true);

    await act(async () => { await h.handler(); });

    expect(h.setIsLoading).toHaveBeenLastCalledWith(false);
    expect(h.setCanAbortSession).toHaveBeenLastCalledWith(false);
    expect(h.setClaudeStatus).toHaveBeenLastCalledWith(null);
    expect(h.result.current.processingSessions).toEqual(new Set(['s2']));
    expect(h.result.current.activeSessions).toEqual(new Set(['s2']));
  });

  it('keeps a pending workflow through idle status and recovery until that workflow settles', async () => {
    const h = mountActivity();
    const complete = { seq: 1, frame: { kind: 'complete', sessionId: 's1', pendingWorkflowIds: ['wf'] } };
    h.rerender({ controlEvents: { events: [complete], droppedBeforeSeq: 0 } });

    h.status(false, 2);
    await act(async () => { await h.handler(); });

    expect(h.setIsLoading).not.toHaveBeenCalledWith(false);
    expect(h.result.current.processingSessions.has('s1')).toBe(true);
    const settled = { seq: 2, frame: { kind: 'workflow_settled', sessionId: 's1', toolUseId: 'wf' } };
    h.rerender({ controlEvents: { events: [complete, settled], droppedBeforeSeq: 0 } });
    expect(h.setIsLoading).toHaveBeenLastCalledWith(false);
    expect(h.result.current.processingSessions).toEqual(new Set(['s2']));
  });

  it('keeps a local send that began while reconnect was merging the transcript', async () => {
    const h = mountActivity();
    let finishMerge!: (value: boolean) => void;
    h.merge.mockImplementationOnce(() => new Promise(resolve => { finishMerge = resolve; }));
    const pending = h.handler();
    expect(h.merge).toHaveBeenCalledOnce();

    h.result.current.forgetPendingWorkflows('s1');
    await act(async () => { finishMerge(true); await pending; });

    expect(h.setIsLoading).not.toHaveBeenCalledWith(false);
    expect(h.result.current.processingSessions.has('s1')).toBe(true);
  });

  it('still recovers from a replayed active snapshot during the history merge', async () => {
    const h = mountActivity();
    const pending = h.handler();
    expect(h.merge).toHaveBeenCalledOnce();

    h.status(true, 2);
    await act(async () => { await pending; });

    expect(h.setIsLoading).toHaveBeenLastCalledWith(false);
    expect(h.result.current.processingSessions).toEqual(new Set(['s2']));
  });

  it.each(['new turn', 'navigation', 'live status', 'permission request'])('discards idle arriving after %s during a probe', async cause => {
    let release!: () => void;
    const reply = new Promise<void>(resolve => { release = resolve; });
    const fetchActivity = vi.fn(async () => { await reply; return { isProcessing: false }; });
    const h = mountActivity(fetchActivity);
    const pending = h.handler();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchActivity).toHaveBeenCalledOnce();

    if (cause === 'new turn') h.status(true, 2);
    else if (cause === 'navigation') h.sessionRef.current = 's2';
    else if (cause === 'live status') {
      h.rerender({ latestMessage: { kind: 'status', sessionId: 's1', text: 'Processing' } });
      expect(h.setClaudeStatus).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Processing' }));
    } else {
      const frame = { kind: 'permission_request', requestId: 'req', sessionId: 's1' };
      h.rerender({ controlEvents: { events: [{ seq: 1, frame }], droppedBeforeSeq: 0 } });
      expect(h.setClaudeStatus).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Waiting for permission' }));
    }
    await act(async () => { release(); await pending; });

    expect(h.setIsLoading).not.toHaveBeenCalledWith(false);
    expect(h.result.current.processingSessions).toEqual(new Set(['s1', 's2']));
  });
});

describe('actual reconnect callback bounded history recovery', () => {
  it.each([[413, 'HISTORY_BUDGET_EXCEEDED'], [409, 'HISTORY_SOURCE_INCOMPLETE'], [409, 'HISTORY_REVISION_CHANGED']])(
    'never automatically retries %i %s', async (status, code) => {
      const { handler, merge } = mount({ ok: false, status: Number(status), code: String(code), retryAfterMs: null });
      await handler();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(merge).toHaveBeenCalledTimes(1);
    });
  it('waits the actual Retry-After once and does not create a retry loop', async () => {
    const { handler, merge } = mount({ ok: false, status: 503, code: 'HISTORY_BUSY', retryAfterMs: 8000 });
    const pending = handler();
    await vi.advanceTimersByTimeAsync(7999);
    expect(merge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(merge).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(merge).toHaveBeenCalledTimes(2);
  });
  it('cancels a delayed timeout retry on navigation and does not clear the new view', async () => {
    const { handler, merge, clear, controllerRef, sessionRef } = mount({ ok: false, status: 504, code: 'HISTORY_TIMEOUT', retryAfterMs: null });
    const pending = handler();
    await vi.advanceTimersByTimeAsync(1);
    sessionRef.current = 's2';
    controllerRef.current?.abort();
    await pending;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});


describe('actual delivery verification callback preserves independent receipt recovery', () => {
  const identity = { sessionId: 's1', clientMsgId: 'cmid_pending', provider: 'codex' };
  function delivery(error: HistoryError | null, accepted: boolean) {
    const refresh = vi.fn(async () => false);
    const mergeTail = vi.fn(async (_sessionId: string, _opts?: { limit?: number; signal?: AbortSignal }) => false);
    const fetchReceipt = vi.fn(async (_url: string, _options?: { signal?: AbortSignal }) => ({ ok: true, json: async () => accepted
      ? { ...identity, status: 'accepted', receipt: { ...identity, source: 'ingress_receipt', content: 'pending text', createdAt: '2026-09-07T00:00:00Z' } }
      : { status: 'unknown' } }));
    const deps = { canAutomaticallyReadHistory, hasOutboxDeliveryEvidence, verifyOutboxReceipt,
      authenticatedFetch: fetchReceipt, sessionStore: { refreshFromServer: refresh, mergeTailFromServer: mergeTail,
        getSessionSlot: () => ({ historyError: error, serverMessages: [] }) } };
    const verify = new Function(...Object.keys(deps), `return ${callbackSource('verifyMessageDelivered')}`)(...Object.values(deps));
    return { verify, refresh, mergeTail, fetchReceipt };
  }
  for (const accepted of [true, false]) {
    it.each([[413, 'HISTORY_BUDGET_EXCEEDED'], [409, 'HISTORY_SOURCE_INCOMPLETE'], [503, 'HISTORY_BUSY']])(
      `blocked history %i %s still checks receipt (accepted=${accepted}) without altering outbox`, async (status, code) => {
        clearOutbox(); setOutboxUser('c3-delivery-test');
        recordOutboxEntry({ id: identity.clientMsgId, sessionId: identity.sessionId, projectId: 'p1', text: 'pending text' });
        const held = getOutboxSnapshot();
        const { verify, refresh, mergeTail, fetchReceipt } = delivery({ ok: false, status: Number(status), code: String(code),
          retryAfterMs: status === 503 ? 5000 : null, retryAt: Date.now() + 5000, operation: 'initial' }, accepted);
        try {
          expect(await verify(identity.sessionId, identity.clientMsgId, identity.provider)).toBe(accepted ? 'accepted' : 'unknown');
          expect(refresh).not.toHaveBeenCalled();
          expect(mergeTail).not.toHaveBeenCalled();
          expect(fetchReceipt).toHaveBeenCalledTimes(1);
          expect(fetchReceipt.mock.calls[0][0]).toContain('/message-delivery/');
          expect(getOutboxSnapshot()).toBe(held);
          expect(held[0].status).toBe('pending');
        } finally { clearOutbox(); }
      });
  }
  it('allows history after Retry-After while still checking the independent receipt', async () => {
    const { verify, mergeTail, fetchReceipt } = delivery({ ok: false, status: 503, code: 'HISTORY_BUSY',
      retryAfterMs: 1000, retryAt: Date.now() - 1, operation: 'initial' }, false);
    expect(await verify(identity.sessionId, identity.clientMsgId, identity.provider)).toBe('unknown');
    expect(mergeTail).toHaveBeenCalledTimes(1);
    expect(fetchReceipt).toHaveBeenCalledTimes(1);
  });
  it('checks delivery from the transcript tail only and never re-reads the whole history', async () => {
    const { verify, refresh, mergeTail } = delivery(null, false);
    const controller = new AbortController();
    await verify(identity.sessionId, identity.clientMsgId, identity.provider, controller.signal);
    expect(refresh).not.toHaveBeenCalled();
    expect(mergeTail).toHaveBeenCalledTimes(1);
    expect(mergeTail.mock.calls[0][0]).toBe('s1');
    expect(mergeTail.mock.calls[0][1]).toMatchObject({ signal: controller.signal });
    expect(mergeTail.mock.calls[0][1]?.limit).toBeGreaterThan(0);
  });
});

describe('session model reset callback', () => {
  const mountReset = (clearSessionModel: () => Promise<unknown>, currentSessionId: string | null = 's1') => {
    const resetSessionModelOverride = vi.fn();
    const deps = {
      clearSessionModel, resetSessionModelOverride, currentSessionId, selectedSession: null,
      displayProvider: 'claude', sessionCurrentModel: 'pinned',
    };
    const handler = new Function(...Object.keys(deps), `return ${callbackSource('handleClearSessionModel')}`)(...Object.values(deps));
    return { handler, resetSessionModelOverride };
  };

  it.each(['refused', 'missing model', 'missing session'])('keeps a pin when reset fails: %s', async (reason) => {
    const clear = vi.fn(async () => {
      if (reason === 'refused') throw new Error('denied');
      return { cleared: true, model: '' };
    });
    const { handler, resetSessionModelOverride } = mountReset(clear, reason === 'missing session' ? null : 's1');
    await expect(handler()).rejects.toThrow();
    expect(resetSessionModelOverride).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledTimes(reason === 'missing session' ? 0 : 1);
  });

  it('accepts an already-unpinned session with the confirmed effective model', async () => {
    const { handler, resetSessionModelOverride } = mountReset(async () => ({ cleared: false, model: 'default' }));
    await expect(handler()).resolves.toEqual({ model: 'default' });
    expect(resetSessionModelOverride).toHaveBeenCalledWith('default');
  });
});
