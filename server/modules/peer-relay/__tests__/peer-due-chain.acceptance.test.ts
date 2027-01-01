/** B-2333: a retry delays only its own conversation in the target session. */
import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';

import { getConnection, peerMessagesDb as queue } from '@/modules/database/index.js';

import { createPeerDispatcher } from '../peer-dispatcher.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { enqueuePeerMessage, resetPeerRelayForTests } from '../peer-relay.service.js';
import { createPeerRunState } from '../peer-run.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

let world: PeerWorld;
before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });
beforeEach(() => { getConnection().prepare('DELETE FROM peer_messages').run(); });

test('an independent report reaches the same session once while its earlier message waits for retry', async () => {
  let now = Date.now();
  resetPeerRelayForTests({ canReadSession: () => true, now: () => ++now });
  const send = (from: string) => {
    const run = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: from, permissionMode: 'default' });
    const result = enqueuePeerMessage({ run, senderSessionId: from, senderAgentId: null, targetSessionId: world.b,
      message: 'send the report', summary: null, hop: 1, notifyWhenIdle: false });
    assert.equal(result.status, 'queued', result.text);
    return result.id!;
  };
  const first = send(world.a);
  const report = send(world.d);
  assert.ok(queue.defer(first, now + 1000, now));
  const turns: string[] = [];
  const deps = buildPeerDispatcherDependencies({
    env: world.env, isSessionRunLive: () => false, harnessReachable: async () => true, ledgerCostUsd: async () => null,
    runTurn: async (row, turn) => {
      turns.push(row.id);
      turn.consumed = true;
      turn.onResult({ subtype: 'success', totalCostUsd: 1, isError: false });
      return { started: true, code: null, permanent: false };
    },
  });
  const relay = createPeerDispatcher({ ...deps, now: () => now, findProof: () => 'proven' });
  await relay.tick();
  await relay.tick();
  assert.deepEqual(turns, [report]);
  assert.equal(queue.get(report)?.state, 'delivered');
  assert.equal(queue.get(first)?.attempts, 0);
  now += 1000;
  await relay.tick();
  assert.deepEqual(turns, [report, first]);
});

function insert(id: string, chain: string, now: number, payer = world.alice, target = world.b): void {
  queue.insert({ id, ref_token: id, chain_id: chain, from_user_id: payer, from_session_id: world.a,
    from_agent_id: null, from_mode: 'default', to_user_id: world.alice, to_session_id: target, run_user_id: payer,
    project_id: null, body: 'b', body_sha256: 'h', body_bytes: 1, summary: null, hop: 1, parent_id: null,
    notify_when_idle: 0, state: 'queued', cause: null, now });
}

const ordinary = () => queue.listDeliverable(10, 10).map(({ id }) => id);
const live = () => queue.listSteerable(10, 10, () => true).map(({ id }) => id);

for (const parked of [true, false]) {
  test(`a ${parked ? 'parked' : 'delayed'} chain stays ordered across payers, lanes and timestamps`, () => {
    insert('b', 'one', 1);
    insert('a', 'one', 1, world.bob);
    insert('other-target', 'one', 2, world.alice, world.e);
    insert('c', 'two', 3);
    insert('d', 'three', 3);
    if (parked) queue.parkForSession(world.b, 5, (row) => row.id === 'a');
    else assert.ok(queue.defer('a', 50, 5));
    assert.deepEqual(ordinary(), ['other-target', 'c']);
    assert.deepEqual(live(), ['other-target', 'c']);
    assert.equal(queue.oldestDuePaidBy(world.b, world.alice, 10)?.id, 'c');
    assert.equal(queue.claim('b', 10, 0, 'steer'), false);
    if (parked) assert.equal(queue.releaseParked(world.b, 50), 1);
    assert.ok(queue.claim('a', 50, 0));
    assert.equal(queue.claim('c', 50, 0), false);
    assert.ok(queue.transition('a', 'delivering', 'delivered', { nowMs: 50 }));
    assert.equal(queue.oldestDuePaidBy(world.b, world.alice, 50)?.id, 'b');
  });
}

test('a predecessor requeued after listing stops a stale claim, including the joined-wake path', () => {
  insert('wake', 'host', 1);
  insert('first', 'one', 2);
  insert('second', 'one', 3);
  assert.ok(queue.transition('first', 'queued', 'failed', { nowMs: 4 }));
  assert.deepEqual(ordinary(), ['wake']);
  assert.ok(queue.claim('wake', 5, 0));
  assert.deepEqual(live(), ['second']);
  assert.ok(queue.transition('first', 'failed', 'queued', { nowMs: 6, nextAttemptAt: 90 }));
  assert.equal(queue.claim('second', 10, 0, 'steer', null, 'wake'), false);
  assert.ok(queue.transition('wake', 'delivering', 'delivered', { nowMs: 10 }));
  assert.equal(queue.claim('second', 10, 0), false);
  assert.equal(queue.get('second')?.attempts, 0);
});

test('wait reasons follow the latest due gate and clear on claim without changing attempts', () => {
  insert('a', 'one', 1);
  assert.ok(queue.defer('a', 20, 10, 'wait_busy'));
  assert.equal(queue.get('a')?.cause, 'wait_busy');
  assert.equal(queue.defer('a', 15, 10, 'wait_other'), false);
  assert.equal(queue.get('a')?.next_attempt_at, 20);
  assert.ok(queue.defer('a', 30, 20, 'wait_other'));
  assert.equal(queue.get('a')?.cause, 'wait_other');
  assert.equal(queue.get('a')?.attempts, 0);
  assert.ok(queue.claim('a', 30, 0));
  assert.equal(queue.get('a')?.cause, null);
  assert.equal(queue.defer('a', 50, 30, 'wait_busy'), false);
  assert.equal(queue.get('a')?.attempts, 1);
});

test('a stale gate cannot retime a Stop, proof hold or retry, or replace a special cause', () => {
  insert('a', 'one', 1);
  queue.parkForSession(world.b, 5, () => true);
  assert.equal(queue.defer('a', 20, 10, 'wait_busy'), false);
  assert.equal(queue.get('a')?.next_attempt_at, Number.MAX_SAFE_INTEGER);
  assert.equal(queue.releaseParked(world.b, 11), 1);
  assert.ok(queue.defer('a', 20, 12, 'wait_busy'));
  assert.equal(queue.get('a')?.cause, 'wait_busy');
  assert.ok(queue.transition('a', 'queued', 'queued', { nowMs: 20, cause: 'steer_not_taken' }));
  assert.ok(queue.defer('a', 30, 21, 'wait_busy'));
  assert.equal(queue.get('a')?.cause, 'steer_not_taken');
  assert.ok(queue.claim('a', 30, 0));
  assert.equal(queue.get('a')?.cause, 'steer_not_taken');
  assert.ok(queue.holdUnconfirmed('a', 'delivering', 60));
  assert.equal(queue.defer('a', 40, 32, 'wait_busy'), false);
  assert.equal(queue.get('a')?.next_attempt_at, 60);
});
