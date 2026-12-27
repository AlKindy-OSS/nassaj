/**
 * T-2255 H1 (ADR-276 D10 point 4, B11): every OpenCode download follows the system and processor. The
 * ordinary update and the crossing run with their shipped package choice; only the network answers here.
 */
// FIRST import: HOME becomes a sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';

import { initializeDatabase } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { fakeFetch, tarGz, type Entry } from '../__tests__/release-tarball.js';
import { installSingleFile, liveVersion, makeWorld, type World } from '../__tests__/harness-world.js';
import { _resetHarnessLeases } from '../lease.js';
import { installCompatAsset } from '../opencode-asset.js';
import { removeFixture } from '../snapshot/__tests__/fixtures.js';
import { _setSnapshotRuntimeOverrides } from '../snapshot-runtime.js';
import { _resetHarnessLaunches, clearHarnessRecoveryBlocked } from '../spawn-admission.js';
import { _setSharedSpawnLedger } from '../spawn-ledger.js';
import { _awaitHarnessJob, _resetHarnessJobs, getHarnessUpdateJob, startHarnessUpdate } from '../update.service.js';

import { _setCrossingDepsOverrides, startOpenCodeCrossing } from './crossing.service.js';
import { newestGen2Release } from './gen2-release.js';

const VERSION = '2.6.7';
const REGISTRY = 'https://registry.npmjs.org/@opencode';
const PROGRAM = Buffer.from(`opencode v${VERSION}`);
const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;

const worlds: World[] = [];
let world: World;
let requested: string[];

/** The registry, holding `build` alone: asking for any other package answers 404. */
function registry(build: string, entries: Entry[]): typeof fetch {
  const archive = tarGz(entries);
  const tarball = `${REGISTRY}/${build}/-/${build}-${VERSION}.tgz`;
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  return fakeFetch({
    [`${REGISTRY}/${build}/latest`]: () => Response.json({ version: VERSION, dist: { tarball, integrity } }),
    [tarball]: () => new Response(new Uint8Array(archive), { headers: { 'content-length': String(archive.length) } }),
  }, requested);
}

const LINUX_ENTRIES = [{ name: 'package/package.json', data: Buffer.from('{}') }, { name: 'package/bin/opencode', data: PROGRAM }];
const urls = (build: string) => [`${REGISTRY}/${build}/latest`, `${REGISTRY}/${build}/-/${build}-${VERSION}.tgz`];

before(async () => { await initializeDatabase(); });

beforeEach(() => {
  _resetHarnessLeases();
  _resetHarnessJobs();
  _resetHarnessLaunches();
  clearHarnessRecoveryBlocked('opencode');
  requested = [];
  world = makeWorld();
  worlds.push(world);
  _setSnapshotRuntimeOverrides(world.rt);
  _setSharedSpawnLedger(world.ledger);
  _setCrossingDepsOverrides({
    bridgeReady: () => true, platformRefusal: () => null, dataHomeOverridden: () => false,
    installedContract: async () => ({ verdict: 'passed', check: null }),
    selfTest: async () => ({ verdict: 'passed', check: null }),
    installAsset: (options) => installCompatAsset({ ...options, stagingParent: world.root }),
  });
});

afterEach(() => {
  mock.restoreAll();
  Object.defineProperty(process, 'arch', arch);
});

after(() => {
  _setSnapshotRuntimeOverrides(null);
  _setSharedSpawnLedger(null);
  _setCrossingDepsOverrides(null);
  for (const { root } of worlds) removeFixture(root);
});

function onProcessor(name: string, build: string): void {
  Object.defineProperty(process, 'arch', { ...arch, value: name });
  mock.method(globalThis, 'fetch', registry(build, LINUX_ENTRIES));
}

async function finished(jobId: string) {
  await _awaitHarnessJob(jobId);
  return getHarnessUpdateJob(jobId)!;
}

/** The owner's click on "Move to OpenCode 2", the warning accepted. */
async function cross() {
  const refusal = await startOpenCodeCrossing({ userId: 1, acks: undefined }).catch((error: unknown) => error);
  assert.ok(refusal instanceof AppError);
  const { required } = refusal.details as { required: { kind: string; token: string }[] };
  return startOpenCodeCrossing({ userId: 1, acks: required.map(({ kind, token }) => ({ kind, token })) });
}

for (const [processor, build] of [['x64', 'cli-linux-x64'], ['arm64', 'cli-linux-arm64']]) {
  test(`the ordinary update on Linux ${processor} installs ${build}`, async () => {
    const program = installSingleFile(world, '.opencode/bin/opencode', 'opencode v2.6.4');
    onProcessor(processor, build);
    const { status, error } = await finished((await startHarnessUpdate('opencode', { userId: 1 })).jobId);
    assert.equal(status, 'succeeded', JSON.stringify(error));
    assert.equal(liveVersion(program), VERSION);
    assert.deepEqual(requested, urls(build));
  });

  test(`the crossing on Linux ${processor} installs ${build}`, async () => {
    const program = installSingleFile(world, '.opencode/bin/opencode', 'opencode 1.19.6');
    onProcessor(processor, build);
    _setCrossingDepsOverrides({
      bridgeReady: () => true, platformRefusal: () => null, dataHomeOverridden: () => false,
      installedContract: async () => ({ verdict: 'failed', check: 'hello' }),
      selfTest: async () => ({ verdict: 'passed', check: null }),
      installAsset: (options) => installCompatAsset({ ...options, stagingParent: world.root }),
    });
    const { status, error } = await finished((await cross()).jobId);
    assert.equal(status, 'succeeded', JSON.stringify(error));
    assert.equal(liveVersion(program), VERSION);
    assert.deepEqual([...new Set(requested)], urls(build));
  });
}

const windows = { platform: 'win32', arch: 'x64' };
const FOLDERS = [{ name: 'package/', type: '5' }, { name: 'package/bin/', type: '5' }];
const WINDOWS_ENTRIES = [...FOLDERS, { name: 'package/bin/opencode.exe', data: PROGRAM }, { name: 'package/package.json', data: Buffer.from('{}') }];

async function installWindowsArchive(entries: Entry[]): Promise<string> {
  const fetchImpl = registry('cli-windows-x64', entries);
  const spec = await newestGen2Release(fetchImpl, windows);
  const destPath = path.join(world.home, 'opencode.exe');
  await installCompatAsset({ jobId: 'job-1', spec: spec!, destPath, stagingParent: world.root, fetchImpl, readVersion: () => VERSION });
  return destPath;
}

test('the Windows archive installs its program; its folders are read past and never created', async () => {
  const program = await installWindowsArchive(WINDOWS_ENTRIES);
  assert.deepEqual(fs.readFileSync(program), PROGRAM);
  assert.deepEqual(requested, urls('cli-windows-x64'));
  assert.deepEqual(fs.readdirSync(world.root), ['home'], 'neither a folder of the archive nor a work folder is left');
});

test('a folder entry with an unsafe name or with content is still refused', async () => {
  for (const hostile of [{ name: '../out/', type: '5' }, { name: '/out/', type: '5' }, { name: 'package/x/', type: '5', data: Buffer.from('x') }]) {
    await assert.rejects(installWindowsArchive([hostile, ...WINDOWS_ENTRIES]), { code: 'ASSET_ENTRY_UNSAFE' }, hostile.name);
  }
});

test('the Linux archive may still not carry folders, and a computer without a build is refused', async () => {
  const fetchImpl = registry('cli-linux-x64', LINUX_ENTRIES);
  assert.equal((await newestGen2Release(fetchImpl, { platform: 'linux', arch: 'x64' }))?.skipFolders, undefined);
  await assert.rejects(newestGen2Release(fetchImpl, { platform: 'darwin', arch: 'arm64' }), /no build/u);
});
