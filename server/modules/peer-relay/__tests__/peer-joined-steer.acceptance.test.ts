/** B-2323: while a person continues a peer-woken reply, further reports reach that very reply. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

import { getConnection, peerMessagesDb } from '@/modules/database/index.js';
import { createSteerRun, type SteerItem } from '@/modules/session-steer/index.js';
import { ledgerHasDelivery, readLedger } from '@/modules/workflow-supervisor/index.js';

import { createPeerDispatcher } from '../peer-dispatcher.js';
import { enqueuePeerMessage, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { createPeerRunState, markPeerRunEnded, type PeerDeliveryTurn } from '../peer-run.js';
import type { PeerSteerTarget } from '../peer-steer.js';
import { buildPeerWrapper, NON_USER_SOURCE_PREFIX } from '../peer-wire.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

let world: PeerWorld;
let now: number;
const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));
const row = (id: string) => peerMessagesDb.get(id)!;
const ledger = (id: string) => ledgerHasDelivery(readLedger(world.env, world.b), 'peer', id);
const append = (line: object) => fs.appendFileSync(world.transcript(world.b), JSON.stringify(line) + '\n');

before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });
beforeEach(() => {
  now = Date.now();
  getConnection().prepare('DELETE FROM peer_messages').run();
  fs.writeFileSync(world.transcript(world.b), '{}\n');
  resetPeerRelayForTests({ canReadSession: () => true, now: () => ++now, activeMemberCount: () => 2 });
  peerMessagesDb.setCostTotal(world.b, 3, now);
});

function queue(from: string, to = world.b, hop = 1): string {
  const run = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: from, permissionMode: 'default' });
  const sent = enqueuePeerMessage({ run, senderSessionId: from, senderAgentId: null, targetSessionId: to,
    message: 'send the report', summary: null, hop, notifyWhenIdle: false });
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}

test('B-2323: only one steer may share the exact active resume, never a resume or an unconfirmed claim', () => {
  const wake = queue(world.a);
  const other = queue(world.a, world.e);
  const first = queue(world.d);
  const second = queue(world.e);
  const claim = (id: string, host: string, delivery: 'resume' | 'steer' = 'steer') =>
    peerMessagesDb.claim(id, now, 0, delivery, null, host);
  assert.ok(peerMessagesDb.claim(wake, now, 0));
  assert.ok(peerMessagesDb.claim(other, now, 0));
  assert.equal(claim(first, other), false);
  assert.equal(claim(first, wake, 'resume'), false);
  assert.equal(claim(first, wake), true);
  assert.equal(claim(second, wake), false);
  assert.equal(claim(second, first), false);
  assert.ok(peerMessagesDb.transition(first, 'delivering', 'delivered', { nowMs: now }));
  assert.ok(peerMessagesDb.holdUnconfirmed(wake, 'delivering', now + 1));
  assert.equal(claim(second, wake), false);
  assert.ok(peerMessagesDb.transition(wake, 'delivering', 'delivered', { nowMs: now }));
  assert.equal(claim(second, wake), false, 'a stale exception cannot turn into a regular steer');
});

function startInput(delivery: PeerDeliveryTurn, push: boolean) {
  const pushed: SteerItem[] = [];
  let rejecting = false;
  const reject = () => { rejecting = true; };
  const steer = createSteerRun({
    sessionId: () => world.b, turnId: 'native', starterUserId: world.alice, permissionMode: () => 'default',
    injectionArmed: () => true, broadcast: () => undefined, persistStatus: () => undefined, confirmDelivery: async () => true,
    dispatch: push ? async (item) => {
      if (rejecting) return 'rejected';
      if (item.peer) pushed.push(item);
      return 'sent';
    } : undefined,
  });
  delivery.personGates.push(steer);
  const peerRun = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: world.b, permissionMode: 'default', delivery });
  peerRun.hookArmed = true;
  const target: PeerSteerTarget = { peerRun, steer, interrupt: () => assert.fail(),
    ...(push ? { deliveryProof: 'witnessed' as const, turnId: 'native' } : {}) };
  const join = async () => {
    assert.ok(steer.enqueue({ clientMsgId: 'member', senderUserId: world.alice, senderName: 'alice',
      uuid: 'member', text: 'continue', wrapped: 'continue' }).ok);
    if (push) steer.witness('member');
    else await steer.take();
    await flush();
    assert.equal(steer.personJoin(), 'joined');
  };
  const proveWake = () => append(push
    ? { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: delivery.wrapped }] } }
    : { ...fixture.syntheticUserLine, sessionId: world.b, message: { role: 'user', content: NON_USER_SOURCE_PREFIX + delivery.wrapped } });
  const proveReport = async (id: string) => {
    const item = push ? pushed.shift() : await steer.take();
    assert.equal(item?.clientMsgId, 'peer:' + id);
    if (push) { assert.equal(steer.witness(item!.uuid), true); return; }
    const line = structuredClone(fixture.steerQueuedCommandLine);
    line.attachment.prompt = item!.wrapped;
    append(line);
  };
  const appendPush = () => append({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text: pushed[0]!.wrapped }] } });
  const end = () => {
    if (push) append({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'PRIVATE' } });
    delivery.onResult({ subtype: 'success', totalCostUsd: 4, isError: false });
    steer.close('input_closed');
    markPeerRunEnded(peerRun);
  };
  return { target, join, proveWake, proveReport, appendPush, reject, end };
}

async function startTurn(push: boolean, full: boolean) {
  getConnection().prepare('UPDATE sessions SET provider = ? WHERE session_id = ?').run(push ? 'codex' : 'claude', world.b);
  const wakeId = queue(world.a, world.b, 2);
  if (full) { queue(world.a, world.d); queue(world.a, world.e); }
  const busy = Promise.withResolvers<void>();
  const launches: string[] = [];
  let beforeClaim: (() => void) | undefined;
  const changeBeforeClaim = (change: () => void) => { beforeClaim = change; };
  let input: ReturnType<typeof startInput> | undefined;
  const isLive = (id: string) => id === world.b && !!input;
  const find = (id: string) => isLive(id) ? input!.target : null;
  const deps = buildPeerDispatcherDependencies({
    env: world.env, isSessionRunLive: isLive, findSteerTarget: find, harnessReachable: async () => true,
    codex: { isLive, steer: find, reachable: async () => true, isUnsupportedPath: () => false, abort: () => undefined },
    ledgerCostUsd: async () => { beforeClaim?.(); return null; },
    runTurn: async (message, turn) => {
      launches.push(message.id);
      if (message.id === wakeId) input = startInput(turn, push);
      await busy.promise;
      return { started: true, permanent: false, code: null };
    },
  });
  const relay = createPeerDispatcher({ ...deps, now: () => now });
  const first = relay.tick();
  await flush();
  assert.equal(launches.length, full ? 3 : 1);
  assert.ok(input);
  const end = async () => { relay.stop(); input!.end(); busy.resolve(); await first; await flush(); };
  return { ...input, wakeId, relay, launches, changeBeforeClaim, end };
}

for (const change of ['sender', 'payer', 'proof', 'run', 'stopped', 'membership']) {
  test(`B-2323: a joined reply rejects a change during the last await (${change})`, async () => {
    const host = await startTurn(false, false);
    try {
      const id = queue(world.d);
      host.proveWake();
      await host.relay.tick();
      assert.equal(row(id).attempts, 0, 'even a proven wake needs a person');
      await host.join();
      let changed = false;
      host.changeBeforeClaim(() => {
        changed = true;
        if (change === 'sender') getConnection().prepare('UPDATE peer_messages SET from_user_id = ? WHERE id = ?').run(world.bob, id);
        if (change === 'payer') getConnection().prepare('UPDATE peer_messages SET run_user_id = ? WHERE id = ?').run(world.bob, id);
        if (change === 'proof') fs.writeFileSync(world.transcript(world.b), '{}\n');
        if (change === 'run') host.target.peerRun = { ...host.target.peerRun };
        if (change === 'stopped') host.target.steer.stopAdmitting();
        if (change === 'membership') resetPeerRelayForTests({ isProjectMember: () => false });
      });
      await host.relay.tick();
      assert.ok(changed);
      assert.equal(row(id).attempts, 0);
      assert.equal(host.target.peerRun.parentId, host.wakeId);
    } finally { await host.end(); }
  });
}

test('B-2323: a refused Codex push refunds the attempt and restores the original reply address', async () => {
  const host = await startTurn(true, false);
  try {
    host.proveWake();
    await host.join();
    host.reject();
    const id = queue(world.a, world.b, 3);
    await host.relay.tick();
    await flush();
    const { peerRun } = host.target;
    assert.deepEqual([row(id).attempts, row(id).state, row(id).cause], [0, 'queued', 'steer_not_taken']);
    assert.deepEqual([peerRun.replyParents.get(world.a)?.parentId, peerRun.parentId, peerRun.chainId, peerRun.peerHop],
      [host.wakeId, host.wakeId, row(host.wakeId).chain_id, 3]);
  } finally { await host.end(); }
});

test('B-2323: a Codex rollout ref cannot stand in for a live witness or admit a second report', async () => {
  const host = await startTurn(true, false);
  try {
    host.proveWake();
    await host.join();
    const first = queue(world.d);
    const second = queue(world.e);
    await host.relay.tick();
    host.appendPush();
    await host.relay.tick();
    await flush();
    await host.relay.tick();
    assert.deepEqual([row(first).state, ledger(first), row(second).attempts], ['delivering', false, 0]);
    await host.proveReport(first);
    await flush();
    await host.relay.tick();
    assert.deepEqual([row(first).state, row(second).attempts], ['delivered', 1]);
    await host.proveReport(second);
    await flush();
  } finally { await host.end(); }
});

test('B-2323: recovery never forwards a joined Codex final answer even if only the second peer input survived', () => {
  getConnection().prepare("UPDATE sessions SET provider = 'codex' WHERE session_id = ?").run(world.b);
  const wakeId = queue(world.a);
  const report = queue(world.d);
  assert.ok(peerMessagesDb.claim(wakeId, now, 0));
  assert.ok(peerMessagesDb.claim(report, now, 0, 'steer', null, wakeId));
  for (const id of [wakeId, report]) {
    const text = buildPeerWrapper({ fromSessionId: row(id).from_session_id, fromName: 'Sender',
      fromMode: 'bypass', ref: row(id).ref_token, body: row(id).body });
    append({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  }
  append({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'PRIVATE' } });
  const restarted = createPeerDispatcher(buildPeerDispatcherDependencies({
    env: world.env, isSessionRunLive: () => false, harnessReachable: async () => true,
    codex: { isLive: () => false, reachable: async () => true, isUnsupportedPath: () => false, abort: () => undefined },
    ledgerCostUsd: async () => null, runTurn: async () => assert.fail(),
  }));
  assert.equal(restarted.repairOnBoot(), 2);
  assert.equal(getConnection().prepare("SELECT 1 FROM peer_messages WHERE body LIKE '%PRIVATE%'").get(), undefined);
});

for (const push of [false, true]) {
  for (const full of [false, true]) {
    test(`B-2323: two reports reach a joined ${push ? 'Codex' : 'Claude'} reply before it ends (slots full=${full})`, async () => {
      const host = await startTurn(push, full);
      const { wakeId, relay, target: { peerRun } } = host;
      try {
        const first = queue(world.d, world.b, 3);
        const second = queue(world.e);
        await relay.tick();
        assert.equal(row(first).attempts, 0, 'the wake alone is insufficient');
        await host.join();
        await relay.tick();
        assert.equal(row(first).attempts, 0, 'an unproven wake does not open a second delivery');
        host.proveWake();
        for (const id of [first, second]) {
          await Promise.all([relay.tick(), relay.tick()]);
          assert.deepEqual([row(id).state, row(id).delivery_path, row(id).attempts], ['delivering', 'steer', 1]);
          if (id === first) assert.equal(row(second).attempts, 0, 'there is only one steer at a time');
          await host.proveReport(id);
          await flush();
          await relay.tick();
          await flush();
          assert.deepEqual([row(id).state, row(id).cost_usd_charged, ledger(id)], ['delivered', 0, true]);
          assert.deepEqual([row(wakeId).state, ledger(wakeId)], ['delivering', false]);
          assert.equal(peerRun.steerWatches.length, 0, 'no guard left per accepted report');
          assert.equal(peerRun.wakeId, wakeId);
          assert.equal(peerRun.peerHop, 3);
        }
        assert.equal(peerRun.replyParents.get(world.a)?.parentId, wakeId);
        assert.equal(peerRun.replyParents.get(world.d)?.parentId, first);
        assert.equal(peerRun.replyParents.get(world.e)?.parentId, second);
        assert.equal(host.launches.length, full ? 3 : 1, 'no extra resumed turn');
      } finally { await host.end(); }
      assert.deepEqual([row(wakeId).state, row(wakeId).cost_usd_charged, ledger(wakeId)], ['delivered', 1, true]);
      assert.equal(getConnection().prepare("SELECT 1 FROM peer_messages WHERE body LIKE '%PRIVATE%'").get(), undefined);
    });
  }
}
