import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { monitorTransition } from './maintenance-monitor.js';

test('updater monitor emits only changed availability, outage and recovery', () => {
  const ready = monitorTransition({}, '2.0', false);
  assert.deepEqual(ready.events, ['harness_monitor_available']);
  const stillReady = monitorTransition(ready.next, '2.0', false);
  assert.deepEqual(stillReady.events, []);
  const unavailable = monitorTransition(stillReady.next, null, true);
  assert.deepEqual(unavailable.events, ['harness_monitor_unavailable']);
  assert.deepEqual(monitorTransition(unavailable.next, null, true).events, []);
  assert.deepEqual(monitorTransition(unavailable.next, '2.0', false).events, ['harness_monitor_restored']);
  assert.deepEqual(monitorTransition(ready.next, '2.1', false).events, ['harness_monitor_available']);
});

test('success invokes check only once after release', async () => {
  const { setJob, onSuccessfulUpdate } = await import('./update-jobs.js');
  const calls: string[] = [];
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  const job = { provider: 'codex', status: 'running', done } as import('./update-jobs.js').InternalJob;
  onSuccessfulUpdate(async id => { calls.push(id); });
  setJob(job, {status:'succeeded'});
  setJob(job, {status:'succeeded'});
  assert.deepEqual(calls,[]);
  release();
  await done;
  assert.deepEqual(calls,['codex']);
});

test('all five agents use isolated help probes without a prompt or inherited credentials', async () => {
  const { probeContract } = await import('./post-update-contract.js');
  for (const id of ['claude', 'codex', 'antigravity', 'opencode', 'dsh']) {
    const result = await probeContract(id, '/fixture/bwrap', '/fixture/node_modules/@deepseek-ai/dsh/cli.js',
      async (_cmd, argv, options) => {
        assert.ok(argv.includes('--unshare-all'));
        assert.equal(argv.includes('/node'), id === 'dsh');
        assert.equal(argv.includes('/agent'), id !== 'dsh');
        assert.equal(argv.at(-1), '--help');
        assert.equal(options.env.HOME, '/tmp');
        assert.equal(options.env.PATH, '/bin:/usr/bin');
        assert.equal(options.env.OPENAI_API_KEY, undefined);
        return {code:0, timedOut:false, stdout:'Usage: resume --tools --permission-mode',stderr:'',quiesced:true};
      });
    assert.ok(result);
    assert.ok(result.includes('resume'));
    assert.ok(result.includes('--tools'));
    assert.ok(result.includes('--permission-mode'));
  }
  assert.equal(await probeContract('dsh', '/fixture', '/cli'), null);
  assert.equal(await probeContract('codex', null, '/cli'), null);
  assert.equal(await probeContract('codex', '/fixture', '/cli', async () =>
    ({code:0, timedOut:false, stdout:'1.0.0', stderr:'', quiesced:true})), null);
});
