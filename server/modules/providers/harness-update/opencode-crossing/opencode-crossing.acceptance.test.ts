/**
 * ADR-268 S6 acceptance, in the owner's terms: "the update button shows the OpenCode 2
 * crossing with its warning, takes a snapshot, installs 2.6.4 into an isolated HOME, and
 * rollback restores 1.x + DBs".
 *
 * Fake world under /var/tmp (harness-world.ts): the install root `~/.opencode` (binary,
 * the vendor's `opencode2` shim, plugin node_modules), real SQLite member stores in WAL mode
 * and `auth.json` for the host and two members. The gen-2 asset installer and the parity
 * self-test are stubbed; `opencode-crossing.real-binary.test.ts` runs the real ones.
 */

// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import Database from 'better-sqlite3';

import { initializeDatabase } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { reconcileHarnessSnapshots } from '../boot-reconcile.js';
import { _resetHarnessLeases } from '../lease.js';
import { listHarnessSnapshots, startManualRollback, startRestoreCompatible } from '../rollback.service.js';
import { hashFile } from '../snapshot/durable-fs.js';
import { loadManifest } from '../snapshot/manifest.js';
import { jobSnapshotDir } from '../snapshot/paths.js';
import { assertSnapshotCountWithinCap } from '../snapshot/retention.js';
import { removeFixture, writeFixtureFile } from '../snapshot/__tests__/fixtures.js';
import { pruneHarnessSnapshots } from '../harness-retention.js';
import { _setSnapshotRuntimeOverrides, resolveSnapshotRuntime } from '../snapshot-runtime.js';
import {
  _resetHarnessLaunches, clearHarnessRecoveryBlocked, isHarnessRecoveryBlocked, markHarnessRecoveryBlocked,
} from '../spawn-admission.js';
import { _setSharedSpawnLedger } from '../spawn-ledger.js';
import { _awaitHarnessJob, _resetHarnessJobs, getHarnessUpdateJob, startHarnessUpdate } from '../update.service.js';
import { getHarnessVersionStatus, invalidateInstalledVersion } from '../version-status.service.js';
import { liveVersion, makeWorld, ok, type World } from '../__tests__/harness-world.js';

import { serverDataHomeOverridden } from './crossing-deps.js';
import { _setCrossingDepsOverrides, startOpenCodeCrossing, type CrossingDeps } from './crossing.service.js';

const GEN1 = 'opencode 1.19.6';
const GEN2 = 'opencode v2.6.4';
const SHIM = '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n';

const worlds: World[] = [];
let w: World;
let selfTests: string[];

before(async () => {
  await initializeDatabase();
});

beforeEach(() => {
  _resetHarnessLeases();
  _resetHarnessJobs();
  _resetHarnessLaunches();
  clearHarnessRecoveryBlocked('opencode');
  invalidateInstalledVersion('opencode');
  w = makeWorld();
  worlds.push(w);
  _setSnapshotRuntimeOverrides(w.rt);
  _setSharedSpawnLedger(w.ledger);
  selfTests = [];
  _setCrossingDepsOverrides(readyDeps());
});

after(() => {
  _setSnapshotRuntimeOverrides(null);
  _setSharedSpawnLedger(null);
  _setCrossingDepsOverrides(null);
  for (const x of worlds) removeFixture(x.root);
});

const root = () => path.join(w.home, '.opencode');
const binary = () => path.join(root(), 'bin', 'opencode');
const shim = () => path.join(root(), 'bin', 'opencode2');
const dataDir = (member: string | null) => (member === null
  ? path.join(w.home, '.local', 'share', 'opencode')
  : path.join(w.home, '.nassaj-users', member, '.local', 'share', 'opencode'));

/** A gen-2 "asset": the stub installs these bytes over the live binary path. */
function gen2AssetDeps(): Pick<CrossingDeps, 'asset' | 'installAsset'> {
  const pinned = path.join(w.root, 'pinned-opencode2');
  writeFixtureFile(pinned, GEN2, 0o755);
  return {
    asset: {
      url: 'https://registry.npmjs.org/x.tgz', allowedHosts: ['registry.npmjs.org'], maxRedirects: 0, size: 1, capBytes: 2,
      tarballSha256: 'x', entryName: 'package/bin/opencode', binarySha256: hashFile(pinned).sha256, version: '2.6.4',
      maxUncompressedBytes: 2,
    },
    installAsset: async (opts) => {
      const tmp = `${opts.destPath}.tmp-test`;
      fs.copyFileSync(pinned, tmp);
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, opts.destPath);
    },
  };
}

function readyDeps(over: Partial<CrossingDeps> = {}): Partial<CrossingDeps> {
  return {
    bridgeReady: () => true,
    platformRefusal: () => null,
    dataHomeOverridden: () => false,
    selfTest: async (bin) => { selfTests.push(bin); return true; },
    ...gen2AssetDeps(),
    ...over,
  };
}

/** A real SQLite store in WAL mode with one legacy session row, plus the member's auth.json. */
function writeMemberStore(member: string | null, auth: string): string {
  const dir = dataDir(member);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'opencode.db');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT); INSERT INTO session VALUES ('ses_1', 'before');");
  db.close();
  writeFixtureFile(path.join(dir, 'auth.json'), auth, 0o600);
  return file;
}

/** Gen 1 laid out the way the official installer leaves it. */
function installGen1(): void {
  writeFixtureFile(binary(), GEN1, 0o755);
  writeFixtureFile(shim(), SHIM, 0o755);
  writeFixtureFile(path.join(root(), 'package.json'), '{"dependencies":{"@opencode-ai/plugin":"1.0.0"}}');
  writeFixtureFile(path.join(root(), 'node_modules', '@opencode-ai', 'plugin', 'index.js'), 'export {}');
}

/** What a member's first gen-2 turn does to their store: migrate it and rotate the key. */
function migrateLikeGen2(file: string): void {
  const db = new Database(file);
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY); INSERT INTO session_v2 VALUES ('ses_2');");
  db.close();
  fs.writeFileSync(path.join(path.dirname(file), 'auth.json'), '{"zai":{"type":"api","key":"after"}}');
}

function tables(file: string): string[] {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
      .map((row) => row.name);
  } finally {
    db.close();
  }
}

type Required = { kind: string; token: string; textEn: string; textAr: string }[];

async function requiredOf(p: Promise<unknown>): Promise<Required> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof AppError && e.code === 'CONFIRMATION_REQUIRED', String(e));
    return (e.details as { required: Required }).required;
  }
  throw new Error('expected CONFIRMATION_REQUIRED');
}

const codeOf = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;
const acksOf = (required: Required) => required.map((r) => ({ kind: r.kind, token: r.token }));

/** The owner's click on "Move to OpenCode 2", the warning accepted. */
async function cross(): Promise<string> {
  const required = await requiredOf(startOpenCodeCrossing({ userId: 1, acks: undefined }));
  const job = await startOpenCodeCrossing({ userId: 1, acks: acksOf(required) });
  await _awaitHarnessJob(job.jobId);
  return job.jobId;
}

test('the update button shows the OpenCode 2 crossing as its own offer', async () => {
  installGen1();
  const status = await getHarnessVersionStatus('opencode', { runVersion: async (cmd) => fs.readFileSync(cmd, 'utf8') });
  assert.deepEqual(status?.crossing, { toVersion: '2.6.4', available: true, reason: null });
  assert.notEqual(status?.latestVersion, '2.6.4', 'the v1 channel still drives the ordinary update');
  assert.ok(status?.restoreCompatible, 'gen 1 keeps the "restore compatible version" offer');
});

test('while this release does not run OpenCode 2 the offer is shown but refused', async () => {
  installGen1();
  _setCrossingDepsOverrides(readyDeps({ releaseSupportsGen2: () => false }));
  const status = await getHarnessVersionStatus('opencode', { runVersion: async (cmd) => fs.readFileSync(cmd, 'utf8') });
  assert.deepEqual(status?.crossing, { toVersion: '2.6.4', available: false, reason: 'release_unsupported' });
  await assert.rejects(startOpenCodeCrossing({ userId: 1, acks: undefined }), codeOf('CROSSING_UNAVAILABLE'));
  assert.equal(liveVersion(binary()), '1.19.6');
});

test('without the nassaj-core bridge marker the crossing is refused before any change', async () => {
  installGen1();
  _setCrossingDepsOverrides(readyDeps({ bridgeReady: () => false }));
  await assert.rejects(startOpenCodeCrossing({ userId: 1, acks: undefined }), (e: unknown) =>
    e instanceof AppError && e.code === 'CROSSING_UNAVAILABLE' && (e.details as { reason: string }).reason === 'bridge_missing');
});

test('the warning states the three consequences, in Arabic and English', async () => {
  installGen1();
  const required = await requiredOf(startOpenCodeCrossing({ userId: 1, acks: undefined }));
  assert.deepEqual(required.map((r) => r.kind), ['crossing']);
  const { textEn, textAr } = required[0];
  assert.match(textEn, /OpenCode 2 cannot be resumed after a rollback/u);
  assert.match(textEn, /owner's separate permission each time/u);
  assert.match(textEn, /without the binary leaves OpenCode refused/u);
  assert.match(textAr, /لا تُستأنف/u);
  assert.match(textAr, /إذناً مستقلاً في كل مرة/u);
  assert.match(textAr, /يبقى OpenCode موقوفاً/u);
});

test('crossing: snapshot of the install root and every store, 2.6.4 installed, shim untouched', async () => {
  installGen1();
  const host = writeMemberStore(null, '{"zai":{"type":"api","key":"host"}}');
  const member = writeMemberStore('1', '{"zai":{"type":"api","key":"before"}}');
  const shimBefore = hashFile(shim()).sha256;
  const jobId = await cross();
  const job = getHarnessUpdateJob(jobId)!;
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
  assert.equal(job.fromVersion, '1.19.6');
  assert.equal(job.toVersion, '2.6.4');
  assert.equal(liveVersion(binary()), '2.6.4');
  assert.deepEqual(selfTests, [binary()], 'the parity self-test ran on the installed binary');
  assert.equal(hashFile(shim()).sha256, shimBefore, 'opencode2 is never rewritten or deleted');
  assert.ok(!w.commands.some((c) => c.cmd.endsWith('opencode2')), 'opencode2 is never run');
  const dir = jobSnapshotDir(w.snapshotRoot, 'opencode', jobId);
  const m = loadManifest(dir);
  assert.equal(m.kind, 'crossing');
  assert.equal(m.binary?.origin, root(), 'the whole install root is in the snapshot');
  assert.ok(m.binary?.files.some((f) => f.rel === '.opencode/bin/opencode2'));
  assert.ok(m.binary?.files.some((f) => f.rel === '.opencode/node_modules/@opencode-ai/plugin/index.js'));
  const backedUp = m.stores!.sets.map((s) => path.join(s.dir, s.base)).sort();
  assert.deepEqual(backedUp, [host, path.join(path.dirname(host), 'auth.json'), member,
    path.join(path.dirname(member), 'auth.json')].sort());
  const dbSet = m.stores!.sets.find((s) => path.join(s.dir, s.base) === member)!;
  const copy = path.join(dir, dbSet.members[0].backupRel!);
  assert.deepEqual(tables(copy), ['session'], 'the SQLite backup is a whole, readable database');
  assert.deepEqual(tables(member), ['session'], 'no member store is migrated by the crossing');
});

test('a failed parity self-test restores the install root automatically; no store changes', async () => {
  installGen1();
  const member = writeMemberStore('1', '{"k":1}');
  const before = hashFile(member).sha256;
  _setCrossingDepsOverrides(readyDeps({ selfTest: async () => false }));
  const job = getHarnessUpdateJob(await cross())!;
  assert.equal(job.status, 'rolled_back');
  assert.equal(liveVersion(binary()), '1.19.6');
  assert.equal(fs.readFileSync(shim(), 'utf8'), SHIM);
  assert.equal(hashFile(member).sha256, before);
  assert.equal(isHarnessRecoveryBlocked('opencode'), false);
});

test('rollback with no migrated store: binary only, no data permission asked', async () => {
  installGen1();
  writeMemberStore('1', '{"k":1}');
  const jobId = await cross();
  const job = await startManualRollback({ harness: 'opencode', jobId, scope: 'binary', acks: undefined, userId: 1 });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)!.status, 'rolled_back');
  assert.equal(liveVersion(binary()), '1.19.6');
});

test('rollback after a member migrated: binary only is refused; data needs its own permission, then 1.x + DBs return', async () => {
  installGen1();
  const member = writeMemberStore('1', '{"zai":{"type":"api","key":"before"}}');
  const other = writeMemberStore('2', '{"k":2}');
  const jobId = await cross();
  migrateLikeGen2(member);
  await assert.rejects(
    startManualRollback({ harness: 'opencode', jobId, scope: 'binary', acks: undefined, userId: 1 }),
    codeOf('CROSSING_ROLLBACK_NEEDS_DATA'),
  );
  const required = await requiredOf(startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', acks: undefined, userId: 1 }));
  const data = required.find((r) => r.kind === 'memberDataRestore');
  assert.ok(data, JSON.stringify(required.map((r) => r.kind)));
  assert.match(data.textEn, /separate permission/u);
  assert.match(data.textEn, /cannot be opened/u);
  assert.match(data.textAr, /إذن مستقل/u);
  assert.match(data.textEn, /API keys stay as they are now/u, 'B-2083: keys are not restored');
  assert.doesNotMatch(data.textAr, /ومفاتيحها/u);
  const job = await startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', acks: acksOf(required), userId: 1 });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)!.status, 'rolled_back');
  assert.equal(liveVersion(binary()), '1.19.6');
  assert.deepEqual(tables(member), ['session'], 'the pre-crossing store is back');
  assert.deepEqual(tables(other), ['session']);
  assert.equal(fs.readFileSync(path.join(path.dirname(member), 'auth.json'), 'utf8'), '{"zai":{"type":"api","key":"after"}}',
    'B-2083: the live auth.json (kept current on gen 2) stays; the snapshot copy is not restored');
  assert.equal(fs.readFileSync(shim(), 'utf8'), SHIM);
});

test('the crossing snapshot outlives the 7-day window and the run count cap', async () => {
  installGen1();
  writeMemberStore('1', '{"k":1}');
  const jobId = await cross();
  w.clock.now += 30 * 24 * 60 * 60 * 1000;
  pruneHarnessSnapshots(resolveSnapshotRuntime(w.rt), 'opencode');
  assert.ok(fs.existsSync(path.join(jobSnapshotDir(w.snapshotRoot, 'opencode', jobId), 'binary')));
  assert.doesNotThrow(() => assertSnapshotCountWithinCap(w.snapshotRoot, 'opencode', 0));
  assert.ok(listHarnessSnapshots('opencode').some((s) => s.jobId === jobId));
});

test('a server crash right after the crossing: boot sees the crossed install as settled, not blocked', async () => {
  installGen1();
  writeMemberStore('1', '{"k":1}');
  await cross();
  markHarnessRecoveryBlocked('opencode');
  const report = await reconcileHarnessSnapshots();
  assert.equal(report.rollbackFailed, 0);
  assert.equal(isHarnessRecoveryBlocked('opencode'), false);
  assert.equal(liveVersion(binary()), '2.6.4');
});

test('the ordinary update never crosses: a gen-2 landing is rolled back', async () => {
  installGen1();
  w.updater = () => {
    fs.writeFileSync(binary(), GEN2);
    return ok();
  };
  const job = await startHarnessUpdate('opencode', { userId: 1 });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)!.status, 'rolled_back');
  assert.equal(liveVersion(binary()), '1.19.6');
});

test('on OpenCode 2 the ordinary update is refused (a gen-2 pin bump is a reviewed release)', async () => {
  installGen1();
  fs.writeFileSync(binary(), GEN2);
  await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), codeOf('OPENCODE_GEN2_UPDATE_PINNED'));
});

test('"update all" never carries the crossing', () => {
  const dir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  for (const file of ['update-batches.ts', 'update-batch-runtime.ts']) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, file), 'utf8'), /crossing/iu, file);
  }
});

// ------------------------------------------------------------------ B-2083 (qa-critic round)

/** A store OpenCode 2 created from nothing: the member's first ever turn came after the crossing. */
function writeGen2Store(member: string): string {
  const dir = dataDir(member);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'opencode.db');
  const db = new Database(file);
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY); INSERT INTO session_v2 VALUES ('ses_new');");
  db.close();
  return file;
}

const gen1Status = () => getHarnessVersionStatus('opencode', { runVersion: async (cmd) => fs.readFileSync(cmd, 'utf8') });

test('B-2083: on OpenCode 2 "restore compatible version" is refused and not offered', async () => {
  installGen1();
  writeMemberStore('1', '{"k":1}');
  await cross();
  await assert.rejects(startRestoreCompatible('opencode', { userId: 1, acks: undefined }), codeOf('RESTORE_COMPATIBLE_CROSSED'));
  assert.equal(liveVersion(binary()), '2.6.4', 'the gen-1 asset was never installed over gen 2');
  invalidateInstalledVersion('opencode');
  assert.equal((await gen1Status())?.restoreCompatible, undefined);
});

test('B-2083: a member whose first OpenCode use came after the crossing is covered by the rollback', async () => {
  installGen1();
  writeMemberStore('1', '{"k":1}');
  const jobId = await cross();
  const late = writeGen2Store('3');
  writeFixtureFile(path.join(dataDir('3'), 'auth.json'), '{"zai":{"type":"api","key":"late"}}', 0o600);
  await assert.rejects(
    startManualRollback({ harness: 'opencode', jobId, scope: 'binary', acks: undefined, userId: 1 }),
    codeOf('CROSSING_ROLLBACK_NEEDS_DATA'),
  );
  const required = await requiredOf(startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', acks: undefined, userId: 1 }));
  const job = await startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', acks: acksOf(required), userId: 1 });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)!.status, 'rolled_back');
  assert.equal(liveVersion(binary()), '1.19.6');
  assert.equal(fs.existsSync(late), false, 'the gen-2 store gen 1 cannot open is moved aside');
  assert.ok(fs.existsSync(`${late}.nassaj-pre-restore-${jobId}`), 'kept on disk as an aside, not deleted');
  assert.equal(fs.readFileSync(path.join(dataDir('3'), 'auth.json'), 'utf8'), '{"zai":{"type":"api","key":"late"}}');
});

test('B-2083: a key a member removed on OpenCode 2 stays removed after a data rollback', async () => {
  installGen1();
  const member = writeMemberStore('1', '{"zai":{"type":"api","key":"before"}}');
  const jobId = await cross();
  migrateLikeGen2(member);
  fs.rmSync(path.join(dataDir('1'), 'auth.json'));
  const required = await requiredOf(startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', acks: undefined, userId: 1 }));
  const job = await startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', acks: acksOf(required), userId: 1 });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)!.status, 'rolled_back');
  assert.deepEqual(tables(member), ['session']);
  assert.equal(fs.existsSync(path.join(dataDir('1'), 'auth.json')), false, 'the deleted key is not resurrected');
});

test('B-2083: a store migrated while the rollback waited for the lease refuses the binary-only rollback', async () => {
  installGen1();
  const member = writeMemberStore('1', '{"k":1}');
  const jobId = await cross();
  const rt = w.rt as { hasLiveSession?: (ids: string[]) => boolean };
  rt.hasLiveSession = () => {
    migrateLikeGen2(member);
    return false;
  };
  await assert.rejects(
    startManualRollback({ harness: 'opencode', jobId, scope: 'binary', acks: undefined, userId: 1 }),
    codeOf('CROSSING_ROLLBACK_NEEDS_DATA'),
  );
  assert.equal(liveVersion(binary()), '2.6.4');
});

test('B-2083: a member on a credential grant migrates the grantor store, which the snapshot covers', async () => {
  installGen1();
  const owner = writeMemberStore('1', '{"k":1}');
  const jobId = await cross();
  const grantLink = path.join(w.home, '.nassaj-users', '2', '.grants', '1', '.local', 'share', 'opencode');
  fs.mkdirSync(path.dirname(grantLink), { recursive: true });
  fs.symlinkSync(dataDir('1'), grantLink);
  migrateLikeGen2(path.join(grantLink, 'opencode.db'));
  await assert.rejects(
    startManualRollback({ harness: 'opencode', jobId, scope: 'binary', acks: undefined, userId: 1 }),
    codeOf('CROSSING_ROLLBACK_NEEDS_DATA'),
  );
  const required = await requiredOf(startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', acks: undefined, userId: 1 }));
  const job = await startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', acks: acksOf(required), userId: 1 });
  await _awaitHarnessJob(job.jobId);
  assert.deepEqual(tables(owner), ['session'], 'the grantor store is back through its own coverage entry');
});

test('B-2083: a server-level XDG_DATA_HOME elsewhere refuses the crossing before any change', async () => {
  installGen1();
  _setCrossingDepsOverrides(readyDeps({ dataHomeOverridden: () => true }));
  const status = await gen1Status();
  assert.deepEqual(status?.crossing, { toVersion: '2.6.4', available: false, reason: 'data_home_override' });
  await assert.rejects(startOpenCodeCrossing({ userId: 1, acks: undefined }), (e: unknown) =>
    e instanceof AppError && e.code === 'CROSSING_UNAVAILABLE' && (e.details as { reason: string }).reason === 'data_home_override');
  assert.equal(liveVersion(binary()), '1.19.6');
});

test('B-2083: only an XDG_DATA_HOME outside HOME/.local/share counts as an override', () => {
  const home = '/srv/h';
  assert.equal(serverDataHomeOverridden({}, home), false);
  assert.equal(serverDataHomeOverridden({ XDG_DATA_HOME: '' }, home), false);
  assert.equal(serverDataHomeOverridden({ XDG_DATA_HOME: '/srv/h/.local/share/' }, home), false);
  assert.equal(serverDataHomeOverridden({ XDG_DATA_HOME: '/srv/data' }, home), true);
});

test('rollback refuses both scopes when the server data home moved after crossing', async () => {
  installGen1();
  const jobId = await cross();
  const previous = process.env.XDG_DATA_HOME;
  try {
    process.env.XDG_DATA_HOME = path.join(w.root, 'other-data');
    for (const scope of ['binary', 'binary+data'] as const) {
      await assert.rejects(startManualRollback({ harness: 'opencode', jobId, scope, acks: undefined, userId: 1 }),
        (e: unknown) => e instanceof AppError && e.code === 'CROSSING_UNAVAILABLE'
          && (e.details as { reason: string }).reason === 'data_home_override');
    }
    assert.equal(liveVersion(binary()), '2.6.4');
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previous;
  }
});
