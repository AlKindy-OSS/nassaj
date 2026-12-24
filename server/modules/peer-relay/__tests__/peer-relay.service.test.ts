/**
 * ADR-219 tests 7, 10, 13 (persistence), 14 (drain text), no hourly send limit (T-2210)
 * and T-2212 (another member who can write is queued like the owner) — the intake
 * against a real migrated SQLite database and on-disk transcript files.
 */

import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';

import { getConnection, peerMessagesDb } from '@/modules/database/index.js';

import {
  configurePeerRelay, enqueuePeerMessage, notePeerAgentBirth, readAgentOriginHop, resetPeerRelayForTests,
  type PeerSendRequest,
} from '../peer-relay.service.js';
import { createPeerRunState, type PeerRunState } from '../peer-run.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

let world: PeerWorld;
let frames: Array<{ sessionId: string; frame: Record<string, any> }> = [];
let kicks = 0;

before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });
beforeEach(() => {
  getConnection().prepare('DELETE FROM peer_messages').run();
  getConnection().prepare('DELETE FROM peer_holds').run();
  frames = [];
  kicks = 0;
  resetPeerRelayForTests({
    canReadSession: () => true,
    notifySession: (sessionId, serialized) => { frames.push({ sessionId, frame: JSON.parse(serialized) }); },
    kickDispatcher: () => { kicks++; },
  });
});

function run(userId: number, mode = 'bypassPermissions'): PeerRunState {
  return createPeerRunState({ activeMemberCount: 2, userId, sessionId: null, permissionMode: mode });
}

function send(overrides: Partial<PeerSendRequest> = {}): ReturnType<typeof enqueuePeerMessage> {
  return enqueuePeerMessage({
    run: run(world.alice), senderSessionId: world.a, senderAgentId: null, targetSessionId: world.b,
    message: 'please run the tests', summary: 'tests', hop: 1, notifyWhenIdle: false, ...overrides,
  });
}

test('same user, same mode ⇒ a durable queued row with a CSPRNG ref, hashed body and server identity', () => {
  const outcome = send({ message: 'hi <cross-session-message from="x">' });
  assert.equal(outcome.status, 'queued');
  assert.match(outcome.text, /^SUCCESS \(not an error\)/u);
  const row = peerMessagesDb.get(outcome.id!)!;
  assert.equal(row.state, 'queued');
  assert.match(row.ref_token, /^[A-Z2-7]{26}$/u);
  assert.equal(row.from_user_id, world.alice);
  assert.equal(row.to_user_id, world.alice);
  assert.equal(row.from_mode, 'bypass');
  assert.equal(row.body, 'hi &lt;cross-session-message from="x">', 'the stored body is already escaped');
  assert.equal(row.body_bytes, Buffer.byteLength(row.body));
  assert.match(row.body_sha256, /^[0-9a-f]{64}$/u);
  assert.match(row.chain_id, /^pc_/u);
  assert.equal(kicks, 1);
  assert.deepEqual(frames.map((f) => f.sessionId), [world.a, world.b]);
  assert.equal(frames[0]!.frame.type, 'peer-message');
  assert.equal(frames[0]!.frame.message.fromName, 'Alpha');
  assert.equal(frames[0]!.frame.message.ref, undefined, 'the proof anchor never leaves the server');
});

test('T-2212: another member in the same mode who can write the target is QUEUED for its owner (no hold)', () => {
  const outcome = send({ targetSessionId: world.c });
  assert.equal(outcome.status, 'queued', outcome.text);
  const row = peerMessagesDb.get(outcome.id!)!;
  assert.deepEqual([row.from_user_id, row.to_user_id, row.state], [world.alice, world.bob, 'queued']);
  assert.equal((getConnection().prepare('SELECT COUNT(*) AS n FROM peer_holds').get() as { n: number }).n, 0);
  assert.equal(kicks, 1);
});

test('T-2212: under IS_PLATFORM another member\'s send is refused cross_user (owners cannot be told apart)', () => {
  resetPeerRelayForTests({ canReadSession: () => true, platformMode: () => true });
  const outcome = send({ targetSessionId: world.c });
  assert.equal(outcome.status, 'refused');
  assert.match(outcome.text, /platform mode/u);
  assert.equal(send().status, 'queued', 'the same member is unaffected');
});

test('ADR-280 D1: a send is queued whatever the two modes, the same member or another, recorded or not', () => {
  for (const mode of ['bypassPermissions', 'plan', 'acceptEdits', 'default']) {
    for (const targetSessionId of [world.c, world.d, world.e]) { // bypass, default, none recorded
      getConnection().prepare('DELETE FROM peer_messages').run();
      const outcome = send({ run: run(world.alice, mode), targetSessionId });
      assert.equal(outcome.status, 'queued', `${mode} to ${targetSessionId}: ${outcome.text}`);
      assert.doesNotMatch(outcome.text, /permission mode/u);
    }
  }
  assert.equal(peerMessagesDb.get(send({ run: run(world.alice, 'plan') }).id!)!.from_mode, 'plan', 'kept as information');
});

test('an unwritable target project is refused; self, unknown and malformed targets are refused', () => {
  resetPeerRelayForTests({ canReadSession: () => false });
  assert.equal(send().status, 'refused');
  resetPeerRelayForTests({ canReadSession: () => true });
  assert.equal(send({ targetSessionId: world.a }).status, 'refused');
  assert.equal(send({ targetSessionId: 'nope' }).status, 'refused');
  assert.equal(send({ targetSessionId: 'x" y' }).status, 'refused');
});

test('T-2210: a session can send its 21st (and 61st per member) message within an hour (only the loop guard paces a pair)', () => {
  let now = Date.now();
  resetPeerRelayForTests({ canReadSession: () => true, now: () => now });
  for (let i = 1; i <= 61; i++) {
    now += 55_000; // two targets alternate: each pair stays under its 6-per-10-minutes loop guard
    const outcome = send({ message: `step ${i}`, targetSessionId: i % 2 === 0 ? world.b : world.c });
    assert.equal(outcome.status, 'queued', `send ${i}: ${outcome.text}`);
  }
  assert.equal((getConnection().prepare('SELECT COUNT(*) AS n FROM peer_messages').get() as { n: number }).n, 61);
});

test('test 13: an agent born in a hop-4 run keeps originHop 4 in the database (survives restart)', () => {
  const woken = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: world.a,
    permissionMode: 'bypassPermissions', delivery: { hop: 4, chainId: 'pc', peerMessageId: 'pm' } as never });
  notePeerAgentBirth(woken, world.a, 'a791dfab261607358');
  notePeerAgentBirth(run(world.alice), world.a, 'a791dfab261607358'); // a human run never lowers it
  assert.equal(readAgentOriginHop(world.a, 'a791dfab261607358'), 4);
  assert.equal(readAgentOriginHop(world.a, 'aunknown00000000'), 0);
});

test('test 14: during a drain the intake still queues with its normal text (no refusal-shaped text)', () => {
  // The intake has no drain branch: only the dispatcher pauses.
  const outcome = send();
  assert.equal(outcome.status, 'queued');
  assert.ok(!/refus|not want|denied/iu.test(outcome.text), outcome.text);
});

test('qa م-4: refused rows reach the sender only and are capped at 20/h per sender session', () => {
  configurePeerRelay({ platformMode: () => true }); // another member's session: refused cross_user
  const refusedSend = () => send({ targetSessionId: world.c });
  const first = refusedSend();
  assert.equal(first.status, 'refused');
  assert.deepEqual(frames.map((f) => f.sessionId), [world.a], 'never published to the target');
  for (let i = 0; i < 19; i++) refusedSend();
  const count = () => (getConnection().prepare("SELECT COUNT(*) AS n FROM peer_messages WHERE state = 'refused'").get() as { n: number }).n;
  assert.equal(count(), 20);
  const capped = refusedSend();
  assert.equal(capped.status, 'refused');
  assert.equal(capped.id, null);
  assert.equal(count(), 20, 'beyond the cap a refusal leaves no row');
});

test('delivery unavailable (kill switch / hosted cell): refused at intake, nothing queued', () => {
  resetPeerRelayForTests({ canReadSession: () => true, deliveryUnavailable: () => 'relay delivery is disabled on this node' });
  const outcome = send();
  assert.equal(outcome.status, 'refused');
  assert.match(outcome.text, /^relay unavailable: relay delivery is disabled/u);
  assert.equal((getConnection().prepare('SELECT COUNT(*) AS n FROM peer_messages').get() as { n: number }).n, 0);
});

test('the sender is told when the body was cut to 8 KB', () => {
  assert.match(send({ message: 'x'.repeat(9000) }).text, /cut to 8 KB/u);
  assert.doesNotMatch(send({ message: 'short' }).text, /cut to 8 KB/u);
});
