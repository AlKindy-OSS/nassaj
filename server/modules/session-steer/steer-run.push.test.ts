/**
 * B-2038 stage 4: the push path of the run-owned steer queue (a transport that
 * writes each steer itself, Codex App Server `turn/steer`), and B-1372.
 *
 * At most once: one dispatch per item, never a second one, whatever the
 * outcome. Acceptance is not delivery: only a witness (or the close-time
 * confirmation) settles an accepted item.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SteerDeliveryStatus, SteerEvent } from '../../../shared/session-steer.contract.js';

import { createSteerRun, type SteerDispatchOutcome, type SteerItem } from './steer-run.js';

function harness(outcome: () => Promise<SteerDispatchOutcome>, confirmed = false) {
  const events: SteerEvent[] = [];
  const statuses: Array<[string, SteerDeliveryStatus]> = [];
  const dispatched: string[] = [];
  const run = createSteerRun({
    sessionId: () => 's1', turnId: 't1', starterUserId: 1, permissionMode: () => 'default', injectionArmed: () => true,
    broadcast: event => { events.push(event); },
    persistStatus: (item, status) => { statuses.push([item.clientMsgId, status]); },
    confirmDelivery: async () => confirmed,
    dispatch: (item) => { dispatched.push(item.uuid); return outcome(); },
  });
  return { run, events, statuses, dispatched };
}

const item = (n: number): SteerItem => ({
  clientMsgId: `c${n}`, senderUserId: 2, senderName: 'bob', text: `note ${n}`, wrapped: `<w>${n}</w>`, uuid: `u${n}`,
});
const flush = () => new Promise(resolve => setImmediate(resolve));
const shown = (events: SteerEvent[]) => events.map(event => [event.type, event.deliveryStatus, event.reason ?? null]);

describe('steer run, push dispatch (B-2038)', () => {
  it('B-2323: an uncertain push lifts the time cap but only a confirmed person opens the reply to peers', async () => {
    const h = harness(async () => 'unknown');
    h.run.enqueue(item(1));
    assert.equal(h.run.confirmedPerson(), false);
    await flush();
    assert.equal(h.run.personJoin(), 'joined');
    assert.equal(h.run.confirmedPerson(), false);
    h.run.witness('u1');
    assert.equal(h.run.confirmedPerson(), true);
  });

  it('B-2323: a proven pull peer leaves the in-flight queue immediately and never settles twice', async () => {
    const run = createSteerRun({
      sessionId: () => 's1', turnId: 't1', starterUserId: 1, permissionMode: () => 'default', injectionArmed: () => true,
      broadcast: () => assert.fail(), persistStatus: () => assert.fail(), confirmDelivery: async () => assert.fail(),
    });
    const statuses: string[] = [];
    run.enqueue({ ...item(1), peer: { onSettled: status => statuses.push(status) } });
    assert.equal(run.witness('u1'), false, 'unread');
    await run.take();
    assert.equal(run.witness('u1'), true);
    assert.equal(run.witness('u1'), false);
    assert.equal(run.hasPendingWork(), false);
    assert.equal(run.confirmedPerson(), false);
    run.close('input_closed');
    assert.deepEqual(statuses, ['delivered']);
  });

  it('B-2259: a witnessed peer item resolves only its relay receipt, never a member steer', async () => {
    const h = harness(async () => 'unknown');
    const statuses: string[] = [];
    h.run.enqueue({ ...item(1), peer: { onSettled: status => statuses.push(status) } });
    assert.equal(h.run.findByUuid('u1'), null);
    assert.equal(h.run.witness('another'), false);
    assert.equal(h.run.witness('u1'), true);
    assert.equal(h.run.witness('u1'), false);
    h.run.close('input_closed');
    await flush();
    assert.deepEqual([statuses, h.statuses, h.events], [['delivered'], [], []]);
  });

  it('sent → still queued; the witness settles it delivered, once', async () => {
    const h = harness(async () => 'sent');
    assert.deepEqual(h.run.enqueue(item(1)), { ok: true });
    await flush();
    assert.deepEqual(h.dispatched, ['u1']);
    assert.equal(h.run.hasPendingWork(), true, 'accepted is not delivered');
    assert.deepEqual(h.statuses, []);
    assert.equal(h.run.witness('u1'), true);
    assert.equal(h.run.witness('u1'), false, 'a second witness changes nothing');
    h.run.close('input_closed');
    await flush();
    assert.deepEqual(h.statuses, [['c1', 'delivered']]);
    assert.deepEqual(shown(h.events), [['steer-queued', 'queued', null], ['steer-delivered', 'delivered', null]]);
    assert.deepEqual(h.dispatched, ['u1']);
  });

  it('refused by the transport (turn ended / turn mismatch) → rejected with turn_not_active; never written again', async () => {
    const h = harness(async () => 'rejected');
    h.run.enqueue(item(2));
    await flush();
    assert.deepEqual(h.statuses, [['c2', 'rejected']], 'a definite refusal delivered nothing: rejected, as Claude shows it');
    assert.deepEqual(shown(h.events).at(-1), ['steer-rejected', 'rejected', 'turn_not_active']);
    h.run.close('input_closed');
    await flush();
    assert.deepEqual(h.dispatched, ['u2']);
    assert.equal(h.statuses.length, 1);
  });

  it('unknown (reply lost) → no resend; without a witness the close settles it unconfirmed', async () => {
    const h = harness(async () => 'unknown');
    h.run.enqueue(item(3));
    await flush();
    assert.deepEqual(h.statuses, []);
    h.run.close('input_closed');
    await flush(); await flush();
    assert.deepEqual(h.statuses, [['c3', 'unconfirmed']]);
    assert.deepEqual(h.dispatched, ['u3'], 'written once');
  });

  it('unknown, then the witness arrives → delivered', async () => {
    const h = harness(async () => 'unknown');
    h.run.enqueue(item(4));
    await flush();
    assert.equal(h.run.witness('u4'), true);
    assert.deepEqual(h.statuses, [['c4', 'delivered']]);
  });

  it('a throwing dispatch counts as unknown (never a resend)', async () => {
    const h = harness(async () => { throw new Error('pipe closed'); });
    h.run.enqueue(item(5));
    await flush();
    h.run.close('input_closed');
    await flush(); await flush();
    assert.deepEqual(h.dispatched, ['u5']);
    assert.deepEqual(h.statuses, [['c5', 'unconfirmed']]);
  });

  it('a stopped turn settles what is in flight unconfirmed (turn_aborted)', async () => {
    const h = harness(async () => 'sent');
    h.run.enqueue(item(6));
    await flush();
    h.run.close('turn_aborted');
    assert.deepEqual(h.statuses, [['c6', 'unconfirmed']]);
    assert.deepEqual(shown(h.events).at(-1), ['steer-rejected', 'unconfirmed', 'turn_aborted']);
  });

  it('a witness that lands after the item was settled by a late reply is ignored', async () => {
    let answer: (value: SteerDispatchOutcome) => void = () => {};
    const h = harness(() => new Promise(resolve => { answer = resolve; }));
    h.run.enqueue(item(7));
    assert.equal(h.run.witness('u7'), true, 'the witness may beat the ack');
    answer('sent');
    await flush();
    assert.deepEqual(h.statuses, [['c7', 'delivered']]);
  });
});

describe('B-1372: a throwing onQueued never breaks admission', () => {
  it('the item is still accepted and handed to the generator', async () => {
    const run = createSteerRun({
      sessionId: () => 's1', turnId: 't1', starterUserId: 1, permissionMode: () => 'default', injectionArmed: () => true,
      broadcast: () => {}, persistStatus: () => {}, confirmDelivery: async () => true,
      onQueued: () => { throw new Error('timer re-arm failed'); },
    });
    assert.deepEqual(run.enqueue(item(8)), { ok: true });
    assert.equal((await run.take())?.uuid, 'u8');
  });
});
