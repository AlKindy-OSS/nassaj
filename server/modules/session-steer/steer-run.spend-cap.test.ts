/**
 * B-2322: what people's messages become when their reply ends at its spend cap. The transcript holds
 * every one the harness took, so its line alone never makes an unanswered message look delivered.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { SteerEvent } from '../../../shared/session-steer.contract.js';

import { createSteerRun, type SteerItem } from './steer-run.js';

const item = (name: string, peer?: SteerItem['peer']): SteerItem => ({
  clientMsgId: name, senderUserId: 1, senderName: 'alice', text: name, wrapped: name, uuid: `uuid-${name}`, ...(peer ? { peer } : {}),
});

/** A run on the pull path whose transcript holds every message it took. */
async function runWith(...items: SteerItem[]) {
  const events: SteerEvent[] = [];
  const run = createSteerRun({
    sessionId: () => 's1', turnId: 't1', starterUserId: 1, permissionMode: () => 'default', injectionArmed: () => true,
    broadcast: (event) => { if (event.type !== 'steer-queued') events.push(event); },
    persistStatus: () => undefined, confirmDelivery: async () => true,
  });
  for (const one of items) {
    assert.deepEqual(run.enqueue(one), { ok: true });
    await run.take();
  }
  const verdicts = async () => {
    await new Promise((resolve) => { setImmediate(resolve); });
    return Object.fromEntries(events.map((event) => [event.clientMsgId, [event.deliveryStatus, event.unanswered ?? false]]));
  };
  return { run, verdicts };
}
const capError = { subtype: 'error_max_budget_usd' };

test('at the cap: answered stays delivered, picked up or only taken is unconfirmed, a peer row settles as ever', async () => {
  const peerStatuses: string[] = [];
  const [answered, pickedUp, taken] = [item('answered'), item('picked-up'), item('taken')];
  const { run, verdicts } = await runWith(answered, pickedUp, taken, item('peer', { onSettled: (status) => peerStatuses.push(status) }));
  assert.equal(run.noteEcho(answered), 'delivered');
  run.noteModelActivity({});
  assert.equal(run.noteEcho(pickedUp), 'delivered');
  run.reachSpendCap();
  assert.equal(run.precheck(), 'turn_not_active');
  assert.equal(run.noteEcho(taken), 'unconfirmed', 'picked up after the cap: nobody will answer it');
  run.onResult(capError);
  assert.deepEqual(await verdicts(), { answered: ['delivered', false], 'picked-up': ['unconfirmed', true], taken: ['unconfirmed', true] });
  assert.deepEqual(peerStatuses, ['delivered']);
});

test('the watch trips on the very result that answered a message: that one is delivered, the next one is not', async () => {
  const { run, verdicts } = await runWith(item('answered'), item('next'));
  run.onResult({ subtype: 'success', user_message_uuids: ['uuid-answered'] });
  run.reachSpendCap(); // the relay reads the same result right after
  assert.deepEqual(await verdicts(), { answered: ['delivered', false], next: ['unconfirmed', true] });
});

test('without an echo: the ids on the model\'s own frames prove an answer, those on the budget error do not', async () => {
  const { run, verdicts } = await runWith(item('one'), item('two'), item('taken'));
  run.noteModelActivity({ user_message_uuid: 'uuid-two', user_message_uuids: ['uuid-prompt', 'uuid-one', 'uuid-two'] });
  run.noteModelActivity({});
  run.reachSpendCap();
  run.noteModelActivity({ user_message_uuid: 'uuid-taken' });
  run.onResult({ ...capError, user_message_uuid: 'uuid-taken', user_message_uuids: ['uuid-one', 'uuid-two', 'uuid-taken'] });
  assert.deepEqual(await verdicts(), { one: ['delivered', false], two: ['delivered', false], taken: ['unconfirmed', true] });
});

test('without an echo: a message reported as taken counts as answered only once the model went on after it', async () => {
  const { run, verdicts } = await runWith(item('answered'), item('taken'));
  run.notePickedUp('uuid-answered');
  run.noteModelActivity({});
  run.notePickedUp('uuid-taken');
  run.reachSpendCap();
  run.onResult(capError);
  assert.deepEqual(await verdicts(), { answered: ['delivered', false], taken: ['unconfirmed', true] });
});

test('without a cap a result confirms what the run took, as before', async () => {
  const { run, verdicts } = await runWith(item('one'), item('two'));
  run.onResult({ subtype: 'success' });
  assert.deepEqual(await verdicts(), { one: ['delivered', false], two: ['delivered', false] });
});
