/** T-2255 W3: the server starts no Codex at boot on Windows while Codex is refused there. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, beforeEach, it, mock } from 'node:test';

const { runCodexBootProbes } = await import('../codex-boot-probes.js');

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const PROGRAM = '/opt/codex/bin/codex';
const started: string[] = [];
let identityReads = 0;
const acquire = () => {
  identityReads += 1;
  return Object.freeze({ executablePath: PROGRAM, releaseRoot: '/opt/codex', version: '0.156.0', sha256: 'a'.repeat(64) }) as never;
};

before(() => {
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const) {
    mock.method(childProcess, name, (file: string) => { started.push(file); throw new Error('no process in this test'); });
  }
  syncBuiltinESMExports();
});
beforeEach(() => { started.length = 0; identityReads = 0; });
after(() => { mock.restoreAll(); syncBuiltinESMExports(); });

it('boot on Windows starts no process and does not even look for Codex', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try { await runCodexBootProbes(acquire); } finally { Object.defineProperty(process, 'platform', platform); }
  assert.deepEqual([started, identityReads], [[], 0]);
});

it('boot on Linux still runs all three probes', async () => {
  await runCodexBootProbes(acquire);
  assert.equal(identityReads, 3);
  assert.ok(started.length > 0);
});
