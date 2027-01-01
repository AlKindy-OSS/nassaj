/**
 * qa-critic audit of T-2208 (2026-12-14) — fixes H1, M1, M2, M3, L3, L5, L7 over the
 * REAL repository, ledger, proof scan, steer controller and dispatcher. The CLI is
 * simulated as in peer-live-steer.acceptance.test.ts.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import { closedSessionsDb, getConnection, peerMessagesDb } from '@/modules/database/index.js';
import { createSteerRun, type SteerItem } from '@/modules/session-steer/index.js';

import { createPeerDispatcher, type PeerDispatcherDependencies, type PeerTurnOutcome } from '../peer-dispatcher.js';
import { parkPeerRowsAfterHumanStop, releaseParkedPeerRowsForTurn, resetPeerParkForTests } from '../peer-park.js';
import { enqueuePeerMessage, observePeerRunMessage, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { setPeerTurnBudgetUsd } from '../peer-turn-budget.js';
import { createPeerDeliveryTurn, createPeerRunState, markPeerRunEnded, type PeerDeliveryTurn } from '../peer-run.js';
import type { PeerSteerTarget } from '../peer-steer.js';
import { NON_USER_SOURCE_PREFIX } from '../peer-wire.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));

let world: PeerWorld;
// T-2214: the steer guard reads the owner's stored cap, not a constant (default 5);
// these cases pin it at 1.50 so the totals below trip it.
before(async () => { world = await createPeerWorld(); assert.equal(setPeerTurnBudgetUsd(1.5).ok, true); });
after(async () => { await world.close(); });

const INTERACTIVE = { authenticationKind: 'session' };
let live = new Set<string>();
let target: PeerSteerTarget | null = null;
let interrupts: string[] = [];
let endRun: () => void = () => undefined;
let resumed: string[] = [];
let now = Date.now();

const resumeTurn = (row: { to_session_id: string }, turn: PeerDeliveryTurn): PeerTurnOutcome => {
  resumed.push(row.to_session_id);
  turn.consumed = true;
  fs.appendFileSync(world.transcript(row.to_session_id), `${JSON.stringify({ ...fixture.syntheticUserLine,
    sessionId: row.to_session_id, message: { role: 'user', content: NON_USER_SOURCE_PREFIX + turn.wrapped } })}\n`);
  turn.onResult({ subtype: 'success', totalCostUsd: 3.4, isError: false });
  return { started: true, code: null, permanent: false };
};

function dispatcher(env: NodeJS.ProcessEnv = world.env, hooks: { onLedger?: () => void } = {},
  overrides: Partial<PeerDispatcherDependencies> = {}) {
  const deps = buildPeerDispatcherDependencies({
    env, isSessionRunLive: (sessionId) => live.has(sessionId), harnessReachable: async () => true,
    ledgerCostUsd: async () => { hooks.onLedger?.(); return null; },
    runTurn: async (row, turn) => resumeTurn(row, turn),
    findSteerTarget: (sessionId) => (live.has(sessionId) && sessionId === world.b ? target : null),
  });
  return createPeerDispatcher({ ...deps, now: () => now, ...overrides });
}

/** A live run of sess-b as claude-sdk.js arms it: human-started, or woken by a peer delivery. */
function liveRun(opts: { peerWoken?: boolean; pushed?: SteerItem[]; starter?: number } = {}) {
  const { pushed, starter = world.alice } = opts;
  const turnId = randomUUID();
  const steer = createSteerRun({ sessionId: () => world.b, turnId, starterUserId: starter,
    permissionMode: () => 'bypassPermissions', injectionArmed: () => true, broadcast: () => undefined,
    persistStatus: () => undefined, confirmDelivery: async () => true,
    dispatch: pushed ? async (item) => { pushed.push(item); return 'sent'; } : undefined });
  const delivery = opts.peerWoken ? createPeerDeliveryTurn({ peerMessageId: 'pm_waker', chainId: 'pc_w', hop: 1,
    ref: 'WAKER', fromMode: 'bypass', wrapped: 'w', onResult: () => undefined }) : null;
  const peerRun = createPeerRunState({ activeMemberCount: 2, userId: starter, sessionId: world.b,
    permissionMode: 'bypassPermissions', delivery });
  peerRun.hookArmed = true;
  target = { peerRun, steer, interrupt: (code) => { interrupts.push(code); },
    ...(pushed ? { deliveryProof: 'witnessed' as const, turnId } : {}) };
  endRun = () => { steer.close('input_closed'); markPeerRunEnded(peerRun); live.delete(world.b); };
  live.add(world.b);
  return { steer, next: () => steer.take().then((item) => ({ done: item === null, value: item })) };
}

function send(from: string, to: string, message = 'please update NOTES.md') {
  const run = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: from, permissionMode: 'bypassPermissions' });
  return enqueuePeerMessage({ run, senderSessionId: from, senderAgentId: null, targetSessionId: to,
    message, summary: null, hop: 1, notifyWhenIdle: false });
}

function queue(to = world.b, from = world.a): string {
  now += 1; // a strict creation order
  const sent = send(from, to);
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}

/** The mid-turn record the CLI writes for the steered row (makes it proven). */
function commitSteerProof(wrapped: string): void {
  const line = structuredClone(fixture.steerQueuedCommandLine);
  line.attachment.prompt = wrapped;
  fs.appendFileSync(world.transcript(world.b), `${JSON.stringify(line)}\n`);
}

const row = (id: string) => peerMessagesDb.get(id)!;

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(() => {
  getConnection().prepare('DELETE FROM peer_messages').run();
  getConnection().prepare('DELETE FROM closed_sessions').run();
  for (const s of [world.a, world.b, world.c, world.d, world.e]) {
    fs.writeFileSync(world.transcript(s), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
  }
  fs.rmSync(path.join(world.root, 'supervisor'), { recursive: true, force: true });
  now = Date.now();
  resetPeerRelayForTests({ canReadSession: () => true, now: () => now });
  resetPeerParkForTests();
  peerMessagesDb.setSessionParked(world.b, null);
  for (const s of [world.b, world.d, world.e]) peerMessagesDb.setSessionMode(s, world.alice, 'bypassPermissions', now);
  peerMessagesDb.setSessionMode(world.c, world.bob, 'bypassPermissions', now);
  peerMessagesDb.setCostTotal(world.b, 3.0, now);
  live = new Set();
  target = null;
  interrupts = [];
  resumed = [];
});

test('H1: a steered row never aborts a human-started run; its budget guard ends only the row\'s accounting', async () => {
  const run = liveRun();
  const id = queue();
  const taken = run.next();
  await dispatcher().tick();
  const item = (await taken).value as { wrapped: string };
  commitSteerProof(item.wrapped);
  const result = (total: number) => observePeerRunMessage(target!.peerRun, null, world.b, { type: 'result', total_cost_usd: total });
  result(5.0); // +2.00 since admission: past the 1.50 cap
  assert.deepEqual(interrupts, [], 'the human\'s turn is not stopped');
  endRun();
  await waitFor(() => row(id).state === 'delivered');
  assert.equal(row(id).cause, 'budget_stop');
  assert.equal(row(id).cost_usd_charged, 0, 'L7: a steered row is charged 0 (the host run pays its own turn)');
});

test('H1: the wall-clock guard of a row steered into a human run stops nothing', async () => {
  const run = liveRun();
  const id = queue();
  const taken = run.next();
  await dispatcher({ ...world.env, NASSAJ_PEER_RELAY_TURN_MAX_MS: '30' }).tick();
  commitSteerProof(((await taken).value as { wrapped: string }).wrapped);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(interrupts, []);
  endRun();
  await waitFor(() => row(id).state === 'delivered');
  assert.equal(row(id).cause, 'wall_clock_cap');
});

test('H1: a run woken by a peer delivery is still stopped by a steered row\'s budget guard', async () => {
  const run = liveRun({ peerWoken: true });
  queue();
  const taken = run.next();
  await dispatcher().tick();
  commitSteerProof(((await taken).value as { wrapped: string }).wrapped);
  observePeerRunMessage(target!.peerRun, null, world.b, { type: 'result', total_cost_usd: 5.0 });
  assert.deepEqual(interrupts, ['budget_stop']);
  endRun();
});

test('B-2333: a real Stop holds the row until the next human turn, which can take it immediately', async () => {
  liveRun();
  const id = queue();
  parkPeerRowsAfterHumanStop(world.b);
  endRun();
  const relay = dispatcher();
  await relay.tick();
  assert.deepEqual([row(id).cause, row(id).attempts], ['parked_after_stop', 0]);
  const run = liveRun();
  assert.equal(releaseParkedPeerRowsForTurn(world.b, INTERACTIVE, ++now), 1);
  assert.equal(row(id).cause, 'released_by_human');
  await relay.tick();
  assert.deepEqual([row(id).state, row(id).delivery_path], ['delivering', 'steer']);
  const item = await run.steer.take();
  assert.equal(item?.clientMsgId, 'peer:' + id);
  commitSteerProof(item!.wrapped);
  endRun();
  await waitFor(() => row(id).state === 'delivered');
  await relay.tick();
  assert.equal(row(id).attempts, 1);
  assert.deepEqual(resumed, []);
});

test('B-2333: two previously released rows and eleven more join one witnessed turn in order, once each', async () => {
  const released = [queue(), queue()];
  parkPeerRowsAfterHumanStop(world.b);
  assert.equal(releaseParkedPeerRowsForTurn(world.b, INTERACTIVE, ++now), 2);
  resetPeerParkForTests(); // a fresh dispatcher sees only the persisted release
  assert.deepEqual(released.map(id => row(id).cause), ['released_by_human', 'released_by_human']);
  const ids = [...released, ...Array.from({ length: 11 }, (_, i) => queue(world.b, i % 2 ? world.d : world.e))];
  const pushed: SteerItem[] = [];
  const run = liveRun({ pushed });
  const relay = dispatcher();
  for (const [index, id] of ids.entries()) {
    await relay.tick();
    assert.equal(pushed[index]?.clientMsgId, 'peer:' + id);
    assert.equal(run.steer.witness(pushed[index]!.uuid), true);
    await waitFor(() => row(id).state === 'delivered');
    assert.deepEqual([row(id).delivery_path, row(id).attempts], ['steer', 1]);
  }
  await relay.tick();
  assert.equal(pushed.length, ids.length);
  endRun();
  await relay.tick();
  assert.deepEqual(resumed, []);
});

test('B-2333: a released row still resumes if the live turn cannot accept steers', async () => {
  const id = queue();
  parkPeerRowsAfterHumanStop(world.b);
  liveRun();
  assert.equal(releaseParkedPeerRowsForTurn(world.b, INTERACTIVE), 1);
  const relay = dispatcher({ ...world.env, NASSAJ_PEER_RELAY_STEER: '0' });
  await relay.tick();
  assert.deepEqual([row(id).state, row(id).attempts], ['queued', 0]);
  endRun();
  now += 20_000;
  await relay.tick();
  assert.deepEqual([row(id).state, row(id).delivery_path], ['delivered', 'resume']);
  assert.deepEqual(resumed, [world.b]);
});

test('B-2333: publish a wait once per change, spend no attempt, clear the reason on claim', async () => {
  const id = queue();
  const events: (string | null)[] = [];
  const publish: PeerDispatcherDependencies['publish'] = message => { events.push(message.cause); };
  live.add(world.b);
  const busy = dispatcher(world.env, {}, { publish });
  await busy.tick();
  assert.equal(row(id).cause, 'wait_busy');
  now += 16_000;
  await busy.tick();
  assert.deepEqual(events, ['wait_busy']);
  live.clear();
  now += 16_000;
  await dispatcher(world.env, {}, { publish, harnessReachable: async () => false }).tick();
  assert.equal(row(id).cause, 'wait_unavailable');
  now += 16_000;
  await dispatcher(world.env, {}, { publish, ownerHold: () => 'wait' }).tick();
  assert.equal(row(id).cause, 'wait_ready');
  now += 16_000;
  liveRun({ starter: world.bob });
  await dispatcher(world.env, {}, { publish }).tick();
  assert.equal(row(id).cause, 'wait_account');
  assert.deepEqual(events, ['wait_busy', 'wait_unavailable', 'wait_ready', 'wait_account']);
  assert.equal(row(id).attempts, 0);
  endRun();
  now += 16_000;
  await dispatcher(world.env, {}, { publish }).tick();
  assert.deepEqual(events.slice(4), [null, null]);
  assert.deepEqual([row(id).state, row(id).attempts], ['delivered', 1]);
});

test('B-2333: a retry with its own cause and a Stop during a reachability probe never emit a wait', async () => {
  const id = queue();
  const events: (string | null)[] = [];
  const publish: PeerDispatcherDependencies['publish'] = message => { events.push(message.cause); };
  peerMessagesDb.transition(id, 'queued', 'queued', { cause: 'no_delivery_proof', nowMs: now });
  await dispatcher(world.env, {}, { publish, receiveBlocked: () => true }).tick();
  assert.equal(row(id).cause, 'no_delivery_proof');
  assert.ok((row(id).next_attempt_at ?? 0) > now);
  now += 16_000;
  await dispatcher(world.env, {}, { publish, harnessReachable: async () => {
    parkPeerRowsAfterHumanStop(world.b);
    return false;
  } }).tick();
  assert.deepEqual(events, []);
  assert.deepEqual([row(id).cause, row(id).attempts, row(id).next_attempt_at], ['parked_after_stop', 0, Number.MAX_SAFE_INTEGER]);
});

test('M1: three busy targets do not starve an idle one', async () => {
  const busy = [world.b, world.c, world.d].map((to) => queue(to));
  const idle = queue(world.e);
  live = new Set([world.b, world.c, world.d]); // live, and not steerable (no steer target)
  await dispatcher().tick();
  for (const id of busy) {
    assert.equal(row(id).state, 'queued');
    assert.equal(row(id).attempts, 0);
    assert.ok((row(id).next_attempt_at ?? 0) > now, 'a busy target is retried later');
  }
  await dispatcher().tick();
  assert.equal(row(idle).state, 'delivered', 'the idle target is reached');
});

test('M2: a ping-pong between two sessions is stopped after six messages in ten minutes; other pairs go on', () => {
  for (let i = 0; i < 6; i++) assert.equal(send(world.a, world.b).status, 'queued');
  const seventh = send(world.a, world.b);
  assert.equal(seventh.status, 'refused');
  assert.match(seventh.text, /loop/u);
  assert.equal(send(world.b, world.a).status, 'queued', 'the reverse direction is its own ordered pair');
  assert.equal(send(world.a, world.d).status, 'queued');
  now += 11 * 60 * 1000;
  assert.equal(send(world.a, world.b).status, 'queued', 'the window moved on');
});

test('M2: a target holds at most 50 waiting messages; the newest beyond is refused with a reason', () => {
  const senders = Array.from({ length: 50 }, (_, i) => `sess-x${i}`);
  for (const [i, from] of senders.entries()) {
    peerMessagesDb.insert({ id: `pm_seed_${i}`, ref_token: `SEEDREF${String(i).padStart(4, '0')}`, chain_id: 'pc',
      from_user_id: world.alice, from_session_id: from, from_agent_id: null, from_mode: 'bypass', to_user_id: world.alice,
      to_session_id: world.b, project_id: null, body: 'x', body_sha256: 'x', body_bytes: 1, summary: null, hop: 1,
      parent_id: null, notify_when_idle: 0, state: 'queued', cause: null, now });
  }
  const sent = send(world.a, world.b);
  assert.equal(sent.status, 'refused');
  assert.match(sent.text, /50 messages/u);
});

test('M3: nothing is delivered to a closed session; it waits until reopened and the next human turn', async () => {
  const id = queue();
  closedSessionsDb.closeSession(world.b, world.alice);
  await dispatcher().tick();
  assert.equal(row(id).state, 'queued');
  assert.equal(row(id).cause, 'parked_session_closed');
  assert.equal(resumed.length, 0);
  closedSessionsDb.reopenSession(world.b);
  await dispatcher().tick();
  assert.equal(resumed.length, 0, 'reopening alone delivers nothing');
  releaseParkedPeerRowsForTurn(world.b, INTERACTIVE);
  await dispatcher().tick();
  assert.equal(row(id).state, 'delivered');
});

test('L1: only an interactive human turn releases parked rows (not a scheduled message or the agent API)', () => {
  const id = queue();
  parkPeerRowsAfterHumanStop(world.b);
  assert.equal(releaseParkedPeerRowsForTurn(world.b, { authenticationKind: 'internal_service' }), 0);
  assert.equal(releaseParkedPeerRowsForTurn(world.b, { authenticationKind: 'ck' }), 0);
  assert.equal(releaseParkedPeerRowsForTurn(world.b, null), 0);
  assert.equal(row(id).cause, 'parked_after_stop');
  assert.equal(releaseParkedPeerRowsForTurn(world.b, { authenticationKind: 'device_session' }), 1);
  assert.equal(row(id).cause, 'released_by_human');
});

test('L3: a drain that lands during the resume path\'s async checks claims nothing', async () => {
  const id = queue();
  const draining: ReturnType<typeof createPeerDispatcher> = dispatcher(world.env, { onLedger: () => draining.pause() });
  await draining.tick();
  assert.equal(row(id).state, 'queued');
  assert.equal(row(id).attempts, 0);
  assert.deepEqual(resumed, []);
});

test('L5: a row parked for 72 hours expires with a notice; it is never delivered', async () => {
  const id = queue();
  parkPeerRowsAfterHumanStop(world.b);
  now += 71 * 60 * 60 * 1000;
  await dispatcher().tick();
  assert.equal(row(id).state, 'queued');
  now += 2 * 60 * 60 * 1000;
  await dispatcher().tick();
  assert.equal(row(id).state, 'failed');
  assert.equal(row(id).cause, 'parked_expired');
  assert.deepEqual(resumed, [world.a], 'only its sender is woken, by the notice (T-2276)');
  assert.equal(row(`pm_notice_${id}`).state, 'delivered');
});
