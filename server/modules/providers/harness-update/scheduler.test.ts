// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as scheduler from './scheduler.js';
import {
  _resetSchedulerPruneClock,
  isSchedulerRunning,
  runDailySnapshotPrune,
  SNAPSHOT_PRUNE_PERIOD_MS,
  startHarnessSnapshotPruneScheduler,
  stopHarnessSnapshotPruneScheduler,
  type SchedulerDeps,
} from './scheduler.js';

test('server boot arms the retention timer after background admission without an immediate prune', () => {
  let pruneCalls = 0;
  startHarnessSnapshotPruneScheduler({ prune: () => { pruneCalls += 1; } });
  assert.equal(isSchedulerRunning(), true);
  assert.equal(pruneCalls, 0, 'arming the timer must not run a tick at boot');
  stopHarnessSnapshotPruneScheduler();
  assert.equal(isSchedulerRunning(), false);

  const serverIndex = readFileSync(path.resolve(
    path.dirname(fileURLToPath(import.meta.url)), '../../../index.js',
  ), 'utf8');
  assert.ok(
    serverIndex.indexOf('startHarnessSnapshotPruneScheduler();')
      > serverIndex.indexOf('await backgroundLifecycle.prepare();'),
    'server startup must arm scheduling only after background admission',
  );
});

test('B-2036: the scheduler exposes no auto-update loop', () => {
  for (const removed of ['runAutoUpdateTick', 'liveSkipReason', 'startHarnessAutoUpdateScheduler']) {
    assert.equal(removed in scheduler, false, removed);
  }
});

test('T-1871: snapshot retention runs at most once a day on the scheduler tick', () => {
  _resetSchedulerPruneClock();
  let runs = 0;
  let now = 5_000;
  const deps: SchedulerDeps = { now: () => now, prune: () => { runs += 1; } };
  assert.equal(runDailySnapshotPrune(deps), true);
  now += SNAPSHOT_PRUNE_PERIOD_MS - 1;
  assert.equal(runDailySnapshotPrune(deps), false);
  now += 1;
  assert.equal(runDailySnapshotPrune(deps), true);
  assert.equal(runs, 2);
  // A failing prune never breaks the tick.
  now += SNAPSHOT_PRUNE_PERIOD_MS;
  assert.equal(runDailySnapshotPrune({ now: () => now, prune: () => { throw new Error('disk'); } }), true);
  _resetSchedulerPruneClock();
});
