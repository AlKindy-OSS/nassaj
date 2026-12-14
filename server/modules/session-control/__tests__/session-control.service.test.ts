/**
 * ADR-254 (T-2209) — the agent session-control service over fake gates: input
 * validation, identity, origin gating, the per-target write gate (not_found, no
 * existence leak), self rules, stop/close/reopen semantics and the audit row.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
  controlSessions,
  createSessionControlOriginGuard,
  type SessionControlDependencies,
  type SessionControlRun,
  type StopOutcome,
} from '../index.js';

type AuditRow = { userId: number } & Record<string, unknown>;

function world() {
  const state = {
    writable: new Set(['s-a', 's-b', 's-self']),
    closed: new Map<string, number>(),
    stopOutcome: new Map<string, StopOutcome>(),
    stops: [] as Array<[string, number]>,
    canWriteCalls: 0,
    notified: [] as string[],
    audits: [] as AuditRow[],
    principalCurrent: true,
  };
  const deps: SessionControlDependencies = {
    canWrite: (id, userId) => { state.canWriteCalls += 1; return userId === 7 && state.writable.has(id); },
    isPrincipalCurrent: () => state.principalCurrent,
    stopTurn: async (id, userId) => {
      state.stops.push([id, userId]);
      return state.stopOutcome.get(id) ?? { stopped: false, code: 'not_running' };
    },
    isClosed: (id) => state.closed.has(id),
    closeSession: (id, userId) => { if (!state.closed.has(id)) state.closed.set(id, userId); },
    reopenSession: (id) => { state.closed.delete(id); },
    getProvider: () => 'codex',
    notifyChanged: (id) => { state.notified.push(id); },
    audit: (userId, metadata) => { state.audits.push({ userId, ...metadata }); },
  };
  return { state, deps };
}

const run = (overrides: Partial<SessionControlRun> = {}): SessionControlRun => ({
  userId: 7, principal: null, liveSessionId: () => 's-self', originDenial: () => null, ...overrides,
});

const refused = (result: Awaited<ReturnType<typeof controlSessions>>) => (result.ok ? null : result.code);

test('malformed or empty ids reject the whole batch before any gate runs', async () => {
  const cases: unknown[] = [
    { session_ids: [], action: 'stop' },
    { session_ids: [''], action: 'close' },
    { session_ids: ['s-a', ''], action: 'close' },
    { session_ids: ['../etc'], action: 'close' },
    { session_ids: ['has space'], action: 'close' },
    { session_ids: ['x'.repeat(129)], action: 'close' },
    { session_ids: Array.from({ length: 21 }, (_, i) => `s-${i}`), action: 'close' },
    { session_ids: 's-a', action: 'close' },
    { session_ids: [42], action: 'close' },
    { session_ids: ['s-a'], action: 'delete' },
    { session_ids: ['s-a'], action: 'close', reason: 'r'.repeat(301) },
    { session_ids: ['s-a'], action: 'close', reason: 5 },
    null,
  ];
  for (const input of cases) {
    const { state, deps } = world();
    const result = await controlSessions(input, run(), deps);
    assert.equal(refused(result), 'invalid_input', JSON.stringify(input));
    assert.equal(state.canWriteCalls, 0, 'no gate is asked for a malformed batch');
    assert.deepEqual([state.stops, state.audits, [...state.closed]], [[], [], []]);
  }
});

test('ids are deduplicated in order', async () => {
  const { deps } = world();
  const result = await controlSessions({ session_ids: ['s-b', 's-a', 's-b'], action: 'close' }, run(), deps);
  assert.ok(result.ok);
  assert.deepEqual(result.results.map((entry) => entry.id), ['s-b', 's-a']);
});

test('no server-held user (null or non-positive) rejects the batch', async () => {
  for (const userId of [null, 0, -3]) {
    const { state, deps } = world();
    const result = await controlSessions({ session_ids: ['s-a'], action: 'close' }, run({ userId }), deps);
    assert.equal(refused(result), 'unauthenticated');
    assert.equal(state.canWriteCalls, 0);
  }
});

test('a principal that is no longer current rejects the batch before any effect', async () => {
  const { state, deps } = world();
  state.principalCurrent = false;
  const result = await controlSessions({ session_ids: ['s-a'], action: 'close' }, run(), deps);
  assert.equal(refused(result), 'identity_changed');
  assert.equal(state.closed.size, 0);
});

test('an origin denial (peer hop, wake-up, foreign steer) refuses the batch and is audited', async () => {
  for (const code of ['hop_denied', 'origin_denied'] as const) {
    const { state, deps } = world();
    const result = await controlSessions({ session_ids: ['s-a'], action: 'stop_and_close' },
      run({ originDenial: () => code }), deps);
    assert.equal(refused(result), code);
    assert.deepEqual([state.stops, [...state.closed]], [[], []]);
    assert.deepEqual(state.audits.map((row) => row.result), [code]);
  }
});

test('a session in a project the user cannot write answers not_found, like an unknown id', async () => {
  const { state, deps } = world();
  const result = await controlSessions({ session_ids: ['s-foreign', 'no-such-id'], action: 'stop_and_close' },
    run(), deps);
  assert.ok(result.ok);
  assert.deepEqual(result.results, [
    { id: 's-foreign', ok: false, code: 'not_found' },
    { id: 'no-such-id', ok: false, code: 'not_found' },
  ]);
  assert.deepEqual(state.stops, []);
});

test('membership revoked between two calls: the second call is refused', async () => {
  const { state, deps } = world();
  const first = await controlSessions({ session_ids: ['s-a'], action: 'close' }, run(), deps);
  assert.ok(first.ok && first.results[0].ok);
  state.writable.delete('s-a');
  const second = await controlSessions({ session_ids: ['s-a'], action: 'reopen' }, run(), deps);
  assert.ok(second.ok);
  assert.deepEqual(second.results, [{ id: 's-a', ok: false, code: 'not_found' }]);
  assert.equal(state.closed.has('s-a'), true, 'the session stays closed');
});

test('self: stop and stop_and_close are refused, close and reopen are allowed', async () => {
  const { state, deps } = world();
  for (const action of ['stop', 'stop_and_close']) {
    const result = await controlSessions({ session_ids: ['s-self'], action }, run(), deps);
    assert.ok(result.ok);
    assert.deepEqual(result.results, [{ id: 's-self', ok: false, code: 'self_target' }]);
  }
  assert.deepEqual(state.stops, []);
  const closed = await controlSessions({ session_ids: ['s-self'], action: 'close' }, run(), deps);
  assert.ok(closed.ok);
  assert.deepEqual(closed.results, [{ id: 's-self', ok: true, closed: true }]);
  const reopened = await controlSessions({ session_ids: ['s-self'], action: 'reopen' }, run(), deps);
  assert.ok(reopened.ok);
  assert.deepEqual(reopened.results, [{ id: 's-self', ok: true, closed: false }]);
});

test('self is read live at call time (a new session gets its id after init)', async () => {
  const { deps } = world();
  let live: string | null = null;
  const lateRun = run({ liveSessionId: () => live });
  live = 's-self';
  const result = await controlSessions({ session_ids: ['s-self'], action: 'stop' }, lateRun, deps);
  assert.ok(result.ok);
  assert.equal(result.results[0].code, 'self_target');
});

test('stop: not running is ok with stopped:false; a refusal or stale turn is reported', async () => {
  const { state, deps } = world();
  state.stopOutcome.set('s-b', { stopped: false, code: 'stop_forbidden' });
  const result = await controlSessions({ session_ids: ['s-a', 's-b'], action: 'stop' }, run(), deps);
  assert.ok(result.ok);
  assert.deepEqual(result.results, [
    { id: 's-a', ok: true, stopped: false, code: 'not_running' },
    { id: 's-b', ok: false, stopped: false, code: 'stop_forbidden' },
  ]);
  assert.deepEqual(state.stops, [['s-a', 7], ['s-b', 7]], 'the stop runs as the real user');
  state.stopOutcome.set('s-a', { stopped: false, code: 'turn_changed' });
  const stale = await controlSessions({ session_ids: ['s-a'], action: 'stop' }, run(), deps);
  assert.ok(stale.ok);
  assert.deepEqual(stale.results, [{ id: 's-a', ok: false, stopped: false, code: 'turn_changed' }]);
});

test('stop_and_close: a failed stop leaves the session open (stop_failed)', async () => {
  const { state, deps } = world();
  state.stopOutcome.set('s-a', { stopped: false, code: 'stop_forbidden' });
  state.stopOutcome.set('s-b', { stopped: true, code: null });
  const result = await controlSessions({ session_ids: ['s-a', 's-b'], action: 'stop_and_close' }, run(), deps);
  assert.ok(result.ok);
  assert.deepEqual(result.results, [
    { id: 's-a', ok: false, stopped: false, closed: false, code: 'stop_failed', detail: 'stop_forbidden' },
    { id: 's-b', ok: true, stopped: true, closed: true },
  ]);
  assert.equal(state.closed.has('s-a'), false);
  assert.equal(state.closed.get('s-b'), 7);
});

test('stop_and_close on an idle session closes it (not_running is not a failure)', async () => {
  const { state, deps } = world();
  const result = await controlSessions({ session_ids: ['s-a'], action: 'stop_and_close' }, run(), deps);
  assert.ok(result.ok);
  assert.deepEqual(result.results, [{ id: 's-a', ok: true, stopped: false, closed: true }]);
  assert.equal(state.closed.get('s-a'), 7);
});

test('close and reopen are idempotent; closed_by is the real user and never overwritten', async () => {
  const { state, deps } = world();
  state.closed.set('s-b', 3);
  const result = await controlSessions({ session_ids: ['s-a', 's-b'], action: 'close' }, run(), deps);
  assert.ok(result.ok);
  assert.deepEqual(result.results, [
    { id: 's-a', ok: true, closed: true },
    { id: 's-b', ok: true, closed: true, code: 'already_closed' },
  ]);
  assert.equal(state.closed.get('s-a'), 7, 'closed_by is the requesting user, never 0');
  assert.equal(state.closed.get('s-b'), 3, 'the original closer is kept');
  assert.deepEqual(state.notified, ['s-a'], 'only a real change is broadcast');
  const reopen = await controlSessions({ session_ids: ['s-a', 's-self'], action: 'reopen' }, run(), deps);
  assert.ok(reopen.ok);
  assert.deepEqual(reopen.results, [
    { id: 's-a', ok: true, closed: false },
    { id: 's-self', ok: true, closed: false, code: 'already_open' },
  ]);
});

test('a batch with mixed results: targets are independent; one audit row per target', async () => {
  const { state, deps } = world();
  state.stopOutcome.set('s-a', { stopped: true, code: null });
  const result = await controlSessions({ session_ids: ['s-a', 'ghost', 's-self'], action: 'stop', reason: 'user asked' },
    run(), deps);
  assert.ok(result.ok);
  assert.equal(result.action, 'stop');
  assert.deepEqual(result.results, [
    { id: 's-a', ok: true, stopped: true },
    { id: 'ghost', ok: false, code: 'not_found' },
    { id: 's-self', ok: false, code: 'self_target' },
  ]);
  const reason = { reason_sha256: createHash('sha256').update('user asked').digest('hex'), reason_length: 10 };
  assert.deepEqual(state.audits, [
    { userId: 7, action: 'stop', session_id: 's-a', via_session_id: 's-self', ...reason, result: 'ok' },
    { userId: 7, action: 'stop', session_id: 'ghost', via_session_id: 's-self', ...reason, result: 'not_found' },
    { userId: 7, action: 'stop', session_id: 's-self', via_session_id: 's-self', ...reason, result: 'self_target' },
  ]);
});

test('C1: the audit row never holds the reason text, only its hash and length', async () => {
  const secret = 'close it, my token is sk-ant-oat01-SECRET and my phone is +966500000000';
  for (const action of ['close', 'stop_and_close']) {
    const { state, deps } = world();
    await controlSessions({ session_ids: ['s-a', 'ghost'], action, reason: secret }, run(), deps);
    const refusedRun = run({ originDenial: () => 'origin_denied' });
    await controlSessions({ session_ids: ['s-b'], action, reason: secret }, refusedRun, deps);
    assert.equal(state.audits.length, 3);
    const stored = JSON.stringify(state.audits);
    assert.doesNotMatch(stored, /SECRET|966500000000|my token/u, 'no raw reason in audit metadata');
    for (const row of state.audits) {
      assert.equal(row.reason_sha256, createHash('sha256').update(secret).digest('hex'));
      assert.equal(row.reason_length, secret.length);
      assert.equal('reason' in row, false);
    }
  }
  const { state, deps } = world();
  await controlSessions({ session_ids: ['s-a'], action: 'close' }, run(), deps);
  assert.deepEqual([state.audits[0].reason_sha256, state.audits[0].reason_length], [null, null]);
});

test('a failing dependency fails that target only, with a generic code', async () => {
  const { state, deps } = world();
  const broken = { ...deps, closeSession: (id: string, userId: number) => {
    if (id === 's-a') throw new Error('SQLITE_BUSY at /secret/path');
    deps.closeSession(id, userId);
  } };
  const result = await controlSessions({ session_ids: ['s-a', 's-b'], action: 'close' }, run(), broken);
  assert.ok(result.ok);
  assert.deepEqual(result.results, [
    { id: 's-a', ok: false, code: 'internal_error' },
    { id: 's-b', ok: true, closed: true },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /secret|SQLITE/u);
  assert.equal(state.closed.get('s-b'), 7);
});

test('origin guard: peer hop, a fired wake-up and a foreign steer each deny; a human turn does not', () => {
  assert.equal(createSessionControlOriginGuard({ peerHop: 0, foreignSteerInjected: () => false }).denial(), null);
  assert.equal(createSessionControlOriginGuard({ peerHop: 1, foreignSteerInjected: () => false }).denial(), 'hop_denied');
  const woken = createSessionControlOriginGuard({ peerHop: 0, foreignSteerInjected: () => false });
  woken.noteScheduledTurn();
  assert.equal(woken.denial(), 'origin_denied');
  assert.equal(createSessionControlOriginGuard({ peerHop: 0, foreignSteerInjected: () => true }).denial(), 'origin_denied');
  const broken = createSessionControlOriginGuard({ peerHop: 0, foreignSteerInjected: () => { throw new Error('x'); } });
  assert.equal(broken.denial(), 'origin_denied', 'fails closed');
});
