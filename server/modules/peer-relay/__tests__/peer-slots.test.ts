/** B-2322 — the slot accounting when a running delivery stops counting against the limit. */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { PeerMessageRow } from '@/modules/database/index.js';

import { createPeerSlots } from '../peer-slots.js';

const turn = () => new Promise((resolve) => setImmediate(resolve));

function world(count: number) {
  let due = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, to_session_id: `s${i}` }) as PeerMessageRow);
  const running = new Map<string, { leave: () => void; end: () => void }>();
  const slots = createPeerSlots({
    limit: 3, open: () => true, listDue: (limit) => due.slice(0, limit), onError: (_row, error) => { throw error; },
    deliver: async (row, _steerOnly, leaveSlot) => {
      due = due.filter(({ id }) => id !== row.id);
      await new Promise<void>((end) => { running.set(row.id, { leave: leaveSlot, end }); });
      running.delete(row.id);
    },
  });
  return { slots, running, ids: () => [...running.keys()], add: (id: string, to: string) => { due.push({ id, to_session_id: to } as PeerMessageRow); } };
}

test('a delivery that left its slot frees exactly one, however often it says so and when it ends', async () => {
  const { slots, running, ids, add } = world(10);
  void slots.run();
  await turn();
  assert.deepEqual(ids(), ['m0', 'm1', 'm2']);
  const first = running.get('m0')!;
  first.leave();
  first.leave();
  await turn();
  assert.deepEqual(ids(), ['m0', 'm1', 'm2', 'm3'], 'one more, once');
  add('m0-next', 's0');
  void slots.run();
  await turn();
  assert.equal(running.has('m0-next'), false, 'its session is still taken');
  first.end();
  await turn();
  await turn();
  assert.deepEqual(ids(), ['m1', 'm2', 'm3'], 'its end frees no second slot');
  first.leave();
  await turn();
  assert.equal(running.size, 3, 'nor does a late call after it ended');
  running.get('m1')!.end();
  await turn();
  await turn();
  assert.deepEqual(ids(), ['m2', 'm3', 'm4']);
});
