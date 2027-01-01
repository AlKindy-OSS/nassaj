/**
 * ADR-219 S1 delivery path — the resume turn goes through the normal provider
 * dispatch under the sanctioned internal-service principal (scheduled-message
 * pattern), the target owner's own identity and the target session's mode.
 */

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { getConnection, type PeerMessageRow } from '@/modules/database/index.js';

import { HARNESS_AVAILABILITY_KEY, OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../../shared/harness-availability.contract.js';
import { createPeerDeliveryTurn, PEER_DELIVERY_TURN, readPeerDeliveryTurn } from '../peer-run.js';
import { createPeerTurnRunner, peerTurnMaxMs, type PeerTurnRunnerDependencies } from '../peer-turn-runner.js';

type Writer = { send(payload: unknown): void };
/** Claude's row of the adapter table, as far as the runner reads it. */
const claude = (over: Partial<PeerTurnRunnerDependencies<Writer>['adapters'][string]> = {}) => ({
  claude: { commandType: 'claude-command', isUnsupportedPath: () => false, abort: () => undefined, ...over },
});
const row = { id: 'pm_x', to_user_id: 7, to_session_id: 'sess-b', attempts: 1, updated_at: 123 } as PeerMessageRow;
const user = { id: 7, role: 'user', authorization_generation: 3, status: 'active' };

function deps(overrides: Partial<PeerTurnRunnerDependencies<Writer>> = {}) {
  const calls: Array<{ data: Record<string, any>; userId: number; principal: Record<string, unknown> }> = [];
  const base: PeerTurnRunnerDependencies<Writer> = {
    getUser: () => user,
    getSession: () => ({ project_path: '/var/tmp/proj', provider: 'claude' }),
    createWriter: () => ({ send: () => undefined }),
    dispatchProviderCommand: async (_type, data, writer, userId, principal) => {
      calls.push({ data, userId, principal: principal as Record<string, unknown> });
      const turn = readPeerDeliveryTurn(data.options);
      if (turn) turn.consumed = true;
      writer.send({ kind: 'complete', success: true });
    },
    acquireWriterLease: async () => ({ release: () => undefined }),
    runOutsideWriterContext: (fn) => fn(),
    adapters: claude(),
    ...overrides,
  };
  return { base, calls };
}

const newTurn = () => createPeerDeliveryTurn({ peerMessageId: row.id, chainId: 'pc', hop: 1, ref: 'REF', fromMode: 'prompting', wrapped: 'W', onResult: () => undefined });

test('dispatches as the target owner with an internal_service principal bound to the row', async () => {
  const { base, calls } = deps();
  const outcome = await createPeerTurnRunner(base)(row, newTurn(), 'bypassPermissions', 7);
  assert.deepEqual(outcome, { started: true, code: null, permanent: false });
  const [call] = calls;
  assert.equal(call!.userId, 7);
  assert.equal(call!.principal.authenticationKind, 'internal_service');
  assert.equal(call!.principal.authenticationCredentialId, 'peer-message:pm_x');
  assert.equal(call!.principal.authorizationGeneration, 3);
  assert.equal(call!.data.command, 'W');
  assert.equal(call!.data.options.sessionId, 'sess-b', 'a resume turn of the target');
  assert.equal(call!.data.options.permissionMode, 'bypassPermissions', 'the gate\'s single mode read');
  assert.equal(call!.data.options.clientMsgId, 'peer:pm_x:123', 'unique per claim');
  assert.ok(call!.data.options[PEER_DELIVERY_TURN], 'the descriptor rides under the Symbol key');
  assert.equal(JSON.parse(JSON.stringify(call!.data.options))[String(PEER_DELIVERY_TURN)], undefined);
});

test('refuses before dispatch: unsupported path, inactive owner, missing session (all permanent)', async () => {
  for (const [overrides, code] of [
    [{ adapters: claude({ isUnsupportedPath: () => true }) }, 'unsupported_dispatch_path'],
    [{ getUser: () => ({ ...user, status: 'disabled' }) }, 'target_owner_inactive'],
    [{ getSession: () => null }, 'session_unavailable'],
  ] as const) {
    const { base, calls } = deps(overrides as Partial<PeerTurnRunnerDependencies<Writer>>);
    assert.deepEqual(await createPeerTurnRunner(base)(row, newTurn(), 'bypassPermissions', 7), { started: false, code, permanent: true });
    assert.equal(calls.length, 0);
  }
});

test('update maintenance and a not-consumed turn are retryable not-started outcomes', async () => {
  const closed = deps({ acquireWriterLease: async () => { throw new Error('update_maintenance_active'); } });
  assert.deepEqual(await createPeerTurnRunner(closed.base)(row, newTurn(), 'bypassPermissions', 7),
    { started: false, code: 'update_maintenance_active', permanent: false });
  const busy = deps({ dispatchProviderCommand: async (_t, _d, writer) => {
    writer.send({ kind: 'error', code: 'session_busy', notStarted: true });
  } });
  assert.deepEqual(await createPeerTurnRunner(busy.base)(row, newTurn(), 'bypassPermissions', 7), { started: false, code: 'session_busy', permanent: false });
});

test('B-2259: a relay turn gets an hour by default and honors an explicit time limit', () => {
  assert.equal(peerTurnMaxMs({}), 60 * 60_000);
  assert.equal(peerTurnMaxMs({ NASSAJ_PEER_RELAY_TURN_MAX_MS: '0' }), 60 * 60_000);
  assert.equal(peerTurnMaxMs({ NASSAJ_PEER_RELAY_TURN_MAX_MS: '900000' }), 15 * 60_000);
});

test('B-2259: an unlimited run never schedules an overflowing timer', async () => {
  let stopped = false;
  const { base } = deps({ maxTurnMs: Number.POSITIVE_INFINITY, adapters: claude({ abort: () => { stopped = true; } }),
    dispatchProviderCommand: async (_type, data) => {
      readPeerDeliveryTurn(data.options)!.consumed = true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    } });
  const outcome = await createPeerTurnRunner(base)(row, newTurn(), 'default', 7);
  assert.equal(stopped, false);
  assert.equal(outcome.code, null);
});

test('T-2289: one runner applies new settings only when its next turn starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = 0;
  const setLimit = (turnMaxMinutes: number | null) => getConnection().prepare(
    "INSERT INTO app_config(key, value) VALUES ('peer_relay_turn_budget', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(JSON.stringify({ turnBudgetUsd: 3, turnMaxMinutes }));
  const { base } = deps({ env: {}, adapters: claude({ abort: () => { aborted++; } }),
    dispatchProviderCommand: async (_type, data) => {
      readPeerDeliveryTurn(data.options)!.consumed = true;
      setLimit(1);
      t.mock.timers.tick(60_000);
    } });
  const run = createPeerTurnRunner(base);
  setLimit(null);
  assert.equal((await run(row, newTurn(), 'default', 7)).code, null);
  assert.equal(aborted, 0);
  assert.equal((await run(row, newTurn(), 'default', 7)).code, 'wall_clock_cap');
  assert.equal(aborted, 1);
  setLimit(60);
});

test('qa م-6: the wall-clock cap stops the turn; qa م-3: peer_delivery_unavailable is permanent', async () => {
  const aborted: string[] = [];
  const slow = deps({ maxTurnMs: 20, adapters: claude({ abort: (sid) => { aborted.push(sid); } }),
    dispatchProviderCommand: async (_t, data) => {
      const turn = readPeerDeliveryTurn(data.options);
      if (turn) turn.consumed = true;
      await new Promise((resolve) => setTimeout(resolve, 60));
    } });
  const outcome = await createPeerTurnRunner(slow.base)(row, newTurn(), 'default', 7);
  assert.deepEqual(aborted, ['sess-b']);
  assert.deepEqual(outcome, { started: true, code: 'wall_clock_cap', permanent: false });
  const native = deps({ dispatchProviderCommand: async (_t, _d, writer) => {
    writer.send({ kind: 'complete', code: 'peer_delivery_unavailable', notStarted: true });
  } });
  assert.deepEqual(await createPeerTurnRunner(native.base)(row, newTurn(), 'default', 7),
    { started: false, code: 'peer_delivery_unavailable', permanent: true });
});

test('coordinator 3c: every frame of the delivery carries the server marker; the proof ref is stripped', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const marked = deps({ createWriter: () => ({ send: (p: unknown) => { seen.push(p as Record<string, unknown>); } }),
    dispatchProviderCommand: async (_t, data, writer) => {
      const turn = readPeerDeliveryTurn(data.options);
      if (turn) turn.consumed = true;
      writer.send({ kind: 'text', role: 'assistant', content: 'PELICAN', peerProofRef: 'REF' });
      writer.send({ type: 'session-agents' });
      writer.send({ kind: 'complete', success: true });
    } });
  await createPeerTurnRunner(marked.base)(row, newTurn(), 'bypassPermissions', 7);
  assert.deepEqual(seen.map((f) => f.peerDeliveryId ?? null), ['pm_x', null, 'pm_x']);
  assert.equal(seen[0]!.peerProofRef, undefined);
});

test('a refused launch of the run user is permanent (credential, workspace, shared resume); nothing else runs', async () => {
  const row = { id: 'pm_r', to_user_id: 1, to_session_id: 'sess-r', attempts: 1, updated_at: 1 } as PeerMessageRow;
  for (const code of ['CREDENTIAL_NOT_LINKED', 'session_workspace_forbidden', 'shared_writing_forbidden',
    'shared_write_transcript_conflict', 'shared_write_transcript_unavailable']) {
    const users: number[] = [];
    const run = createPeerTurnRunner({
      getUser: (id) => ({ id, role: 'user', authorization_generation: 1, status: 'active' }),
      getSession: () => ({ project_path: '/var/tmp/x', provider: 'claude' }),
      createWriter: () => ({ send: () => undefined }),
      dispatchProviderCommand: async (_t, data, writer, userId) => {
        users.push(userId);
        assert.ok(readPeerDeliveryTurn(data.options));
        writer.send({ kind: 'complete', success: false, notStarted: true, code });
      },
      acquireWriterLease: async () => ({ release: () => undefined }),
      runOutsideWriterContext: (fn) => fn(),
      adapters: claude(),
    });
    const turn = createPeerDeliveryTurn({ peerMessageId: 'pm_r', chainId: 'pc', hop: 1, ref: 'R', fromMode: 'prompting',
      wrapped: 'W', onResult: () => undefined });
    assert.deepEqual(await run(row, turn, 'default', 1), { started: false, code, permanent: true }, code);
    assert.deepEqual(users, [1], 'one launch, as the run user only');
  }
});

// ── ADR-258 C3 (T-2231): a peer turn to a harness the owner turned off ends permanently ──

function storeAvailability(value: string | null) {
  const db = getConnection();
  if (value === null) db.prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
  else db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(HARNESS_AVAILABILITY_KEY, value);
}

test('A8: a turned-off target harness ends permanently before the lease, never as update maintenance', async () => {
  storeAvailability(JSON.stringify({
    disabled: ['claude'], defaultHarness: OWNER_TOGGLEABLE_HARNESS_IDS.find(id => id !== 'claude'), revision: 1,
  }));
  try {
    const closed = deps({ acquireWriterLease: async () => { throw new Error('update_maintenance_active'); } });
    assert.deepEqual(await createPeerTurnRunner(closed.base)(row, newTurn(), 'bypassPermissions', 7),
      { started: false, code: 'harness_disabled', permanent: true });
    assert.equal(closed.calls.length, 0);
    storeAvailability('{corrupt');
    const open = deps();
    assert.deepEqual(await createPeerTurnRunner(open.base)(row, newTurn(), 'bypassPermissions', 7),
      { started: false, code: 'harness_availability_unavailable', permanent: false });
  } finally {
    storeAvailability(null);
  }
});

test('A8: a harness_disabled terminal frame from dispatch is a permanent code', async () => {
  const refused = deps({ dispatchProviderCommand: async (_t, _d, writer) => {
    writer.send({ kind: 'complete', code: 'harness_disabled', notStarted: true });
  } });
  assert.deepEqual(await createPeerTurnRunner(refused.base)(row, newTurn(), 'bypassPermissions', 7),
    { started: false, code: 'harness_disabled', permanent: true });
});

test('ADR-280: the message type and the stop are the target harness\'s own; a harness with no adapter is refused', async () => {
  const seen: string[] = [];
  const codex = { commandType: 'codex-command', isUnsupportedPath: () => false, abort: (id: string) => { seen.push(`abort ${id}`); } };
  const { base } = deps({ maxTurnMs: 10, adapters: { ...claude(), codex }, getSession: () => ({ project_path: '/p', provider: 'codex' }),
    dispatchProviderCommand: async (type, data) => {
      seen.push(type);
      readPeerDeliveryTurn(data.options)!.consumed = true;
      await new Promise((resolve) => setTimeout(resolve, 40));
    } });
  assert.equal((await createPeerTurnRunner(base)(row, newTurn(), 'default', 7)).code, 'wall_clock_cap');
  assert.deepEqual(seen, ['codex-command', 'abort sess-b']);
  const none = deps({ getSession: () => ({ project_path: '/p', provider: 'opencode' }) });
  assert.deepEqual(await createPeerTurnRunner(none.base)(row, newTurn(), 'default', 7),
    { started: false, code: 'session_unavailable', permanent: true });
});

test('ADR-280: viewers of a busy session see no error frame from a message that waits', async () => {
  const seen: unknown[] = [];
  const { base } = deps({ createWriter: () => ({ send: (payload) => { seen.push(payload); } }),
    dispatchProviderCommand: async (_t, _d, writer) => { writer.send({ kind: 'error', code: 'session_busy' }); } });
  assert.equal((await createPeerTurnRunner(base)(row, newTurn(), 'default', 7)).code, 'session_busy');
  assert.deepEqual(seen, []);
});

/** A turn at its time cap whose stop answers `answers` in order (the last one repeats); it runs until `end()`. */
function stubbornTurn(t: TestContext, answers: Array<() => unknown>) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logged: Array<Record<string, unknown>> = [];
  for (const level of ['warn', 'error'] as const) t.mock.method(console, level, (line: string) => { logged.push({ level, ...JSON.parse(line) }); });
  const stops: unknown[][] = [];
  let end!: () => void;
  const { base } = deps({ maxTurnMs: 1000,
    adapters: claude({ abort: (...args: unknown[]) => { stops.push(args); return answers[Math.min(stops.length, answers.length) - 1]!(); } }),
    dispatchProviderCommand: async (_t, data) => {
      readPeerDeliveryTurn(data.options)!.consumed = true;
      await new Promise<void>((resolve) => { end = resolve; });
    } });
  const done = createPeerTurnRunner(base)(row, newTurn(), 'default', 7);
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await new Promise((resolve) => setImmediate(resolve)); };
  return { logged, stops, done, tick, end: () => end() };
}

const rejects = async () => { throw new Error('interrupt failed'); };
const notAborted = async () => ({ aborted: false, reason: 'interrupt() failed' });

test('B-2322: a stop that fails at the time cap is logged and tried again until it works', async (t) => {
  const { logged, stops, done, tick, end } = stubbornTurn(t, [rejects, notAborted, () => false, async () => ({ aborted: true })]);
  await tick(1000);
  assert.equal(stops.length, 1);
  for (let i = 0; i < 6; i++) await tick(5000);
  assert.equal(stops.length, 4, 'tried again until it was stopped, then no more');
  assert.ok(stops.every(([id, key]) => id === 'sess-b' && key === 'peer:pm_x:123'), 'only ever this turn, never a later one there');
  assert.deepEqual(logged.map((l) => [l.level, l.msg, l.id, l.attempt]),
    [1, 2, 3].map((n) => ['warn', 'peer relay turn stop failed', 'pm_x', n]));
  end();
  assert.equal((await done).code, 'wall_clock_cap');
});

test('B-2322: a stop that keeps failing is given up after a few tries, with an error in the log', async (t) => {
  const { logged, stops, done, tick, end } = stubbornTurn(t, [notAborted]);
  await tick(1000);
  for (let i = 0; i < 20; i++) await tick(5000);
  assert.equal(stops.length, 4);
  assert.deepEqual(logged.map((l) => l.level), ['warn', 'warn', 'warn', 'error']);
  end();
  await done;
});

test('B-2322: nothing is stopped again once the turn ended, or when another turn runs there by now', async (t) => {
  const ended = stubbornTurn(t, [notAborted]);
  await ended.tick(1000);
  ended.end();
  await ended.done;
  await ended.tick(60_000);
  assert.equal(ended.stops.length, 1);
  t.mock.timers.reset();
  t.mock.restoreAll();
  const replaced = stubbornTurn(t, [async () => ({ aborted: false, staleTarget: true })]);
  await replaced.tick(1000);
  await replaced.tick(60_000);
  assert.deepEqual([replaced.stops.length, replaced.logged.length], [1, 0]);
  replaced.end();
  await replaced.done;
});

test('B-2321: viewers see one reason when the time limit stops a reply, none before it starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const consumed of [false, true]) {
    const seen: any[] = [];
    const { base } = deps({ maxTurnMs: 10, createWriter: () => ({ send: (p) => { seen.push(p); } }),
      dispatchProviderCommand: async (_type, data) => {
        readPeerDeliveryTurn(data.options)!.consumed = consumed;
        t.mock.timers.tick(20);
      } });
    await createPeerTurnRunner(base)(row, newTurn(), 'default', 7);
    assert.deepEqual(seen.map(p => [p.kind, p.noticeCode, p.noticeReason, p.sessionId, p.provider, p.peerDeliveryId]),
      consumed ? [['notice', 'peer_time_limit', 'wall_clock_cap', 'sess-b', 'claude', 'pm_x']] : []);
  }
});
