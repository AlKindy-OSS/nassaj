/**
 * B-213 Stage 1 — a reply that outlived a restart, through the REAL chat dispatcher.
 *
 * - `check-session-status`: `isProcessing` is the in-memory answer OR a live orphan,
 *   asked only after the visibility gate; the writer-reclaim decision still uses the
 *   in-memory answer alone (control decisions unchanged).
 * - `abort-session` (legacy and turn-scoped): when no in-memory run was stopped, the
 *   orphan stop is asked only for a NON-EMPTY id that passed isSessionWritableByUser;
 *   the empty-id fallback never reaches it. Its refusals reach the client as codes.
 *
 * The database is module-mocked like chat-websocket.session-visibility.test.ts; the
 * orphan control is a call-recording double of the run liveness ledger port.
 */

import assert from 'node:assert/strict';
import { describe, mock, test } from 'node:test';

import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';

import { mockProjectFolders } from './__tests__/mock-project-folders.js';

const OPEN_PATH = '/home/dev/workspace/nassaj';
const PRIVATE_PATH = '/home/dev/Project/SampleOne';
const ORPHAN_SID = '00000001-0000-4000-8000-000000000001';
const HIDDEN_SID = '00000003-0000-4000-8000-000000000003';
const MEMBER = 1;
const OUTSIDER = 2;

const projectAt = (p: string) => ({ project_id: p === PRIVATE_PATH ? 'p-private' : 'p-open' });
await mockProjectFolders(projectAt);
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    isProjectMembershipEnforced: () => false,
    sessionsDb: {
      getSessionById: (id: string) => ({
        [ORPHAN_SID]: { session_id: ORPHAN_SID, provider: 'claude', project_path: OPEN_PATH },
        [HIDDEN_SID]: { session_id: HIDDEN_SID, provider: 'claude', project_path: PRIVATE_PATH },
      } as Record<string, unknown>)[id] ?? null,
    },
    projectsDb: {
      getProjectPath: projectAt,
      isProjectVisibleToUser: (projectId: string, userId: number | null) => projectId === 'p-open' || userId === MEMBER,
      getVisibleProjectPaths: () => [],
      isProjectWritableByUser: (_projectId: string, userId: number) => userId === MEMBER,
    },
    participantsDb: { isParticipant: () => false, getSessionIdsForUser: () => [] },
    sessionOutcomesDb: { getOutcomeForBroadcast: () => null },
    userDb: { getUserById: () => null, getFirstUser: () => null },
  },
});

const mirrorCalls: string[] = [];
mock.module('@/modules/websocket/services/websocket-writer.service.js', {
  namedExports: {
    setSocketViewMirror: (sessionId: string) => { mirrorCalls.push(sessionId); },
    broadcastToSessionMirrors: () => 0,
    WebSocketWriter: class {
      ws: { readyState?: number; send?: (data: string) => void } | null;
      userId: unknown;
      sessionId: string | null = null;
      constructor(ws: { readyState?: number; send?: (data: string) => void } | null, userId: unknown = null) {
        this.ws = ws;
        this.userId = userId;
      }
      send(data: unknown): void { if (this.ws?.readyState === 1) this.ws.send?.(JSON.stringify(data)); }
      setSessionId(id: string): void { this.sessionId = id; }
      getSessionId(): string | null { return this.sessionId; }
      updateWebSocket(ws: { readyState?: number; send?: (data: string) => void } | null): void { this.ws = ws; }
      isPrimarySocketAlive(): boolean { return this.ws?.readyState === 1; }
    },
  },
});

const { handleChatConnection } = await import('./chat-websocket.service.js');

function makeFakeWs() {
  const sent: Array<Record<string, unknown>> = [];
  const listeners: Record<string, Array<(arg: unknown) => unknown>> = {};
  return {
    readyState: 1,
    sent,
    send(data: string) { sent.push(JSON.parse(data)); },
    on(event: string, cb: (arg: unknown) => unknown) { (listeners[event] ||= []).push(cb); },
    async emit(event: string, arg: unknown) { for (const cb of listeners[event] || []) await cb(arg); },
  };
}

type Verdict = 'not_found' | 'unstoppable' | 'forbidden' | 'signalled' | 'failed';

function connect(userId: number, options: { alive?: boolean; verdict?: Verdict; inMemoryAbort?: boolean } = {}) {
  const calls = { isAlive: [] as string[], stop: [] as Array<[string, unknown]>, reconnect: 0 };
  const deps = {
    getSessionProvider: () => 'claude',
    abortClaudeSDKSession: async () => Boolean(options.inMemoryAbort),
    isClaudeSDKSessionActive: () => false,
    isCodexSessionActive: () => false,
    isAntigravitySessionActive: () => false,
    isOpenCodeSessionActive: () => false,
    reconnectSessionWriter: () => { calls.reconnect += 1; return true; },
    attachClaudeSDKSession: () => 0,
    getPendingApprovalsForSession: () => [],
    abortCodexSession: () => false,
    abortAntigravitySession: () => false,
    abortOpenCodeSession: () => false,
    abortGlmSession: () => false,
    isGlmSessionActive: () => false,
    getActiveClaudeSDKSessions: () => [],
    getActiveCodexSessions: () => [],
    getActiveAntigravitySessions: () => [],
    getActiveOpenCodeSessions: () => [],
    getActiveGlmSessions: () => [],
    orphanRuns: {
      isAlive: (sessionId: string) => { calls.isAlive.push(sessionId); return Boolean(options.alive); },
      stop: (sessionId: string, requester: unknown) => { calls.stop.push([sessionId, requester]); return options.verdict ?? 'signalled'; },
    },
  };
  const ws = makeFakeWs();
  handleChatConnection(ws as never, { user: { id: userId } } as never, deps as never);
  return { ws, calls };
}

const send = (ws: ReturnType<typeof makeFakeWs>, message: Record<string, unknown>) => ws.emit('message', JSON.stringify(message));
const frames = (ws: ReturnType<typeof makeFakeWs>, predicate: (m: Record<string, unknown>) => boolean) => ws.sent.filter(predicate);
const completes = (ws: ReturnType<typeof makeFakeWs>) => frames(ws, (m) => m.kind === 'complete');

describe('check-session-status', () => {
  test('a live orphan reads as processing; the writer reclaim still sees no in-memory run', async () => {
    const { ws, calls } = connect(MEMBER, { alive: true });
    await send(ws, { type: 'check-session-status', provider: 'claude', sessionId: ORPHAN_SID });
    const status = frames(ws, (m) => m.type === 'session-status')[0];
    assert.deepEqual(status, { type: 'session-status', sessionId: ORPHAN_SID, provider: 'claude', isProcessing: true });
    assert.deepEqual(calls.isAlive, [ORPHAN_SID]);
    assert.equal(calls.reconnect, 1, 'control decision unchanged: isActive (in-memory) was false');
  });

  test('an invisible session never reaches the ledger', async () => {
    const { ws, calls } = connect(OUTSIDER, { alive: true });
    await send(ws, { type: 'check-session-status', provider: 'claude', sessionId: HIDDEN_SID });
    assert.equal(frames(ws, (m) => m.type === 'session-status')[0]?.isProcessing, false);
    assert.deepEqual(calls.isAlive, []);
  });
});

describe('abort-session on a reply that outlived a restart', () => {
  test('legacy STOP by a writer signals the orphan and confirms the stop', async () => {
    const { ws, calls } = connect(MEMBER);
    await send(ws, { type: 'abort-session', provider: 'claude', sessionId: ORPHAN_SID });
    assert.deepEqual(calls.stop, [[ORPHAN_SID, MEMBER]]);
    assert.equal(completes(ws)[0]?.success, true);
    assert.equal(completes(ws)[0]?.aborted, true);
  });

  test('turn-scoped STOP (commandId) reaches the same orphan stop', async () => {
    const { ws, calls } = connect(MEMBER);
    await send(ws, { type: 'abort-session', provider: 'claude', sessionId: ORPHAN_SID, commandId: 'cmd-orphan-1' });
    assert.deepEqual(calls.stop, [[ORPHAN_SID, MEMBER]]);
    assert.equal(completes(ws)[0]?.success, true);
  });

  test('the empty-id fallback never reaches the orphan stop', async () => {
    const { ws, calls } = connect(MEMBER);
    await send(ws, { type: 'abort-session', provider: 'claude', sessionId: '' });
    await send(ws, { type: 'abort-session', provider: 'claude', sessionId: '', commandId: 'cmd-empty-1', targetTurnKey: 'k1' });
    assert.deepEqual(calls.stop, []);
  });

  test('a session the caller may not write is refused before any ledger lookup', async () => {
    const { ws, calls } = connect(OUTSIDER);
    await send(ws, { type: 'abort-session', provider: 'claude', sessionId: HIDDEN_SID });
    await send(ws, { type: 'abort-session', provider: 'claude', sessionId: HIDDEN_SID, commandId: 'cmd-hidden-1' });
    assert.deepEqual(calls.stop, []);
  });

  test('an in-memory stop that succeeded never asks the ledger', async () => {
    const { ws, calls } = connect(MEMBER, { inMemoryAbort: true });
    await send(ws, { type: 'abort-session', provider: 'claude', sessionId: ORPHAN_SID });
    assert.deepEqual(calls.stop, []);
    assert.equal(completes(ws)[0]?.success, true);
  });

  test('refusals reach the client as codes: forbidden, unstoppable', async () => {
    for (const [verdict, code] of [['forbidden', 'turn_stop_forbidden'], ['unstoppable', 'orphan_run_unstoppable']] as const) {
      const { ws } = connect(MEMBER, { verdict });
      await send(ws, { type: 'abort-session', provider: 'claude', sessionId: ORPHAN_SID });
      const complete = completes(ws)[0];
      assert.equal(complete?.success, false, verdict);
      assert.equal(complete?.abortFailed, true, verdict);
      assert.equal(complete?.code, code, verdict);
    }
  });

  test('no orphan either: the existing not-running answer is unchanged', async () => {
    const { ws } = connect(MEMBER, { verdict: 'not_found' });
    await send(ws, { type: 'abort-session', provider: 'claude', sessionId: ORPHAN_SID });
    const complete = completes(ws)[0];
    assert.equal(complete?.success, false);
    assert.equal(complete?.code, undefined);
  });
});
