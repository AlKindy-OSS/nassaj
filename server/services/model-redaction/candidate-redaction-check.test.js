/**
 * T-2273: the check a downloaded release runs on itself before the update installs it: does its own
 * redaction hide a made-up secret on this machine? Real bundle and real hook, in a throwaway folder.
 *
 * Runner: node:test (npm run test:server).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkCandidateRedaction } from './candidate-redaction-check.js';
import { defaultBundleSource } from './redaction-bundle-deploy.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-redaction-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let seq = 0;
const throwaway = () => {
  seq += 1;
  const home = path.join(root, `home${seq}`);
  fs.mkdirSync(home);
  return home;
};
const env = (home) => ({ PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home });

it('passes a healthy release', async () => {
  const home = throwaway();
  assert.deepEqual(await checkCandidateRedaction({ sourceDir: defaultBundleSource(), home, env: env(home) }),
    { problems: [], outcome: 'masked' });
});

it('a release whose redaction files are damaged or missing does not pass', async () => {
  const damaged = path.join(root, 'damaged');
  fs.cpSync(defaultBundleSource(), damaged, { recursive: true });
  fs.appendFileSync(path.join(damaged, 'hook.js'), '\n// damaged\n');
  for (const sourceDir of [damaged, path.join(root, 'absent')]) {
    const home = throwaway();
    assert.deepEqual(await checkCandidateRedaction({ sourceDir, home, env: env(home), logger: { warn() {} } }),
      { problems: ['bundle_source_mismatch'], outcome: null });
  }
});

it('a release that lets the secret through does not pass; a busy machine is not a failure', async () => {
  for (const [outcomes, expected] of [
    [['raw', 'raw'], { problems: ['self_test:raw'], outcome: 'raw' }],
    [['no_output', 'masked'], { problems: [], outcome: 'masked' }],
    [['deadline', 'deadline'], { problems: [], outcome: 'deadline' }],
  ]) {
    const home = throwaway();
    const left = [...outcomes];
    assert.deepEqual(await checkCandidateRedaction({ sourceDir: defaultBundleSource(), home, env: env(home),
      selfTest: async () => left.shift() }), expected);
  }
});

it('as a command: prints one JSON line and writes only inside the throwaway folder', () => {
  const home = throwaway();
  const realHome = os.homedir();
  const before = fs.readdirSync(realHome, { recursive: true }).length;
  const script = fileURLToPath(new URL('./candidate-redaction-check.js', import.meta.url));
  const run = spawnSync(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), script, defaultBundleSource(), home],
    { cwd: process.cwd(), env: { ...env(home), NODE_OPTIONS: process.env.NODE_OPTIONS ?? '' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim().split('\n').at(-1)), { problems: [], outcome: 'masked' });
  assert.equal(fs.readdirSync(realHome, { recursive: true }).length, before);
  assert.ok(fs.existsSync(path.join(home, 'bundle')));
});
