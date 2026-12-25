/** T-2255 H1 (ADR-276 D10 point 5): a program past its time limit on a simulated Windows; `taskkill` is a stand-in. */
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, mock, test } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- shared Windows simulation of the platform tests.
import { onSimulatedWindows } from '@/platform/__tests__/simulated-windows.js';

import { runHarnessUpdateCommand } from './run-command.js';

let canKill = true;
let killed: string[][] = [];

before(() => {
  mock.method(childProcess, 'execFile', (_file: string, args: string[], _options: object, done: (error: Error | null) => void) => {
    killed.push(args);
    if (canKill) process.kill(Number(args[1]), 'SIGKILL');
    setImmediate(done, canKill ? null : new Error('access denied'));
  });
  syncBuiltinESMExports();
});
after(() => {
  mock.restoreAll();
  syncBuiltinESMExports();
});

const run = (script: string, timeoutMs: number) => onSimulatedWindows(() =>
  runHarnessUpdateCommand(process.execPath, ['-e', script], { env: {}, timeoutMs }));

test('the whole tree is ended, and only then the run counts as over', async () => {
  killed = [];
  const { timedOut, quiesced } = await run('setInterval(() => {}, 1000)', 300);
  assert.deepEqual([timedOut, quiesced], [true, true]);
  assert.deepEqual([killed.length, killed[0][2], killed[0][3]], [1, '/T', '/F']);
});

test('B14: when taskkill fails, the run is reported as still alive', async () => {
  canKill = false;
  const { timedOut, quiesced } = await run('setTimeout(() => {}, 3000)', 300);
  assert.deepEqual([timedOut, quiesced], [true, false]);
  canKill = true;
});

test('a program that never started says why', async () => {
  const { code, spawnError } = await onSimulatedWindows(() => runHarnessUpdateCommand('/no/such/program', [], { env: {}, timeoutMs: 1000 }));
  assert.deepEqual([code, spawnError], [null, 'ENOENT']);
});
