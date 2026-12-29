/**
 * ADR-280 slice R1a (owner 2026-12-22), in the owner's words:
 *  - «جلستان بوضعين مختلفين تتراسلان مباشرة» (D1),
 *  - «أوقف جلسة كانت تنتظر رداً، فيصل الرد وتكمل» (D2),
 *  - «رسالة بطيئة لا تؤخر رسائل غيرها» (dispatcher slots).
 * The R1a tests of section 11, over the real repository, intake, park, delivery
 * ledger and proof scan; only the CLI turn is simulated (the row shape CLI 2.1.306 wrote).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import { closedSessionsDb, getConnection, peerMessagesDb, type PeerMessageRow } from '@/modules/database/index.js';

import { createPeerDispatcher, type PeerTurnOutcome } from '../peer-dispatcher.js';
import { parkPeerRowsAfterHumanStop, releaseParkedPeerRowsForTurn, resetPeerParkForTests } from '../peer-park.js';
import { enqueuePeerMessage, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { createPeerRunState, type PeerDeliveryTurn } from '../peer-run.js';
import { NON_USER_SOURCE_PREFIX } from '../peer-wire.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));
const MODES = ['bypassPermissions', 'auto', 'plan', 'acceptEdits', 'default', 'dontAsk'];
const HUMAN = { authenticationKind: 'session' };

let world: PeerWorld;
let now = Date.now();
let turns: Array<{ to: string; mode: string; id: string }> = [];
/** What a delivery turn does; default: the CLI writes the proof row and ends well. */
let onTurn: (row: PeerMessageRow, turn: PeerDeliveryTurn) => Promise<PeerTurnOutcome> | PeerTurnOutcome;
let writable: (sessionId: string, userId: number) => boolean;

before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });

function deliver(row: PeerMessageRow, turn: PeerDeliveryTurn): PeerTurnOutcome {
  turn.consumed = true;
  fs.appendFileSync(world.transcript(row.to_session_id), `${JSON.stringify({ ...fixture.syntheticUserLine,
    sessionId: row.to_session_id, message: { role: 'user', content: NON_USER_SOURCE_PREFIX + turn.wrapped } })}\n`);
  turn.onResult({ subtype: 'success', totalCostUsd: 1, isError: false });
  return { started: true, code: null, permanent: false };
}

/** A new process over the same database: a fresh dispatcher, no in-memory Stop marks. */
function restart() {
  resetPeerParkForTests();
  const next = dispatcher();
  next.repairOnBoot();
  return next;
}

function dispatcher() {
  return createPeerDispatcher({ ...buildPeerDispatcherDependencies({
    env: world.env, isSessionRunLive: () => false, harnessReachable: async () => true, ledgerCostUsd: async () => null,
    runTurn: async (row, turn, mode) => { turns.push({ to: row.to_session_id, mode, id: row.id }); return onTurn(row, turn); },
  }), now: () => now });
}

function send(from: string, to: string, parent?: PeerMessageRow, mode = 'bypassPermissions', userId = world.alice) {
  now += 1;
  const run = createPeerRunState({ activeMemberCount: 2, userId, sessionId: from, permissionMode: mode });
  if (parent?.from_session_id === to) {
    run.replyParents.set(to, { parentId: parent.id, chainId: parent.chain_id });
  } else if (parent) {
    // A turn answering someone else still carries its original parent when contacting a third session.
    run.parentId = parent.id;
    run.chainId = parent.chain_id;
  }
  return enqueuePeerMessage({ run, senderSessionId: from, senderAgentId: null, targetSessionId: to,
    message: 'hello', summary: null, hop: parent ? parent.hop + 1 : 1, notifyWhenIdle: false });
}

function queued(from: string, to: string, parent?: PeerMessageRow): string {
  const sent = send(from, to, parent);
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}

const row = (id: string) => peerMessagesDb.get(id)!;

/** Return the delivered question so a reply can reference it. */
async function bAsksA(): Promise<PeerMessageRow> {
  const id = queued(world.b, world.a);
  await dispatcher().tick();
  turns = [];
  assert.equal(row(id).state, 'delivered');
  return row(id);
}

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  getConnection().prepare('DELETE FROM peer_messages').run();
  getConnection().prepare('DELETE FROM closed_sessions').run();
  getConnection().prepare('DELETE FROM session_permission_modes').run();
  for (const id of [world.a, world.b, world.d]) peerMessagesDb.setSessionMode(id, world.alice, 'bypassPermissions', now);
  peerMessagesDb.setSessionMode(world.c, world.bob, 'bypassPermissions', now);
  fs.rmSync(path.join(world.root, 'supervisor'), { recursive: true, force: true });
  now = Date.now();
  turns = [];
  onTurn = deliver;
  writable = () => true;
  resetPeerRelayForTests({ canReadSession: (sessionId, userId) => writable(sessionId, userId), now: () => now });
  resetPeerParkForTests();
});

test('1. owner: two sessions in different modes message directly; the turn runs in the target\'s own mode', async () => {
  for (const senderMode of MODES) {
    for (const targetMode of MODES) {
      getConnection().prepare('DELETE FROM peer_messages').run();
      peerMessagesDb.setSessionMode(world.b, world.alice, targetMode, now);
      turns = [];
      const sent = send(world.a, world.b, undefined, senderMode);
      assert.equal(sent.status, 'queued', `${senderMode} → ${targetMode}: ${sent.text}`);
      await dispatcher().tick();
      assert.equal(row(sent.id!).state, 'delivered', `${senderMode} → ${targetMode}`);
      assert.deepEqual(turns.map((t) => t.mode), [targetMode], `sent from ${senderMode}`);
    }
  }
  // The target's mode changed after the send: its mode at delivery is the one that runs.
  const id = queued(world.a, world.b);
  peerMessagesDb.setSessionMode(world.b, world.alice, 'plan', now);
  await dispatcher().tick();
  assert.equal(row(id).state, 'delivered');
  assert.equal(turns.at(-1)!.mode, 'plan');
});

test('2. a target with no recorded mode runs in the asking mode, never bypass', async () => {
  const id = queued(world.a, world.e); // sess-e: its transcript says bypass, nothing was recorded
  await dispatcher().tick();
  assert.equal(row(id).state, 'delivered');
  assert.deepEqual(turns.map((t) => t.mode), ['default']);
  // A Stop on it writes its park marker; that marker is not a mode either.
  parkPeerRowsAfterHumanStop(world.e);
  assert.equal(peerMessagesDb.getSessionMode(world.e, world.alice), null);
});

for (const restarted of [false, true]) {
  test(`3. owner: I stop a session that awaits a reply; the reply wakes it after ~60 s${restarted ? ', also after a restart' : ''}`, async () => {
    const question = await bAsksA();
    parkPeerRowsAfterHumanStop(world.b);
    const stoppedAt = now;
    const sent = send(world.a, world.b, question);
    assert.match(sent.text, /^SUCCESS .*stopped.*reply.*about a minute/u);
    const d = restarted ? restart() : dispatcher();
    await d.tick();
    now = stoppedAt + 59_000;
    await d.tick();
    assert.equal(turns.length, 0, 'not before 60 seconds');
    assert.equal(row(sent.id!).state, 'queued');
    now = stoppedAt + 60_000;
    await d.tick();
    assert.equal(row(sent.id!).state, 'delivered');
    assert.equal(turns.length, 1);

    // The wake does not clear the Stop: an unasked message still waits.
    const unasked = queued(world.d, world.b);
    now += 120_000;
    await d.tick();
    assert.equal(row(unasked).cause, 'parked_after_stop');
    assert.equal(turns.length, 1);
  });
}

for (const kind of ['independent messages', 'a message answering another session']) {
  test(`ADR-280 D2: after earlier contact, ${kind} cannot wake a stopped session`, async () => {
    const question = await bAsksA();
    const other = queued(world.d, world.a);
    await dispatcher().tick();
    turns = [];
    parkPeerRowsAfterHumanStop(world.b);
    const stoppedAt = now;

    const unrelated = kind === 'independent messages'
      ? [send(world.a, world.b), send(world.a, world.b)]
      : [send(world.a, world.b, row(other))];
    const ids = unrelated.map((sent) => {
      assert.equal(sent.status, 'queued', sent.text);
      return sent.id!;
    });
    assert.deepEqual(ids.map((id) => row(id).parent_id), kind === 'independent messages' ? [null, null] : [other]);
    assert.equal(new Set(ids.map((id) => row(id).chain_id)).size, ids.length);
    const reply = queued(world.a, world.b, question);
    assert.equal(row(reply).parent_id, question.id);

    const d = restart();
    now = stoppedAt + 59_999;
    await d.tick();
    assert.deepEqual(turns, []);
    now = stoppedAt + 60_000;
    await d.tick();
    assert.deepEqual(turns.map((turn) => turn.id), [reply]);
    assert.equal(row(reply).state, 'delivered');
    for (const sent of unrelated) {
      assert.match(sent.text, /not a reply.*held, not delivered/u);
      assert.deepEqual([row(sent.id!).state, row(sent.id!).cause], ['queued', 'parked_after_stop']);
    }
  });
}

test('3b. a reply already waiting at the Stop, or queued behind a held message, still wakes the session', async () => {
  const question = await bAsksA();
  const unasked = queued(world.d, world.b); // older than the reply: it must not block it
  const independent = queued(world.a, world.b);
  assert.equal(row(independent).parent_id, null);
  assert.notEqual(row(independent).chain_id, question.chain_id);
  const reply = queued(world.a, world.b, question);
  parkPeerRowsAfterHumanStop(world.b);
  assert.deepEqual([row(independent).state, row(independent).cause], ['queued', 'parked_after_stop']);
  assert.equal(row(unasked).cause, 'parked_after_stop');
  now += 60_000;
  await dispatcher().tick();
  assert.deepEqual([row(unasked).state, row(reply).state], ['queued', 'delivered']);
  assert.deepEqual([row(independent).state, row(independent).cause], ['queued', 'parked_after_stop']);
  assert.deepEqual(turns.map((turn) => turn.id), [reply]);
});

test('qa: a row held by a Stop in front of a newer reply does not stop the reply waking the session', async () => {
  const question = await bAsksA();
  const held = queued(world.d, world.b);
  onTurn = async (_row, turn) => {
    turn.consumed = true;
    now += 1_000;
    parkPeerRowsAfterHumanStop(world.b); // pressed while `held` is being processed
    return { started: true, code: 'aborted', permanent: false };
  };
  await dispatcher().tick();
  assert.equal(row(held).cause, 'parked_after_stop');
  onTurn = deliver;
  turns = [];
  const replies = [queued(world.a, world.b, question), queued(world.a, world.b, question)];
  now += 60_000;
  const d = restart();
  await d.tick();
  await waitFor(() => replies.every((id) => row(id).state === 'delivered'));
  assert.deepEqual(turns.map((t) => t.id), replies, 'rows that are not held keep their order');
  assert.deepEqual([row(held).state, row(held).cause], ['queued', 'parked_after_stop']);
});

test('qa: held rows still count toward the per-target queue cap and the loop guard', async () => {
  parkPeerRowsAfterHumanStop(world.b);
  for (let i = 0; i < 6; i++) queued(world.a, world.b);
  await dispatcher().tick();
  const seventh = send(world.a, world.b);
  assert.equal(row(seventh.id!).cause, 'loop_guard');
  for (let i = 6; i < 50; i++) queued(i % 2 ? world.d : world.c, world.b), now += 5 * 60_000;
  await dispatcher().tick();
  const waiting = peerMessagesDb.listForSession(world.b, 100).filter((r) => r.state === 'queued');
  assert.equal(waiting.length, 50);
  assert.ok(waiting.some((r) => r.cause === 'parked_after_stop'));
  assert.equal(row(send(world.e, world.b).id!).cause, 'target_queue_full');
});

test('3c. only a recent, admitted message makes an answer a reply', async () => {
  const question = await bAsksA();
  now += 73 * 60 * 60 * 1000;
  parkPeerRowsAfterHumanStop(world.b);
  const late = queued(world.a, world.b, question);
  now += 61_000;
  await dispatcher().tick();
  assert.equal(row(late).cause, 'parked_after_stop', 'asked more than 72 hours ago');

  resetPeerRelayForTests({ canReadSession: () => true, now: () => now, platformMode: () => true });
  const refused = send(world.b, world.c);
  assert.equal(refused.status, 'refused');
  assert.ok(refused.id);
  resetPeerRelayForTests({ canReadSession: () => true, now: () => now });
  const sent = send(world.c, world.b, row(refused.id), 'bypassPermissions', world.bob);
  now += 61_000;
  await dispatcher().tick();
  assert.equal(row(sent.id!).cause, 'parked_after_stop', 'a refused question asks nothing');
});

test('4. an unasked message to a stopped session, and any message to a closed one, still waits', async () => {
  parkPeerRowsAfterHumanStop(world.b);
  const sent = send(world.a, world.b);
  assert.match(sent.text, /stopped.*not a reply.*held, not delivered/u);
  now += 10 * 60_000;
  await dispatcher().tick();
  await restart().tick();
  assert.equal(row(sent.id!).cause, 'parked_after_stop');
  releaseParkedPeerRowsForTurn(world.b, HUMAN);
  await dispatcher().tick();
  assert.equal(row(sent.id!).state, 'delivered', 'a member wrote there');

  const question = queued(world.d, world.a);
  await dispatcher().tick(); // d asked a
  closedSessionsDb.closeSession(world.d, world.alice);
  const toClosed = send(world.a, world.d, row(question)); // even a reply
  assert.match(toClosed.text, /closed.*held, not delivered/u);
  now += 10 * 60_000;
  await dispatcher().tick();
  assert.equal(row(toClosed.id!).cause, 'parked_session_closed');
});

for (const isReply of [false, true]) {
  test(`5. a message being processed at the Stop never reruns by itself (${isReply ? 'a reply' : 'unasked'})`, async () => {
    const question = isReply ? await bAsksA() : undefined;
    const id = queued(world.a, world.b, question);
    let stop: () => void = () => undefined;
    onTurn = (_row, turn) => new Promise((resolve) => {
      turn.consumed = true; // the turn started; the CLI is killed before it writes the proof
      stop = () => resolve({ started: true, code: 'aborted', permanent: false });
    });
    const running = dispatcher().tick();
    await waitFor(() => turns.length === 1);
    now += 5_000;
    parkPeerRowsAfterHumanStop(world.b);
    stop();
    await running;
    assert.deepEqual([row(id).state, row(id).cause], ['queued', 'parked_after_stop']);
    onTurn = deliver;
    now += 10 * 60_000;
    await dispatcher().tick();
    await restart().tick();
    assert.equal(turns.length, 1, 'no rerun, also after a restart');
    releaseParkedPeerRowsForTurn(world.b, HUMAN);
    await dispatcher().tick();
    assert.equal(row(id).state, 'delivered');
    assert.equal(turns.length, 2);
  });
}

test('5b. the server dies while the stopped message was in flight: the boot repair holds it', async () => {
  const question = await bAsksA();
  const id = queued(world.a, world.b, question);
  assert.equal(peerMessagesDb.claim(id, now, 0), true);
  fs.writeFileSync(world.transcript(world.b), '{}\n');
  now += 1_000;
  parkPeerRowsAfterHumanStop(world.b);
  const d = restart();
  now += 10 * 60_000;
  await d.tick();
  assert.deepEqual([row(id).state, row(id).cause, turns.length], ['queued', 'parked_after_stop', 0]);
});

test('5c. a wake that failed on its own (no new Stop) is retried like any delivery, not held', async () => {
  const question = await bAsksA();
  parkPeerRowsAfterHumanStop(world.b);
  const id = queued(world.a, world.b, question);
  now += 60_000;
  onTurn = () => ({ started: false, code: 'not_started', permanent: false });
  await dispatcher().tick();
  assert.equal(row(id).cause, 'not_started');
  onTurn = deliver;
  now += 61_000;
  await dispatcher().tick();
  assert.equal(row(id).state, 'delivered');
});

test('6. owner: one slow delivery delays nobody: others complete while it is held open', async () => {
  let release: () => void = () => undefined;
  onTurn = (r, turn) => (r.to_session_id === world.b
    ? new Promise((resolve) => { release = () => resolve(deliver(r, turn)); }) : deliver(r, turn));
  const d = dispatcher();
  const slow = queued(world.a, world.b);
  const others = [queued(world.b, world.a), queued(world.a, world.c), queued(world.a, world.d), queued(world.a, world.e)];
  const done = d.tick();
  await waitFor(() => others.every((id) => row(id).state === 'delivered'));
  assert.equal(row(slow).state, 'delivering');
  // Sent later, while it is still open; and a second one to the busy target waits its turn.
  const later = queued(world.b, world.c);
  const second = queued(world.d, world.b);
  void d.tick();
  await waitFor(() => row(later).state === 'delivered');
  assert.equal(row(second).state, 'queued', 'one delivery per target');
  release();
  await done;
  await waitFor(() => row(second).state === 'delivering');
  release();
  await waitFor(() => row(second).state === 'delivered');
  assert.equal(row(slow).state, 'delivered');
});

test('6b. never more than three at once; a delivery that throws neither stops the others nor spins', async () => {
  let open = 0;
  let peak = 0;
  onTurn = async (r, turn) => {
    peak = Math.max(peak, ++open);
    await new Promise((resolve) => setTimeout(resolve, 10));
    open--;
    return deliver(r, turn);
  };
  const ids = [world.b, world.c, world.d, world.e].map((to) => queued(world.a, to));
  await dispatcher().tick();
  assert.ok(ids.every((id) => row(id).state === 'delivered'));
  assert.equal(peak, 3);

  const bad = queued(world.a, world.b);
  const good = queued(world.a, world.c);
  let gates = 0;
  const deps = buildPeerDispatcherDependencies({ env: world.env, isSessionRunLive: () => false,
    harnessReachable: async () => true, ledgerCostUsd: async () => null, runTurn: async (r, turn) => deliver(r, turn) });
  await createPeerDispatcher({ ...deps, now: () => now, log: () => undefined, transcriptPath: (sessionId) => {
    if (sessionId === world.b) { gates++; throw new Error('disk gone'); }
    return deps.transcriptPath(sessionId);
  } }).tick();
  assert.deepEqual([row(good).state, row(bad).state, gates], ['delivered', 'queued', 1]);
});

test('7. write permission removed between the send and the delivery: refused, no turn', async () => {
  const id = queued(world.a, world.b);
  writable = () => false;
  await dispatcher().tick();
  assert.deepEqual([row(id).state, row(id).cause, turns.length], ['refused', 'sender_not_in_project', 0]);
});

/** What the release before this slice (94d2bea51) offers for delivery, and how its member's turn releases a session. */
const oldListDeliverable = (nowMs: number) => (getConnection().prepare(`SELECT p.id FROM peer_messages p
  WHERE (p.state = 'queued' OR (p.state = 'deferred_quota' AND COALESCE(p.next_attempt_at, 0) <= ?))
    AND COALESCE(p.next_attempt_at, 0) <= ?
    AND NOT EXISTS (SELECT 1 FROM peer_messages d WHERE d.to_session_id = p.to_session_id AND d.state = 'delivering')
    AND p.id = (SELECT q.id FROM peer_messages q WHERE q.to_session_id = p.to_session_id
      AND q.state IN ('queued', 'deferred_quota') ORDER BY q.created_at ASC, q.id ASC LIMIT 1)
  ORDER BY p.created_at ASC, p.id ASC LIMIT ?`).all(nowMs, nowMs, 50) as Array<{ id: string }>).map(({ id }) => id);
const oldRelease = (sessionId: string, nowMs: number) => getConnection().prepare(`UPDATE peer_messages
  SET cause = 'released_by_human', next_attempt_at = NULL, updated_at = ?
  WHERE to_session_id = ? AND state = 'queued' AND cause IN ('parked_after_stop', 'parked_session_closed')`).run(nowMs, sessionId).changes;

test('rollback: a row held by a Stop does not block its session for good on the release before', async () => {
  const held = queued(world.d, world.b);
  onTurn = async (_row, turn) => {
    turn.consumed = true;
    now += 1_000;
    parkPeerRowsAfterHumanStop(world.b);
    return { started: true, code: 'aborted', permanent: false };
  };
  await dispatcher().tick();
  const later = queued(world.a, world.b);
  now += 60_000;
  assert.equal(row(held).state, 'queued');
  assert.deepEqual(oldListDeliverable(now), [], 'held there too, until a member writes');
  assert.ok(oldRelease(world.b, now) >= 1);
  assert.deepEqual(oldListDeliverable(now), [held]);
  getConnection().prepare("UPDATE peer_messages SET state = 'delivered' WHERE id = ?").run(held);
  assert.deepEqual(oldListDeliverable(Number.MAX_SAFE_INTEGER), [later]);
});
