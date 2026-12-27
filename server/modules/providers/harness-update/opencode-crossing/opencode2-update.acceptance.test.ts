/**
 * ADR-275 S4 acceptance, in the owner's words: «الزر يجلب أحدث OpenCode 2، وإذا فشل رجع القديم
 * وبقي يعمل». The registry and the release tarball are served by a stubbed fetch; the metadata
 * reader, the verified downloader, the snapshot job and the rollback are the real ones. The
 * self-test is stubbed (opencode2-self-test.real-binary.test.ts runs the real one).
 */

// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import Database from 'better-sqlite3';

import { initializeDatabase } from '@/modules/database/index.js';

import { batchSkipReason } from '../../../../../shared/harness-update-batch.js';
import { _resetHarnessLeases } from '../lease.js';
import { installCompatAsset } from '../opencode-asset.js';
import { startManualRollback } from '../rollback.service.js';
import { loadManifest } from '../snapshot/manifest.js';
import { jobSnapshotDir } from '../snapshot/paths.js';
import { removeFixture, writeFixtureFile } from '../snapshot/__tests__/fixtures.js';
import { _setSnapshotRuntimeOverrides } from '../snapshot-runtime.js';
import { _resetHarnessLaunches, clearHarnessRecoveryBlocked, isHarnessRecoveryBlocked } from '../spawn-admission.js';
import { _setSharedSpawnLedger } from '../spawn-ledger.js';
import { _awaitHarnessJob, _resetHarnessJobs, getHarnessUpdateJob, startHarnessUpdate } from '../update.service.js';
import { HarnessBatches } from '../update-batches.js';
import { _resetLatestCache, getHarnessVersionStatus } from '../version-status.service.js';
import { installSingleFile, liveVersion, makeWorld, type World } from '../__tests__/harness-world.js';
import { fakeFetch, tarGz } from '../__tests__/release-tarball.js';

import { _setCrossingDepsOverrides, type CrossingDeps } from './crossing.service.js';
import { newestGen2Release } from './gen2-release.js';

const META = 'https://registry.npmjs.org/@opencode/cli-linux-x64/latest';
const tarballUrl = (version: string) => `https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-${version}.tgz`;

const worlds: World[] = [];
let w: World;
let binary: string;
let store: string;
let requested: string[];
/** The version the registry advertises; tests change it. */
let latest: string;

/** What the registry answers for `version`; `integrity` replaces the published fingerprint. */
function registry(version: string, over: { integrity?: string; tarball?: string } = {}): typeof fetch {
  const gz = tarGz([
    { name: 'package/package.json', data: Buffer.from('{}') },
    { name: 'package/LICENSE', data: Buffer.from('MIT') },
    { name: 'package/bin/opencode', data: Buffer.from(`opencode v${version}`) },
  ]);
  const integrity = over.integrity ?? `sha512-${createHash('sha512').update(gz).digest('base64')}`;
  const meta = { name: '@opencode/cli-linux-x64', version, dist: { tarball: over.tarball ?? tarballUrl(version), integrity } };
  return fakeFetch({
    [META]: () => Response.json(meta),
    [tarballUrl(version)]: () => new Response(new Uint8Array(gz), { headers: { 'content-length': String(gz.length) } }),
  }, requested);
}

function deps(fetchImpl: typeof fetch, over: Partial<CrossingDeps> = {}): Partial<CrossingDeps> {
  return {
    installedContract: async () => ({ verdict: 'passed', check: null }),
    newestAsset: () => newestGen2Release(fetchImpl),
    installAsset: (opts) => installCompatAsset({ ...opts, stagingParent: w.root, fetchImpl }),
    selfTest: async () => ({ verdict: 'passed', check: null }),
    ...over,
  };
}

const status = () => getHarnessVersionStatus('opencode', {
  runVersion: async (cmd) => fs.readFileSync(cmd, 'utf8'),
  fetchNpmLatest: async (pkg) => (pkg === '@opencode/cli-linux-x64' ? latest : '1.19.7'),
});

/** The owner's click on "Update". */
async function update() {
  const { jobId } = await startHarnessUpdate('opencode', { userId: 1 });
  await _awaitHarnessJob(jobId);
  return getHarnessUpdateJob(jobId)!;
}

/** The old program is back and usable, and no conversation was touched. */
function assertOldKeepsWorking(job: Awaited<ReturnType<typeof update>>): void {
  assert.equal(job.status, 'rolled_back', JSON.stringify(job.error));
  assert.equal(liveVersion(binary), '2.6.4');
  assert.equal(isHarnessRecoveryBlocked('opencode'), false);
  assert.ok(fs.readFileSync(store).includes('conversations'));
}

before(async () => { await initializeDatabase(); });

beforeEach(() => {
  _resetHarnessLeases();
  _resetHarnessJobs();
  _resetHarnessLaunches();
  _resetLatestCache();
  clearHarnessRecoveryBlocked('opencode');
  w = makeWorld();
  worlds.push(w);
  _setSnapshotRuntimeOverrides(w.rt);
  _setSharedSpawnLedger(w.ledger);
  requested = [];
  latest = '2.6.7';
  binary = installSingleFile(w, '.opencode/bin/opencode', 'opencode v2.6.4');
  store = path.join(w.home, '.nassaj-users', '1', '.local', 'share', 'opencode', 'opencode.db');
  writeFixtureFile(store, '');
  const db = new Database(store);
  db.exec('CREATE TABLE session_v2(id,parent_id,directory,title,time_created,time_updated);'
    + 'CREATE TABLE session_message(id,session_id,time_created,time_updated,type,data);'
    + 'CREATE TABLE session_part(ordinal,message_id,session_id,time_created,time_updated,data);'
    + "INSERT INTO session_v2(title) VALUES ('conversations')");
  db.close();
  _setCrossingDepsOverrides(deps(registry(latest)));
});

after(() => {
  _setSnapshotRuntimeOverrides(null);
  _setSharedSpawnLedger(null);
  _setCrossingDepsOverrides(null);
  for (const x of worlds) removeFixture(x.root);
});

test('S4a: the button brings the newest OpenCode 2; no conversation is copied or changed', async () => {
  const before = await status();
  assert.deepEqual([before?.latestVersion, before?.upToDate, before?.updatable, before?.reason], ['2.6.7', false, true, 'update-available']);
  const job = await update();
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
  assert.deepEqual([job.fromVersion, job.toVersion, liveVersion(binary)], ['2.6.4', '2.6.7', '2.6.7']);
  assert.deepEqual(w.commands, [], 'the vendor updater is not run on OpenCode 2');
  assert.equal(loadManifest(jobSnapshotDir(w.snapshotRoot, 'opencode', job.jobId)).stores, null);
  assert.ok(fs.readFileSync(store).includes('conversations'));
  assert.equal((await status())?.upToDate, true);
});

test('S4a: a download that does not match its published fingerprint is never installed', async () => {
  _setCrossingDepsOverrides(deps(registry(latest, { integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}` })));
  assertOldKeepsWorking(await update());
});

test('S4a: with no network the old version stays and works', async () => {
  _setCrossingDepsOverrides(deps(fakeFetch({}, requested)));
  assertOldKeepsWorking(await update());
});

test('S4a: metadata without a sha512, for another package or another address is refused', async () => {
  for (const over of [{ integrity: 'sha1-AAAA' }, { integrity: '' }, { tarball: 'https://evil.example/x.tgz' }]) {
    await assert.rejects(newestGen2Release(registry(latest, over)), JSON.stringify(over));
  }
});

test('S4a: already on the newest: nothing is downloaded', async () => {
  fs.writeFileSync(binary, 'opencode v2.6.7');
  assert.equal((await update()).status, 'noop');
  assert.deepEqual(requested, [META]);
});

test('ADR-269: the ordinary button accepts a new major with the same working contract and can go back', async () => {
  latest = '31.0.0';
  _setCrossingDepsOverrides(deps(registry(latest)));
  const row = await status();
  assert.deepEqual([row?.latestVersion, row?.updatable, row?.reason], [latest, true, 'update-available']);
  const job = await update();
  assert.deepEqual([job.status, liveVersion(binary)], ['succeeded', latest]);
  assert.deepEqual(requested, [META, tarballUrl(latest)]);
  const back = await startManualRollback({ harness: 'opencode', jobId: job.jobId, userId: 1, scope: 'binary', acks: undefined });
  await _awaitHarnessJob(back.jobId);
  assert.equal(liveVersion(binary), '2.6.4');
});

test('ADR-269: an older version with the working contract also uses the ordinary button', async () => {
  fs.writeFileSync(binary, 'opencode 1.19.6');
  assert.equal((await status())?.updatable, true);
  assert.equal((await update()).status, 'succeeded');
});

test('ADR-269: the installed binary must still match the exact verified candidate after the probe', async () => {
  _setCrossingDepsOverrides(deps(registry(latest), {
    selfTest: async () => {
      fs.writeFileSync(binary, 'other program 2.6.8');
      return { verdict: 'passed', check: null };
    },
  }));
  assertOldKeepsWorking(await update());
});

test('the update center points an older installation at the latest migration, outside the patch batch', async () => {
  _setCrossingDepsOverrides(deps(registry(latest), {
    installedContract: async () => ({ verdict: 'failed', check: 'hello' }),
  }));
  const row = await status();
  assert.equal(row?.latestVersion, latest);
  assert.equal(row?.crossing?.toVersion, latest);
  assert.equal(batchSkipReason(row!), 'new_generation');
  await assert.rejects(update(), { code: 'CROSSING_UNAVAILABLE' });
  assert.deepEqual(w.commands, []);
});

test('S4b: a new version that fails the self-test is taken out and the old one keeps working', async () => {
  const tested: string[] = [];
  _setCrossingDepsOverrides(deps(registry(latest), {
    selfTest: async (bin) => { tested.push(liveVersion(bin) ?? ''); return { verdict: 'failed', check: 'block' }; },
  }));
  const job = await update();
  assertOldKeepsWorking(job);
  assert.deepEqual(tested, ['2.6.7'], 'the self-test ran on the new version');
  assert.match(job.log.join('\n'), /self-test failed: block/u);
});

test('S4b: a self-test that could not run does not refuse the new version', async () => {
  for (const selfTest of [async () => ({ verdict: 'not_run', check: 'scratch' }) as const]) {
    fs.writeFileSync(binary, 'opencode v2.6.4');
    _setCrossingDepsOverrides(deps(registry(latest), { selfTest }));
    const job = await update();
    assert.deepEqual([job.status, liveVersion(binary)], ['succeeded', '2.6.7'], JSON.stringify(job.error));
    assert.match(job.log.join('\n'), /self-test could not run/u);
  }
});

test('S4b: going back after a good update returns the program only', async () => {
  const updated = await update();
  const db = new Database(store);
  db.exec("INSERT INTO session_v2(title) VALUES ('conversations and newer ones')");
  db.close();
  const { jobId } = await startManualRollback({ harness: 'opencode', jobId: updated.jobId, scope: 'binary', acks: undefined, userId: 1 });
  await _awaitHarnessJob(jobId);
  assert.equal(liveVersion(binary), '2.6.4', JSON.stringify(getHarnessUpdateJob(jobId)?.error));
  assert.ok(fs.readFileSync(store).includes('conversations and newer ones'));
});

test('S4b: "Update all" updates OpenCode 2 and says so', async () => {
  const batches = new HarnessBatches({
    owner: () => true, parallel: () => 1, readJob: getHarnessUpdateJob,
    inspect: async (id) => (id === 'opencode' ? status() : null),
    launch: (id, userId) => startHarnessUpdate(id, { userId, trigger: 'manual', installedOnly: true }),
    settle: async (jobId) => { await _awaitHarnessJob(jobId); return getHarnessUpdateJob(jobId); },
    installed: async () => liveVersion(binary),
  });
  batches.start(1, { requestId: '11111111-1111-4111-8111-111111111111' });
  while (batches.current(1)?.status !== 'finished') await new Promise((resolve) => { setTimeout(resolve, 5); });
  const row = batches.current(1)?.rows.find((entry) => entry.provider === 'opencode');
  assert.deepEqual([row?.status, row?.reason, row?.fromVersion, row?.toVersion], ['updated', null, '2.6.4', '2.6.7']);
});

test('ADR-269: unclassified probe exceptions never grant an update', async () => {
  _setCrossingDepsOverrides(deps(registry(latest), { selfTest: async () => { throw new Error('unexpected'); } }));
  assertOldKeepsWorking(await update());
});

test('ADR-269: a familiar working binary cannot bypass a new member’s uncovered legacy store', async () => {
  const db = new Database(store);
  db.exec('DROP TABLE session_v2; CREATE TABLE session(id,title)');
  db.close();
  assert.equal((await status())?.reason, 'new-generation');
  await assert.rejects(update(), { code: 'CROSSING_UNAVAILABLE' });
  assert.deepEqual(requested, []);
});
