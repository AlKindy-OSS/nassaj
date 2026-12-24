/**
 * session-process-monitor.run-ledger.test.js (B-213 Stage 1, review M3)
 *
 * The run liveness ledger is written at exactly two sites: when the monitor knows a
 * live CLI pid (once per run, on the poll) and when the run is unregistered (the exact
 * key it recorded). A ledger fault must never break the poll loop. The starter is the
 * innermost writer's JWT user id (M1). Real spawned pids, so /proc reads are genuine.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test, { mock } from 'node:test';

mock.module('../modules/websocket/services/presence.service.js', {
  namedExports: { presenceRunStarted: () => {}, presenceRunState: () => {}, presenceRunStopped: () => {} },
});
mock.module('../modules/websocket/services/open-sessions.service.js', {
  namedExports: { openSessionStarted: () => {}, openSessionStopped: () => {} },
});
mock.module('../modules/websocket/services/session-outcome.service.js', {
  namedExports: { markRunStarted: () => {}, markRunEnded: () => {} },
});
mock.module('./workflow-liveness.js', { namedExports: { registerWorkflowPid: () => {} } });

const starts = [];
const ends = [];
let failStart = false;
mock.module('../modules/providers/services/run-liveness-ledger.service.js', {
  namedExports: {
    recordRunStart: (input) => {
      starts.push(input);
      if (failStart) throw new Error('ledger exploded');
      return { sessionId: input.sessionId, bootId: 'b', cliPid: input.cliPid, cliStartTicks: 't' };
    },
    recordRunEnd: (key) => ends.push(key),
  },
});

const monitor = await import('./session-process-monitor.js');
const POLL_INTERVAL_MS = 5000;

function liveChild() {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  return child;
}
const writerFor = (userId) => ({ userId, send() {} });

test('a live pid is recorded once with its starter; unregister deletes that exact row', async (t) => {
  starts.length = 0;
  ends.length = 0;
  const child = liveChild();
  t.after(async () => { child.kill('SIGKILL'); await once(child, 'exit').catch(() => {}); });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());

  monitor.registerSessionProcess('ledger-run', { provider: 'opencode', writer: writerFor(42), pid: child.pid });
  assert.equal(starts.length, 0, 'not before the poll proves the pid alive');
  t.mock.timers.tick(POLL_INTERVAL_MS);
  t.mock.timers.tick(POLL_INTERVAL_MS);
  assert.deepEqual(starts, [{ sessionId: 'ledger-run', provider: 'opencode', cliPid: child.pid, runTag: null, starterUserId: 42 }],
    'recorded once, not on every poll');

  monitor.unregisterSessionProcess('ledger-run');
  assert.deepEqual(ends, [{ sessionId: 'ledger-run', bootId: 'b', cliPid: child.pid, cliStartTicks: 't' }]);
});

test('a ledger fault never breaks the poll loop or the run, and is not retried every poll', async (t) => {
  starts.length = 0;
  ends.length = 0;
  failStart = true;
  t.after(() => { failStart = false; });
  const child = liveChild();
  t.after(async () => { child.kill('SIGKILL'); await once(child, 'exit').catch(() => {}); });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());
  const sent = [];
  monitor.registerSessionProcess('faulty', { provider: 'claude', writer: { userId: '5', send: (p) => sent.push(p) }, pid: child.pid });
  assert.doesNotThrow(() => t.mock.timers.tick(POLL_INTERVAL_MS));
  t.mock.timers.tick(POLL_INTERVAL_MS);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].starterUserId, 5, 'string JWT ids are stored as the internal number');
  assert.equal(sent.filter((p) => p.processState === 'running').length >= 3, true, 'state broadcasts continue');
  monitor.unregisterSessionProcess('faulty');
  assert.deepEqual(ends, [], 'no key, nothing to delete');
});

test('a pid change ends the old row before the new pid is recorded', async (t) => {
  starts.length = 0;
  ends.length = 0;
  const first = liveChild();
  const second = liveChild();
  t.after(async () => {
    for (const child of [first, second]) { child.kill('SIGKILL'); await once(child, 'exit').catch(() => {}); }
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());
  const writer = writerFor(3);
  monitor.registerSessionProcess('repid', { provider: 'opencode', writer, pid: first.pid });
  t.mock.timers.tick(POLL_INTERVAL_MS);
  monitor.registerSessionProcess('repid', { provider: 'opencode', writer, pid: second.pid });
  assert.deepEqual(ends.map((key) => key.cliPid), [first.pid]);
  t.mock.timers.tick(POLL_INTERVAL_MS);
  assert.deepEqual(starts.map((input) => input.cliPid), [first.pid, second.pid]);
  monitor.unregisterSessionProcess('repid');
  assert.deepEqual(ends.map((key) => key.cliPid), [first.pid, second.pid]);
});

test('B-1132: the first ledger write is announced once, and the key is given only for the run\'s own tag', async (t) => {
  starts.length = 0;
  const child = liveChild();
  t.after(async () => { child.kill('SIGKILL'); await once(child, 'exit').catch(() => {}); });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());
  const events = [];
  const stop = monitor.onRunLedgerRecorded((event) => events.push(event));
  const throwing = monitor.onRunLedgerRecorded(() => { throw new Error('listener exploded'); });
  t.after(() => { stop(); throwing(); });

  monitor.registerSessionProcess('tagged', { provider: 'claude', writer: writerFor(1), pid: child.pid, runTag: 'tag-own' });
  assert.equal(monitor.getRunLedgerKey('tagged', 'tag-own'), null, 'no row before the poll');
  assert.doesNotThrow(() => t.mock.timers.tick(POLL_INTERVAL_MS));
  t.mock.timers.tick(POLL_INTERVAL_MS);
  const key = { sessionId: 'tagged', bootId: 'b', cliPid: child.pid, cliStartTicks: 't' };
  assert.deepEqual(events, [{ sessionId: 'tagged', runTag: 'tag-own', key }], 'announced once');
  assert.deepEqual(monitor.getRunLedgerKey('tagged', 'tag-own'), key);
  assert.equal(monitor.getRunLedgerKey('tagged', 'tag-other'), null, 'another run never gets this row');
  assert.equal(monitor.getRunLedgerKey('tagged', null), null);
  monitor.unregisterSessionProcess('tagged');
  assert.equal(monitor.getRunLedgerKey('tagged', 'tag-own'), null);
});
