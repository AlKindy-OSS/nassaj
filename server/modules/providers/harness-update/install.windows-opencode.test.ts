/** T-2255 H1 (ADR-276 D10 point 4; B2, B6 to B8): the button installs OpenCode on a simulated Windows. */
// FIRST import: HOME becomes a sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';

import { fakeFetch, tarGz, type Entry } from './__tests__/release-tarball.js';
import { ended, install, makeWindowsWorld, opencodeExe, workFolder, workLeft, type WindowsWorld } from './__tests__/windows-install-world.js';
import { _setInstallTestDeps } from './install.service.js';

const VERSION = '2.6.7';
const BUILD = 'https://registry.npmjs.org/@opencode/cli-windows-x64';
const PROGRAM = Buffer.from('MZ fake opencode');
const ENTRIES: Entry[] = [{ name: 'package/', type: '5' }, { name: 'package/bin/', type: '5' },
  { name: 'package/bin/opencode.exe', data: PROGRAM }, { name: 'package/package.json', data: Buffer.from('{}') }];

let world: WindowsWorld;

function registry(integrityOf?: Buffer): typeof fetch {
  const archive = tarGz(ENTRIES);
  const tarball = `${BUILD}/-/cli-windows-x64-${VERSION}.tgz`;
  const integrity = `sha512-${createHash('sha512').update(integrityOf ?? archive).digest('base64')}`;
  return fakeFetch({
    [`${BUILD}/latest`]: () => Response.json({ version: VERSION, dist: { tarball, integrity } }),
    [tarball]: () => new Response(new Uint8Array(archive), { headers: { 'content-length': String(archive.length) } }),
  }, world.fetched);
}

beforeEach(() => {
  world = makeWindowsWorld();
  world.version = () => ended({ stdout: `opencode v${VERSION}\n` });
  world.deps.fetchImpl = registry();
});
afterEach(() => {
  mock.restoreAll();
  _setInstallTestDeps(null);
});

test('B2: one press installs OpenCode at its place', async () => {
  const job = await install(world, 'opencode');
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
  assert.equal(job.toVersion, VERSION);
  assert.deepEqual(fs.readFileSync(opencodeExe), PROGRAM);
  assert.deepEqual(fs.readdirSync(path.dirname(opencodeExe)), ['opencode.exe'], 'neither a second command nor a leftover');
  assert.deepEqual(workLeft(), []);
  const [first, second] = world.runs;
  assert.deepEqual([path.dirname(path.dirname(first.cmd)), second.cmd, world.runs.length], [workFolder, opencodeExe, 2]);
  assert.equal(first.opts.timeoutMs, 60_000);
});

const FAILURES: Record<string, { code: string; arrange: (w: WindowsWorld) => void }> = {
  'a changed byte': { code: 'digest_mismatch', arrange: (w) => { w.deps.fetchImpl = registry(Buffer.from('other')); } },
  'no network': { code: 'download_failed', arrange: (w) => { w.deps.fetchImpl = async () => { throw new TypeError('fetch failed'); }; } },
  'an old processor': { code: 'processor_unsupported', arrange: (w) => { w.version = () => ended({ code: 0xC000001D }); } },
  'a blocked program': { code: 'program_blocked', arrange: (w) => { w.version = () => ended({ code: null, spawnError: 'EPERM' }); } },
  'a program that is silent once installed': { code: 'verify_failed',
    arrange: (w) => { w.version = (program) => ended({ stdout: program === opencodeExe ? '' : `opencode v${VERSION}` }); } },
};

for (const [name, { code, arrange }] of Object.entries(FAILURES)) {
  test(`B6: ${name} ends with ${code} and leaves nothing`, async () => {
    arrange(world);
    assert.equal((await install(world, 'opencode')).error?.code, code);
    assert.equal(fs.existsSync(opencodeExe), false);
    assert.deepEqual(workLeft(), []);
  });
}

test('a file held for a moment only delays the install', async () => {
  let refusals = 0;
  for (const name of ['linkSync', 'renameSync'] as const) {
    const real = fs[name].bind(fs);
    mock.method(fs, name, (from: string, to: string) => {
      if (to === opencodeExe && refusals < 4) {
        refusals += 1;
        throw Object.assign(new Error('held'), { code: 'EBUSY' });
      }
      real(from, to);
    });
  }
  assert.equal((await install(world, 'opencode')).status, 'succeeded');
  assert.equal(refusals, 4);
});

test('B8: a damaged opencode.exe is refused and unchanged', async () => {
  fs.mkdirSync(path.dirname(opencodeExe), { recursive: true });
  fs.writeFileSync(opencodeExe, 'damaged');
  await assert.rejects(install(world, 'opencode'), { code: 'HARNESS_INSTALL_INVALID' });
  assert.equal(fs.readFileSync(opencodeExe, 'utf8'), 'damaged');
});

test('B7: half a copy of a Nassaj that was closed by force is removed by the next install', async () => {
  fs.mkdirSync(path.dirname(opencodeExe), { recursive: true });
  fs.writeFileSync(`${opencodeExe}.nassaj-restore-7d0c1f0e-0000-4000-8000-000000000001`, 'MZ half');
  assert.equal((await install(world, 'opencode')).status, 'succeeded');
  assert.deepEqual(fs.readdirSync(path.dirname(opencodeExe)), ['opencode.exe']);
});

test('an opencode.exe that the user installed during the download stays, also when ours fails', async () => {
  const placeByHand = () => { fs.writeFileSync(opencodeExe, 'MZ mine'); };
  for (const [integrityOf, code] of [[undefined, 'HARNESS_ALREADY_INSTALLED'], [Buffer.from('other'), 'digest_mismatch']] as const) {
    fs.rmSync(opencodeExe, { force: true });
    const vendor = registry(integrityOf);
    world.deps.fetchImpl = (async (url: string) => { if (url.endsWith('.tgz')) placeByHand(); return vendor(url); }) as typeof fetch;
    assert.equal((await install(world, 'opencode')).error?.code, code);
    assert.equal(fs.readFileSync(opencodeExe, 'utf8'), 'MZ mine');
  }
});
