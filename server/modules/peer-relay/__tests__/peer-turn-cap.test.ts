/**
 * B-2322 — the time cap of a reply another session woke, over the real steer controller of a
 * push harness (Codex), whose answer about a person's message can come after the cap.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { createSteerRun, type SteerDispatchOutcome } from '@/modules/session-steer/index.js';

import { armTurnCap } from '../peer-turn-cap.js';

function pushRun() {
  const answers: Array<(outcome: SteerDispatchOutcome) => void> = [];
  const run = createSteerRun({
    sessionId: () => 's', turnId: 't', starterUserId: 1, permissionMode: () => 'default', injectionArmed: () => true,
    broadcast: () => undefined, persistStatus: () => undefined, confirmDelivery: async () => false,
    dispatch: () => new Promise((resolve) => { answers.push(resolve); }),
  });
  let sent = 0;
  const send = (extra: object = {}) => run.enqueue({ clientMsgId: `m${++sent}`, senderUserId: 1, senderName: 'a', text: 'x',
    wrapped: 'x', uuid: `u${sent}`, ...extra });
  const answer = async (outcome: SteerDispatchOutcome) => {
    answers.shift()!(outcome);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { run, send, answer };
}

function armed(t: TestContext, ms = 1000) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const push = pushRun();
  const seen = { trips: 0 };
  const cancel = armTurnCap(ms, [push.run], () => { seen.trips++; });
  return { ...push, seen, cancel, tick: (n: number) => t.mock.timers.tick(n) };
}

for (const [outcome, trips] of [['sent', 0], ['unknown', 0], ['rejected', 1]] as const) {
  test(`a message the harness answers "${outcome}" only after the cap: ${trips ? 'the reply stops' : 'the cap is lifted for good'}`, async (t) => {
    const { run, send, answer, seen, tick } = armed(t);
    assert.equal(send().ok, true);
    tick(1000);
    tick(1000);
    assert.equal(seen.trips, 0, 'not stopped while the answer is open');
    assert.equal(run.precheck(), null, 'and still taking messages');
    await answer(outcome);
    tick(250);
    assert.equal(seen.trips, trips);
    tick(1_000_000);
    assert.equal(seen.trips, trips);
  });
}

test('one refused message does not undo another person\'s that was taken', async (t) => {
  const { send, answer, seen, tick } = armed(t);
  send();
  send();
  await answer('sent');
  await answer('rejected');
  tick(5000);
  assert.equal(seen.trips, 0);
});

test('a row of another session never lifts the cap, and a tripped run takes nothing more', async (t) => {
  const { run, send, answer, seen, tick } = armed(t);
  send({ peer: { onSettled: () => undefined } });
  await answer('sent');
  assert.equal(run.personJoin(), 'none');
  tick(1000);
  assert.equal(seen.trips, 1);
  assert.deepEqual(send(), { ok: false, code: 'turn_not_active' });
  assert.equal(run.personJoin(), 'none');
});

test('a turn that ended cancels its cap, also while an answer is open; an infinite cap never fires', async (t) => {
  const { send, seen, cancel, tick } = armed(t);
  send();
  tick(1000);
  cancel();
  tick(10_000);
  armTurnCap(Number.POSITIVE_INFINITY, [], () => { seen.trips++; });
  tick(1_000_000);
  assert.equal(seen.trips, 0);
});
