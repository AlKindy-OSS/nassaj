/**
 * B-2260: a process that is just exiting has an unreadable environ for a moment before it is a
 * zombie. One such process of our uid, from any chat on the host, makes a finished cleanup
 * `hidden`, and that fences the member's Codex session although nothing of the turn is left.
 *
 * A hidden final scan needs two consecutive clean scans before the session can continue.
 * Fake /proc only: nothing real is read or signalled.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cleanupCodexTurnProcesses, mapCodexStartedOutcome } from '../codex-turn-cleanup.js';
import { isProcessAlive } from '../../../../execution-permissions/index.js';

import { FakeProcFs, type FakeProc, msToTicks, ticksToMs } from './fake-proc.js';

const TAG = 'pe-1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b';
const PAIR = `CCUI_PROCESS_TAG=${TAG}`;
const LAUNCH_MS = ticksToMs(5_000);
const AFTER = msToTicks(LAUNCH_MS) + 50;
const UNREADABLE: FakeProc = { pid: 900, ppid: 1, comm: 'x', startTicks: AFTER, hiddenEnviron: true };

/** Cleans up after a failed turn; `later` changes the process table at each poll. */
async function cleanUp(fs: FakeProcFs, later: (fs: FakeProcFs, poll: number) => void = () => undefined) {
  const deps = fs.cleanupDeps();
  let polls = 0;
  const result = await cleanupCodexTurnProcesses({ tag: TAG, launchMs: LAUNCH_MS }, {
    ...deps,
    sleep: async (ms: number) => {
      await deps.sleep(ms);
      assert.equal(ms, 100);
      later(fs, ++polls);
    },
  });
  return { result, polls, settled: mapCodexStartedOutcome({ aborted: false, failed: true, cleanup: result }) };
}

describe('B-2260: an unreadable process at the end of a failed Codex turn', () => {
  it('that exits a moment later does not fence the session', async () => {
    const fs = new FakeProcFs().add(UNREADABLE);
    const { result, polls, settled } = await cleanUp(fs, (procs) => { procs.procs.delete(900); });
    assert.equal(result.outcome, 'absent');
    assert.equal(settled, 'failed');
    assert.equal(polls, 2);
    assert.deepEqual(result.finalScans, { hidden: 1, absent: 2, present: 0, uncertain: 0 });
    assert.deepEqual(fs.signals, []);
  });

  it('that stays unreadable keeps the outcome unknown and is never signalled', async () => {
    const fs = new FakeProcFs().add(UNREADABLE);
    const { result, polls, settled } = await cleanUp(fs);
    assert.equal(polls, 10);
    assert.equal(result.outcome, 'hidden');
    assert.equal(settled, 'reconciled_unknown');
    assert.deepEqual(fs.signals, []);
  });

  it('is not cleared by another one that exits', async () => {
    const fs = new FakeProcFs().add(UNREADABLE).add({ ...UNREADABLE, pid: 901 });
    const { settled } = await cleanUp(fs, (procs) => { procs.procs.delete(900); });
    assert.equal(settled, 'reconciled_unknown');
  });

  it('is not cleared when its pid passes to another unreadable process', async () => {
    const fs = new FakeProcFs().add(UNREADABLE);
    const { settled } = await cleanUp(fs, (procs) => { procs.add({ ...UNREADABLE, startTicks: AFTER + 9 }); });
    assert.equal(settled, 'reconciled_unknown');
  });

  const isAlive = (fs: FakeProcFs, pid: number) => fs.procs.has(pid);
  it('that turns out to be the turn\'s own is stopped, or the outcome stays unknown', async () => {
    const fs = new FakeProcFs().add(UNREADABLE);
    const { settled } = await cleanUp(fs, (procs) => { procs.add({ ...UNREADABLE, hiddenEnviron: false, env: [PAIR] }); });
    assert.ok(!isAlive(fs, 900) || settled === 'reconciled_unknown');
  });

  it('that leaves a process of the turn behind: it is stopped, or the outcome stays unknown', async () => {
    const fs = new FakeProcFs().add(UNREADABLE);
    const { settled } = await cleanUp(fs, (procs) => {
      procs.procs.delete(900);
      procs.add({ pid: 902, ppid: 1, comm: 'child', startTicks: AFTER + 5, env: [PAIR] });
    });
    assert.ok(!isAlive(fs, 902) || settled === 'reconciled_unknown');
  });

  it('does not wait on a clean final scan', async () => {
    const { polls, result } = await cleanUp(new FakeProcFs());
    assert.equal(result.outcome, 'absent');
    assert.equal(polls, 0);
  });

  it('resets the clean count when hidden returns', async () => {
    const fs = new FakeProcFs().add(UNREADABLE);
    const { result, polls } = await cleanUp(fs, (procs, poll) => {
      if (poll === 2) procs.add(UNREADABLE);
      else procs.procs.delete(900);
    });
    assert.equal(result.outcome, 'absent');
    assert.equal(polls, 4);
  });

  it('one clean scan at the deadline is not enough', async () => {
    const fs = new FakeProcFs().add(UNREADABLE);
    const { result, polls, settled } = await cleanUp(fs, (procs, poll) => {
      if (poll === 10) procs.procs.delete(900);
    });
    assert.equal(polls, 10);
    assert.equal(result.outcome, 'hidden');
    assert.equal(settled, 'reconciled_unknown');
  });

  it('a tagged process after one clean scan ends retries without signalling it', async () => {
    const fs = new FakeProcFs().add(UNREADABLE);
    const { result, polls, settled } = await cleanUp(fs, (procs, poll) => {
      procs.procs.delete(900);
      if (poll === 2) procs.add({ pid: 901, ppid: 1, env: [PAIR], startTicks: AFTER });
    });
    assert.equal(polls, 2);
    assert.equal(result.outcome, 'present');
    assert.equal(settled, 'reconciled_unknown');
    assert.deepEqual(fs.signals, []);
  });

  it('an unreadable stat after one clean scan is uncertain and ends retries', async () => {
    const fs = new FakeProcFs().add(UNREADABLE);
    const read = fs.readFile;
    fs.readFile = file => {
      if (file === '/proc/901/stat') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return read(file);
    };
    const { result, polls, settled } = await cleanUp(fs, (procs, poll) => {
      procs.procs.delete(900);
      if (poll === 2) procs.add({ ...UNREADABLE, pid: 901 });
    });
    assert.equal(polls, 2);
    assert.equal(result.outcome, 'uncertain');
    assert.equal(settled, 'reconciled_unknown');
  });

  for (const threads of [1, 2, NaN]) {
    it(`a zombie leader with ${threads} threads is gone only with proof of no siblings`, async () => {
      const fs = new FakeProcFs().add({ ...UNREADABLE, state: 'Z', threads });
      assert.equal(isProcessAlive({ pid: 900, startTicks: String(AFTER) }, fs.deps()), threads !== 1);
      const { result, settled } = await cleanUp(fs);
      assert.equal(result.outcome, threads === 1 ? 'absent' : threads === 2 ? 'hidden' : 'uncertain');
      assert.equal(settled, threads === 1 ? 'failed' : 'reconciled_unknown');
      assert.deepEqual(fs.signals, []);
    });
  }
});
