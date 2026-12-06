// ADR-041 (B-80) integration test. Drives the real `handleChatConnection`
// dispatcher to prove the CLAUDE check-session-status path performs read-only
// differential replay (seq > lastSeq) WITHOUT swapping the writer and WITHOUT
// aborting the live run — honouring the documented `if(!isActive)` no-swap veto
// (regression 56d67f3 must stay fixed). Mirrors chat-websocket.attach.test.ts,
// retargeted from antigravity to claude (attachClaudeSDKSession +
// isClaudeSDKSessionActive on a separate SESSION_REGISTRY_claude-gated registry).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { after } from 'node:test';

import { initializeDatabase, sessionsDb } from '@/modules/database/index.js';

import { handleChatConnection } from './chat-websocket.service.js';
import { WebSocketWriter } from './websocket-writer.service.js';

// 5ec5556c5: realtime session paths fail closed on unknown ids, so every session a
// test reconnects to is persisted first (unregistered project, membership enforcement off).
await initializeDatabase();

// B-1373 (55e7c933f) refuses protected roots (the service home, including the
// passwd home when $HOME is overridden, and anything under its hidden entries) as
// project roots. Neither the checkout cwd nor os.tmpdir() is safe: the release
// preflight runs under ~/.nassaj-release-work, the release gate points TMPDIR into
// ~/.nassaj-release-gate, and a login shell may set TMPDIR=~/.cache/tmp. A fixed,
// non-hidden on-disk root outside the home keeps the session row registrable.
const PROJECT_PATH = fs.mkdtempSync('/var/tmp/chat-attach-project-');
after(() => fs.rmSync(PROJECT_PATH, { recursive: true, force: true }));

// Inline replay double mirroring the SessionRegistry attach contract (seq>lastSeq,
// read-only). The real registry internals are covered by session-registry.test.ts;
// this integration test verifies only the service dispatch (no swap / no abort /
// differential pass-through), so it stays inside the websocket module boundary.
// `enabled` models the SESSION_REGISTRY_claude flag: when false, attach is a no-op
// returning lastSeq and records nothing, exactly like the real registry.
function makeReplayDouble({ enabled = true }: { enabled?: boolean } = {}) {
  const items: { seq: number; payload: unknown }[] = [];
  let active = false;
  return {
    open() {
      if (!enabled) return;
      active = true;
    },
    record(payload: unknown) {
      if (!enabled) return null;
      const seq = items.length + 1;
      items.push({ seq, payload });
      return seq;
    },
    setActive(value: boolean) {
      if (!enabled) return;
      active = value;
    },
    isActive() {
      if (!enabled) return false;
      return active;
    },
    attach(lastSeq: number, send: (p: unknown) => void) {
      // Real attach returns null when disabled; the production
      // attachClaudeSDKSession wrapper then coerces to lastSeq.
      if (!enabled) return lastSeq;
      let highest = lastSeq;
      for (const it of items) {
        if (it.seq > lastSeq) {
          send(it.payload);
          if (it.seq > highest) highest = it.seq;
        }
      }
      return highest;
    },
    get size() {
      return items.length;
    },
  };
}

const WS_OPEN_STATE = 1;

// Minimal raw-socket double matching the surface handleChatConnection touches.
function makeFakeWs() {
  const sent: any[] = [];
  const listeners: Record<string, ((arg: unknown) => void)[]> = {};
  return {
    readyState: WS_OPEN_STATE,
    sent,
    send(data: string) {
      sent.push(JSON.parse(data));
    },
    on(event: string, cb: (arg: unknown) => void) {
      (listeners[event] ||= []).push(cb);
    },
    emit(event: string, arg: unknown) {
      (listeners[event] || []).forEach((cb) => cb(arg));
    },
  };
}

// Build a full deps object; any function that must NOT be called on this path
// fails the test loudly if invoked.
function makeDeps(overrides: Record<string, unknown>) {
  const forbidden = (name: string) => () => {
    assert.fail(`${name} must not be called on the claude attach path`);
  };
  return {
    queryClaudeSDK: async () => {},
    spawnCursor: async () => {},
    queryCodex: async () => {},
    spawnAntigravity: async () => {},
    spawnOpenCode: async () => {},
    getSessionProvider: () => null,
    abortClaudeSDKSession: forbidden('abortClaudeSDKSession'),
    abortCursorSession: () => false,
    abortCodexSession: () => false,
    abortAntigravitySession: () => false,
    abortOpenCodeSession: () => false,
    resolveToolApproval: () => {},
    isClaudeSDKSessionActive: () => true,
    isCursorSessionActive: () => false,
    isCodexSessionActive: () => false,
    isAntigravitySessionActive: () => false,
    isOpenCodeSessionActive: () => false,
    // Default: a swap on the claude path is forbidden — the active-stream replay
    // path must NEVER swap. Tests that exercise the idle (legacy) path override
    // this with a recording stub.
    reconnectSessionWriter: forbidden('reconnectSessionWriter'),
    attachAntigravitySession: () => 0,
    attachClaudeSDKSession: () => 0,
    getPendingApprovalsForSession: () => [],
    getActiveClaudeSDKSessions: () => [],
    getActiveCursorSessions: () => [],
    getActiveCodexSessions: () => [],
    getActiveAntigravitySessions: () => [],
    getActiveOpenCodeSessions: () => [],
    ...overrides,
  } as unknown as Parameters<typeof handleChatConnection>[2];
}

// Wire a replay double into the deps so attachClaudeSDKSession/isClaudeSDKSessionActive
// read the same instance — the single-source-of-truth contract the production
// code relies on.
function depsForRegistry(
  reg: ReturnType<typeof makeReplayDouble>,
  extra: Record<string, unknown> = {},
) {
  return makeDeps({
    isClaudeSDKSessionActive: () => reg.isActive(),
    attachClaudeSDKSession: (_s: string, lastSeq: number, send: (p: unknown) => void) =>
      reg.attach(lastSeq, send),
    ...extra,
  });
}

function sendCheckStatus(
  ws: ReturnType<typeof makeFakeWs>,
  sessionId: string,
  lastSeq?: number,
) {
  sessionsDb.createSession(sessionId, 'claude', PROJECT_PATH);
  ws.emit(
    'message',
    JSON.stringify({
      type: 'check-session-status',
      provider: 'claude',
      sessionId,
      ...(lastSeq === undefined ? {} : { lastSeq }),
    }),
  );
}

// B-1660: the deltas end their line, so the replay masker holds nothing back. The
// held tail of a still-active run is never flushed by replay on its own (it may be
// a key prefix); the live masker releases it with what follows.
// (1) Disconnect mid text-stream → reconnect with lastSeq → only the delta is
// replayed, no duplication; the run is never swapped or aborted.
test('ADR-041: mid text-stream reconnect replays only seq>lastSeq, no swap/abort/dup', () => {
  const reg = makeReplayDouble();
  const sid = 'claude-live-text';
  reg.open();
  for (let i = 1; i <= 5; i += 1) {
    reg.record({ kind: 'stream_delta', content: `t${i}\n`, provider: 'claude', sequence: i });
  }

  const ws = makeFakeWs();
  handleChatConnection(ws as any, { user: { id: 1 } } as any, depsForRegistry(reg));

  // Client last saw seq 3 (the socket died after t3 reached it).
  sendCheckStatus(ws, sid, 3);

  const replayed = ws.sent.filter((m: any) => m.kind === 'stream_delta');
  assert.deepEqual(
    replayed.map((m: any) => m.content).join(''),
    // ADR-210: replay passes a display masker that may regroup deltas; the replayed TEXT is the contract.
    ['t4\n', 't5\n'].join(''),
    'only seq>lastSeq replayed — no duplicate (t1..t3 withheld), no gap',
  );

  const status = ws.sent.find((m: any) => m.type === 'session-status');
  assert.ok(status, 'session-status still returned');
  assert.equal(status.isProcessing, true, 'live session reported active');
  // forbidden() stubs for reconnectSessionWriter / abortClaudeSDKSession would
  // have thrown if the path called them.
  assert.equal(reg.isActive(), true, 'session left active (never aborted)');
});

// (2) Disconnect in the middle of a tool_use → the buffered tool_use/tool_result
// pair after lastSeq is replayed in order, still no swap.
test('ADR-041: reconnect mid tool_use replays the unseen tool_use + tool_result in order', () => {
  const reg = makeReplayDouble();
  const sid = 'claude-live-tool';
  reg.open();
  reg.record({ kind: 'stream_delta', content: 'before', provider: 'claude', sequence: 1 });
  reg.record({ kind: 'tool_use', toolName: 'Bash', toolId: 'tu1', provider: 'claude', sequence: 2 });
  reg.record({ kind: 'tool_result', toolId: 'tu1', provider: 'claude', sequence: 3 });
  reg.record({ kind: 'stream_delta', content: 'after', provider: 'claude', sequence: 4 });

  const ws = makeFakeWs();
  handleChatConnection(ws as any, { user: { id: 7 } } as any, depsForRegistry(reg));

  // Client saw only seq 1 (the text before the tool call) before disconnecting.
  sendCheckStatus(ws, sid, 1);

  const kinds = ws.sent
    .filter((m: any) => ['stream_delta', 'tool_use', 'tool_result'].includes(m.kind))
    .map((m: any) => m.kind)
    // ADR-210: the replay masker may release a held delta tail as one more
    // delta frame; only ADJACENT stream_delta frames are merged.
    .filter((kind: string, index: number, all: string[]) => !(kind === 'stream_delta' && all[index - 1] === 'stream_delta'));
  assert.deepEqual(
    kinds,
    ['tool_use', 'tool_result', 'stream_delta'],
    'unseen tool_use, its result, and the trailing delta replayed oldest-first',
  );
  // 'before' (seq 1) must NOT be replayed.
  assert.equal(
    ws.sent.some((m: any) => m.content === 'before'),
    false,
    'already-seen payload (seq<=lastSeq) not replayed',
  );
  assert.equal(reg.isActive(), true, 'still active mid tool_use — never aborted/swapped');
});

// (3) Multiple mirrors: two independent reconnecting sockets each get only their
// own delta relative to their own lastSeq; neither swaps the writer.
test('ADR-041: multiple mirrors each receive their own differential slice', () => {
  const reg = makeReplayDouble();
  const sid = 'claude-live-multi';
  reg.open();
  for (let i = 1; i <= 4; i += 1) {
    reg.record({ kind: 'stream_delta', content: `m${i}\n`, provider: 'claude', sequence: i });
  }

  // Mirror A reconnects having seen seq 1.
  const wsA = makeFakeWs();
  handleChatConnection(wsA as any, { user: { id: 1 } } as any, depsForRegistry(reg));
  sendCheckStatus(wsA, sid, 1);

  // Mirror B reconnects having seen seq 3.
  const wsB = makeFakeWs();
  handleChatConnection(wsB as any, { user: { id: 2 } } as any, depsForRegistry(reg));
  sendCheckStatus(wsB, sid, 3);

  assert.deepEqual(
    wsA.sent.filter((m: any) => m.kind === 'stream_delta').map((m: any) => m.content).join(''),
    // ADR-210: replay passes a display masker that may regroup deltas; the replayed TEXT is the contract.
    ['m2\n', 'm3\n', 'm4\n'].join(''),
    'mirror A gets seq>1',
  );
  assert.deepEqual(
    wsB.sent.filter((m: any) => m.kind === 'stream_delta').map((m: any) => m.content).join(''),
    // ADR-210: replay passes a display masker that may regroup deltas; the replayed TEXT is the contract.
    ['m4\n'].join(''),
    'mirror B gets seq>3',
  );
  assert.equal(reg.isActive(), true, 'shared live session untouched by either mirror');
});

// (4) Regression guard: an IDLE claude session (isActive=false) still takes the
// LEGACY path and swaps the writer via reconnectSessionWriter. The active-stream
// replay change must not have altered idle behaviour.
test('ADR-041: idle claude still swaps the writer (legacy path unchanged)', () => {
  let swapped = false;
  const reg = makeReplayDouble();
  // Session known to the registry but terminal/inactive.
  const sid = 'claude-idle';
  reg.open();
  reg.record({ kind: 'stream_delta', content: 'done', provider: 'claude', sequence: 1 });
  reg.setActive(false);

  const ws = makeFakeWs();
  const deps = depsForRegistry(reg, {
    reconnectSessionWriter: (s: string) => {
      assert.equal(s, sid);
      swapped = true;
      return true;
    },
  });

  handleChatConnection(ws as any, { user: { id: 1 } } as any, deps);
  sendCheckStatus(ws, sid, 0);

  assert.equal(swapped, true, 'idle claude path still calls reconnectSessionWriter (no regression)');
  const status = ws.sent.find((m: any) => m.type === 'session-status');
  assert.equal(status.isProcessing, false, 'idle session reported not processing');
});

// (5) Flag OFF: the registry is disabled → attach is a no-op (nothing replayed)
// and no `sequence` is ever stamped. The active session still reports processing
// and is still NOT swapped (veto holds independent of the flag).
test('ADR-041: SESSION_REGISTRY_claude off → no replay, no sequence, no swap', () => {
  const reg = makeReplayDouble({ enabled: false });
  const sid = 'claude-flag-off';
  // open()/record() are no-ops while disabled; the live run is still active per
  // the legacy isClaudeSDKSessionActive (which we force true to model an active
  // run whose registry is simply not engaged).
  reg.open();
  reg.record({ kind: 'stream_delta', content: 'x1', provider: 'claude' });

  const ws = makeFakeWs();
  const deps = depsForRegistry(reg, {
    // Active run, but the registry flag is off — model the legacy active state.
    isClaudeSDKSessionActive: () => true,
  });

  handleChatConnection(ws as any, { user: { id: 1 } } as any, deps);
  sendCheckStatus(ws, sid, 0);

  assert.equal(
    ws.sent.some((m: any) => m.kind === 'stream_delta'),
    false,
    'flag off → attach replays nothing',
  );
  assert.equal(
    ws.sent.some((m: any) => typeof m.sequence === 'number'),
    false,
    'flag off → no payload carries a sequence',
  );
  const status = ws.sent.find((m: any) => m.type === 'session-status');
  assert.ok(status, 'session-status still returned with flag off');
  assert.equal(status.isProcessing, true, 'active run still reported processing');
  // reconnectSessionWriter is forbidden() here (active run) — if the off-path had
  // wrongly attempted a swap on an active session it would have thrown.
});

// (6) B-736: an active session whose primary socket has already died must let the
// reconnecting socket reclaim the writer. Differential replay has to finish
// first so the new socket never observes live output before its missing gap.
test('B-736: orphaned active claude writer replays delta before one reclaim and stays processing', () => {
  const reg = makeReplayDouble();
  const sid = 'claude-orphaned-writer';
  const events: string[] = [];
  let reconnects = 0;
  reg.open();
  reg.record({ kind: 'stream_delta', content: 'seen', provider: 'claude', sequence: 1 });
  reg.record({ kind: 'stream_delta', content: 'missing-2\n', provider: 'claude', sequence: 2 });
  reg.record({ kind: 'stream_delta', content: 'missing-3\n', provider: 'claude', sequence: 3 });

  const ws = makeFakeWs();
  const deps = depsForRegistry(reg, {
    isPrimarySocketAlive: (s: string) => {
      assert.equal(s, sid);
      return false;
    },
    attachClaudeSDKSession: (s: string, lastSeq: number, send: (p: unknown) => void) => {
      assert.equal(s, sid);
      return reg.attach(lastSeq, (payload) => {
        events.push(`replay:${(payload as { content: string }).content}`);
        send(payload);
      });
    },
    reconnectSessionWriter: (s: string) => {
      assert.equal(s, sid);
      reconnects += 1;
      events.push('reconnect');
      return true;
    },
  });

  handleChatConnection(ws as any, { user: { id: 1 } } as any, deps);
  sendCheckStatus(ws, sid, 1);

  assert.deepEqual(events, ['replay:missing-2\n', 'replay:missing-3\n', 'reconnect']);
  assert.equal(reconnects, 1, 'orphaned writer is reclaimed exactly once');
  assert.deepEqual(
    ws.sent.filter((m: any) => m.kind === 'stream_delta').map((m: any) => m.content).join(''),
    // ADR-210: replay passes a display masker that may regroup deltas; the replayed TEXT is the contract.
    ['missing-2\n', 'missing-3\n'].join(''),
    'new socket receives only seq > lastSeq before the reclaim',
  );
  const status = ws.sent.find((m: any) => m.type === 'session-status');
  assert.equal(status.isProcessing, true, 'stream remains processing after writer reclaim');
  assert.equal(reg.isActive(), true, 'active stream is not aborted during reclaim');
});

// A failed reclaim must not undo the replay or report an active run as idle: the
// SDK can reject the swap after the previous socket was found dead.
test('B-736: failed orphaned-writer reclaim preserves replay and active status', () => {
  const reg = makeReplayDouble();
  const sid = 'claude-orphaned-reclaim-false';
  let reconnects = 0;
  reg.open();
  reg.record({ kind: 'stream_delta', content: 'old', provider: 'claude', sequence: 1 });
  reg.record({ kind: 'stream_delta', content: 'replayed\n', provider: 'claude', sequence: 2 });

  const ws = makeFakeWs();
  const deps = depsForRegistry(reg, {
    isPrimarySocketAlive: () => false,
    reconnectSessionWriter: () => {
      reconnects += 1;
      return false;
    },
  });

  handleChatConnection(ws as any, { user: { id: 1 } } as any, deps);
  sendCheckStatus(ws, sid, 1);

  assert.equal(reconnects, 1, 'failed reclaim is attempted once only');
  assert.deepEqual(
    ws.sent.filter((m: any) => m.kind === 'stream_delta').map((m: any) => m.content).join(''),
    // ADR-210: replay passes a display masker that may regroup deltas; the replayed TEXT is the contract.
    ['replayed\n'].join(''),
    'differential replay remains valid even when reclaim returns false',
  );
  const status = ws.sent.find((m: any) => m.type === 'session-status');
  assert.equal(status.isProcessing, true, 'failed reclaim does not mark the live stream idle');
  assert.equal(reg.isActive(), true, 'failed reclaim does not abort the stream');
});

// Keep the original no-swap veto explicit for the complementary live-primary
// case; a future refactor must not turn every active reconnect into a reclaim.
test('B-736: active claude session with live primary socket never swaps writer', () => {
  const reg = makeReplayDouble();
  const sid = 'claude-live-primary';
  let reconnects = 0;
  reg.open();
  reg.record({ kind: 'stream_delta', content: 'delta\n', provider: 'claude', sequence: 1 });

  const ws = makeFakeWs();
  const deps = depsForRegistry(reg, {
    isPrimarySocketAlive: () => true,
    reconnectSessionWriter: () => {
      reconnects += 1;
      return true;
    },
  });

  handleChatConnection(ws as any, { user: { id: 1 } } as any, deps);
  sendCheckStatus(ws, sid, 0);

  assert.equal(reconnects, 0, 'live primary socket keeps the active writer intact');
  assert.deepEqual(
    ws.sent.filter((m: any) => m.kind === 'stream_delta').map((m: any) => m.content).join(''),
    // ADR-210: replay passes a display masker that may regroup deltas; the replayed TEXT is the contract.
    ['delta\n'].join(''),
    'live-primary guard does not suppress differential replay',
  );
  const status = ws.sent.find((m: any) => m.type === 'session-status');
  assert.equal(status.isProcessing, true);
});

// B-1660 (review round 1): an unterminated tail held during an active run, joined mid-stream,
// then a live delta and `complete`. The ring is sequence-stamped (as bufferThenSend): the joiner replays the
// views the live chokepoint recorded. The tail reaches the
// joiner exactly once, masked with the rest of the key; the run's own viewer sees it once.
test('B-1660: an active claude run\'s unterminated tail reaches a joiner once, masked', async () => {
  const reg = makeReplayDouble();
  const sid = 'claude-b1660-unterminated-tail';
  sessionsDb.createSession(sid, 'claude', PROJECT_PATH);
  reg.open();
  const runSocket = makeFakeWs();
  const writer = new WebSocketWriter(runSocket as never, 1);
  let counter = 0;
  const live = (kind: string, content?: string) => {
    const payload: Record<string, unknown> = {
      id: `${sid}-${counter += 1}`, kind, sessionId: sid, provider: 'claude',
    };
    if (content !== undefined) payload.content = content;
    const seq = reg.record(payload);
    if (typeof seq === 'number') payload.sequence = seq;
    writer.send(payload);
  };
  // Fake token (github-token shape); its first 14 chars are held back, unterminated.
  live('stream_delta', 'the token is ghp_' + 'Ab1Ab1');
  live('stream_delta', 'Ab1A');

  const joiner = makeFakeWs();
  handleChatConnection(joiner as any, { user: { id: 2 } } as any, makeDeps({
    isClaudeSDKSessionActive: () => reg.isActive(),
    attachClaudeSDKSession: (_s: string, lastSeq: number, send: (p: unknown) => void) =>
      reg.attach(lastSeq, send),
    isPrimarySocketAlive: () => true,
  }));
  joiner.emit('message', JSON.stringify({
    type: 'check-session-status', provider: 'claude', sessionId: sid, lastSeq: 0,
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!JSON.stringify(joiner.sent).includes('ghp_'), 'replay never flushes the held prefix');

  live('stream_delta', 'b1Ab1Ab1Ab1Ab1Ab1Ab1Ab1Ab1Ab1 ok');
  live('complete');

  const textOf = (ws: ReturnType<typeof makeFakeWs>) =>
    ws.sent.filter((m: any) => m.kind === 'stream_delta').map((m: any) => m.content).join('');
  const expected = 'the token is [masked:github-token] ok';
  assert.equal(textOf(joiner), expected, 'joiner: tail once, masked, no gap');
  assert.equal(textOf(runSocket), expected, 'existing viewer: tail once, not twice');
  for (const ws of [joiner, runSocket]) {
    assert.ok(!/ghp_Ab1|b1Ab1Ab1Ab1/.test(JSON.stringify(ws.sent)), 'no raw prefix or suffix');
  }
});
