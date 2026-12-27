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
import { writeLegacyStore } from '@/modules/providers/list/opencode/adapter/gen2/__tests__/store-fixture.js';
import { AppError } from '@/shared/utils.js';

import { reconcileHarnessSnapshots } from '../boot-reconcile.js';
import { _resetHarnessLeases } from '../lease.js';
import { listHarnessSnapshots, startManualRollback, startRecovery, startRestoreCompatible } from '../rollback.service.js';
import { hashFile } from '../snapshot/durable-fs.js';
import { snapshotError } from '../snapshot/errors.js';
import { onWindowsComputer } from '../__tests__/windows-install-world.js';
import { loadManifest, writeManifest } from '../snapshot/manifest.js';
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
import { _resetLatestCache, getHarnessVersionStatus, invalidateInstalledVersion } from '../version-status.service.js';
import {
  failStoreSwap, fakeProcess, FOREIGN_PID, liveVersion, makeWorld, realHolderScan, type World,
} from '../__tests__/harness-world.js';

import { serverDataHomeOverridden } from './crossing-deps.js';
import { _setCrossingDepsOverrides, startOpenCodeCrossing, type CrossingDeps } from './crossing.service.js';
import { hasOpenCodeStoreBackup } from './store-contract.js';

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
  _resetLatestCache();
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
function gen2AssetDeps(): Pick<CrossingDeps, 'newestAsset' | 'installAsset'> {
  const pinned = path.join(w.root, 'pinned-opencode2');
  writeFixtureFile(pinned, GEN2, 0o755);
  return {
    newestAsset: async () => ({
      url: 'https://registry.npmjs.org/x.tgz', allowedHosts: ['registry.npmjs.org'], maxRedirects: 0, size: 1, capBytes: 2,
      tarballSha256: 'x', entryName: 'package/bin/opencode', binarySha256: hashFile(pinned).sha256, version: '2.6.4',
      maxUncompressedBytes: 2,
    }),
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
    installedContract: async (bin) => fs.readFileSync(bin, 'utf8') === GEN1
      ? { verdict: 'failed', check: 'hello' } : { verdict: 'passed', check: null },
    bridgeReady: () => true,
    platformRefusal: () => null,
    dataHomeOverridden: () => false,
    selfTest: async (bin) => { selfTests.push(bin); return { verdict: 'passed', check: null }; },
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
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, title TEXT, parent_id, directory, time_created, time_updated);
    CREATE TABLE message(id, session_id, time_created, time_updated, data);
    CREATE TABLE part(id, message_id, session_id, time_created, time_updated, data);
    INSERT INTO session(id,title) VALUES ('ses_1', 'before');`);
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
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session','session_v2') ORDER BY name").all() as { name: string }[])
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

function gen1Status(version = '2.6.4') {
  return getHarnessVersionStatus('opencode', {
    runVersion: async (cmd) => fs.readFileSync(cmd, 'utf8'),
    fetchNpmLatest: async (pkg) => pkg === '@opencode/cli-linux-x64' ? version : '1.19.6',
  });
}

test('the crossing offers and installs the latest release even without a fixed binary digest', async () => {
  installGen1();
  const version = '37.99.7';
  const asset = await gen2AssetDeps().newestAsset();
  assert.ok(asset);
  _setCrossingDepsOverrides(readyDeps({
    newestAsset: async () => ({ ...asset, version, binarySha256: undefined }),
    installAsset: async ({ spec, destPath, readVersion }) => {
      assert.ok(spec);
      writeFixtureFile(destPath, `opencode v${spec.version}`, 0o755);
      await readVersion(destPath);
    },
  }));
  const status = await gen1Status(version);
  assert.equal(status?.crossing?.toVersion, version);
  assert.equal(getHarnessUpdateJob(await cross())?.status, 'succeeded');
  assert.equal(liveVersion(binary()), version);
});

test('a changed latest release cannot use the previous confirmation', async () => {
  installGen1();
  const first = await requiredOf(startOpenCodeCrossing({ userId: 1, acks: undefined }));
  const asset = await gen2AssetDeps().newestAsset();
  assert.ok(asset);
  _setCrossingDepsOverrides(readyDeps({ newestAsset: async () => ({ ...asset, version: '2.99.8' }) }));
  await assert.rejects(startOpenCodeCrossing({ userId: 1, acks: acksOf(first) }), codeOf('CONFIRMATION_REQUIRED'));
  assert.equal(liveVersion(binary()), '1.19.6');
});

test('an unavailable registry cannot select an old release or replace the installed binary', async () => {
  installGen1();
  _setCrossingDepsOverrides(readyDeps({ newestAsset: async () => { throw new Error('offline'); } }));
  await assert.rejects(startOpenCodeCrossing({ userId: 1, acks: undefined }), codeOf('ASSET_HTTP_STATUS'));
  assert.equal(liveVersion(binary()), '1.19.6');
});

test('the update button shows the OpenCode 2 crossing as its own offer', async () => {
  installGen1();
  const status = await gen1Status();
  assert.deepEqual(status?.crossing, { toVersion: '2.6.4', available: true, reason: null });
  assert.equal(status?.latestVersion, '2.6.4');
  assert.equal(status?.restoreCompatible, undefined);
});

test('a failed probe of a familiar release still needs the individual migration', async () => {
  installGen1();
  fs.writeFileSync(binary(), GEN2);
  _setCrossingDepsOverrides(readyDeps({ installedContract: async () => ({ verdict: 'failed', check: 'store' }) }));
  const status = await gen1Status('3.0.0');
  assert.deepEqual(status?.crossing, { toVersion: '3.0.0', available: true, reason: null });
  await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), codeOf('CROSSING_UNAVAILABLE'));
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
  _setCrossingDepsOverrides(readyDeps({ selfTest: async () => ({ verdict: 'failed', check: 'hello' }) }));
  const job = getHarnessUpdateJob(await cross())!;
  assert.equal(job.status, 'rolled_back');
  assert.equal(liveVersion(binary()), '1.19.6');
  assert.equal(fs.readFileSync(shim(), 'utf8'), SHIM);
  assert.equal(hashFile(member).sha256, before);
  assert.equal(isHarnessRecoveryBlocked('opencode'), false);
});

// ------------------------------------------------------------------ ADR-275 S2

test('C1: a terminal that holds OpenCode open is named; nothing else blocks the crossing', async () => {
  installGen1();
  const member = writeMemberStore('1', '{"k":1}');
  fs.chmodSync(dataDir('1'), 0o775);
  fs.chmodSync(w.home, 0o755);
  fs.chmodSync(w.root, 0o755);
  const terminal = path.join(w.root, 'proc', '4244');
  _setSnapshotRuntimeOverrides({ ...w.rt, assertNoHolders: realHolderScan(w, (proc) => {
    fakeProcess(proc, 4242, 'node');
    fakeProcess(proc, FOREIGN_PID, 'postgres');
    fakeProcess(proc, 4244, 'opencode', member);
  }) });
  const acks = acksOf(await requiredOf(startOpenCodeCrossing({ userId: 1, acks: undefined })));
  await assert.rejects(startOpenCodeCrossing({ userId: 1, acks }), (e: unknown) => {
    assert.ok(e instanceof AppError && e.code === 'STORE_IN_USE', String(e));
    assert.deepEqual(e.details, { storeHolders: [{ pid: 4244, comm: 'opencode' }] });
    return true;
  });
  assert.equal(liveVersion(binary()), '1.19.6');
  fs.rmSync(terminal, { recursive: true });
  assert.equal(getHarnessUpdateJob(await cross())!.status, 'succeeded', 'unreadable, container and 0775 do not block');
});

test('C1: a terminal opened after the request is named on the job', async () => {
  installGen1();
  writeMemberStore('1', '{"k":1}');
  let calls = 0;
  _setSnapshotRuntimeOverrides({ ...w.rt, assertNoHolders: () => {
    calls += 1;
    if (calls > 1) throw snapshotError('STORE_IN_USE', { storeHolders: [{ pid: 7, comm: 'opencode', cmdline: 'never' }] });
  } });
  const jobId = await cross();
  const { status, error } = getHarnessUpdateJob(jobId)!;
  assert.equal(status, 'failed');
  assert.equal(error?.code, 'STORE_IN_USE');
  assert.deepEqual(error?.storeHolders, [{ pid: 7, comm: 'opencode' }]);
  error!.storeHolders![0].comm = 'mutated';
  assert.deepEqual(getHarnessUpdateJob(jobId)!.error?.storeHolders, [{ pid: 7, comm: 'opencode' }]);
  assert.equal(liveVersion(binary()), '1.19.6', 'nothing was installed');
});

test('a message written while the crossing prepares stays live and does not stop it', async () => {
  installGen1();
  const member = writeMemberStore('1', '{"k":1}');
  const writer = new Database(member);
  const write = (id: string) => writer.prepare('INSERT INTO session(id,title) VALUES (?, ?)').run(id, 'x');
  write('ses_wal'); // only in the WAL when the copy starts
  let calls = 0;
  _setSnapshotRuntimeOverrides({ ...w.rt,
    assertNoHolders: () => { calls += 1; if (calls > 1) setImmediate(() => write('ses_during')); } });
  const jobId = await cross();
  assert.equal(getHarnessUpdateJob(jobId)!.status, 'succeeded', JSON.stringify(getHarnessUpdateJob(jobId)!.error));
  writer.close();
  const ids = (file: string) => {
    const db = new Database(file, { readonly: true });
    try {
      return (db.prepare('SELECT id FROM session ORDER BY rowid').all() as { id: string }[]).map((r) => r.id);
    } finally {
      db.close();
    }
  };
  assert.deepEqual(ids(member), ['ses_1', 'ses_wal', 'ses_during']);
  const dir = jobSnapshotDir(w.snapshotRoot, 'opencode', jobId);
  const set = loadManifest(dir).stores!.sets.find((s) => path.join(s.dir, s.base) === member)!;
  assert.deepEqual(ids(path.join(dir, set.members[0].backupRel!)).slice(0, 2), ['ses_1', 'ses_wal']);
});

/** A crossing whose self-test fails after a member's store was already converted. */
async function failedAfterMigration(): Promise<{ jobId: string; member: string }> {
  installGen1();
  const member = writeMemberStore('1', '{"k":1}');
  _setCrossingDepsOverrides(readyDeps({ selfTest: async () => { migrateLikeGen2(member); return { verdict: 'failed', check: 'hello' }; } }));
  return { jobId: await cross(), member };
}

test('I2: a failed crossing never replaces a converted store; the owner is offered its copy back', async () => {
  const { jobId, member } = await failedAfterMigration();
  const { status, error } = getHarnessUpdateJob(jobId)!;
  assert.equal(status, 'rolled_back');
  assert.equal(error?.code, 'CROSSING_DATA_RESTORE_OFFERED');
  assert.equal(liveVersion(binary()), '1.19.6');
  assert.deepEqual(tables(member), ['session', 'session_v2'], 'no silent replacement');

  w.clock.now += 30 * 24 * 60 * 60 * 1000;
  pruneHarnessSnapshots(resolveSnapshotRuntime(w.rt), 'opencode');
  assert.doesNotThrow(() => assertSnapshotCountWithinCap(w.snapshotRoot, 'opencode', 0), 'the kept copy blocks no later update');
  assert.ok(listHarnessSnapshots('opencode').some((s) => s.jobId === jobId && s.storeCount > 0));

  const request = { harness: 'opencode', jobId, userId: 1 };
  await assert.rejects(startManualRollback({ ...request, scope: 'binary', acks: undefined }), codeOf('CROSSING_ROLLBACK_NEEDS_DATA'));
  const required = await requiredOf(startManualRollback({ ...request, scope: 'binary+data', acks: undefined }));
  assert.deepEqual(required.map((r) => r.kind), ['memberDataRestore']);
  const job = await startManualRollback({ ...request, scope: 'binary+data', acks: acksOf(required) });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)!.status, 'rolled_back');
  assert.deepEqual(tables(member), ['session']);
  assert.ok(fs.existsSync(`${member}.nassaj-pre-restore-${jobId}`), 'the converted store is kept aside');

  // Settled: nothing is left to offer, so the payload goes with the next pass.
  await assert.rejects(startManualRollback({ ...request, scope: 'binary+data', acks: undefined }), codeOf('SNAPSHOT_NOT_FOUND'));
  pruneHarnessSnapshots(resolveSnapshotRuntime(w.rt), 'opencode');
  assert.equal(fs.existsSync(path.join(jobSnapshotDir(w.snapshotRoot, 'opencode', jobId), 'binary')), false);
});

/** The member keeps chatting on OpenCode 1. */
function chatOnGen1(file: string, id: string): void {
  const db = new Database(file);
  db.prepare('INSERT INTO session(id,title) VALUES (?, ?)').run(id, 'x');
  db.close();
}

function sessions(file: string): string[] {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare('SELECT id FROM session ORDER BY rowid').all() as { id: string }[]).map((r) => r.id);
  } finally {
    db.close();
  }
}

const offerOf = () => listHarnessSnapshots('opencode').filter((s) => s.crossingDataOffer).map((s) => s.jobId);
const asidesOf = (file: string) => fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.nassaj-pre-restore-'));

async function restoreOffered(jobId: string, texts?: (required: Required) => void): Promise<string> {
  const request = { harness: 'opencode', jobId, scope: 'binary+data', userId: 1 };
  const required = await requiredOf(startManualRollback({ ...request, acks: undefined }));
  texts?.(required);
  const job = await startManualRollback({ ...request, acks: acksOf(required) });
  await _awaitHarnessJob(job.jobId);
  return getHarnessUpdateJob(job.jobId)!.status;
}

test('N1: the data restore replaces only converted stores; a member still on OpenCode 1 keeps everything', async () => {
  const second = writeMemberStore('2', '{"k":2}');
  const { jobId, member } = await failedAfterMigration();
  chatOnGen1(second, 'ses_later');
  const newGen1 = writeMemberStore('4', '{"k":4}'); // first use of OpenCode 1 after the failed move
  const newGen2 = writeGen2Store('3');
  assert.equal(await restoreOffered(jobId, ([data]) => {
    assert.deepEqual((data as unknown as { facts: object }).facts, {
      storeCount: 1, newStores: 1, alreadyMigrated: 0, backupAt: loadManifest(jobSnapshotDir(w.snapshotRoot, 'opencode', jobId)).createdAt,
    });
    assert.match(data.textEn, /^Conversations of 1 member go back/u);
    assert.match(data.textEn, /Nothing changes for other members/u);
    assert.match(data.textAr, /لا يتغيّر شيء لبقية الأعضاء/u);
  }), 'rolled_back');
  assert.deepEqual(tables(member), ['session'], 'the converted store is back');
  assert.deepEqual(sessions(second), ['ses_1', 'ses_later'], 'the other member lost nothing');
  assert.deepEqual([asidesOf(second), asidesOf(newGen1)], [[], []]);
  assert.deepEqual(sessions(newGen1), ['ses_1']);
  assert.equal(fs.existsSync(newGen2), false);
  assert.equal(asidesOf(newGen2).length > 0, true);
});

/** A failed move, after which a second member, still on OpenCode 1, wrote a newer conversation. */
async function failedMoveWithNewerChat(): Promise<{ jobId: string; member: string; second: string }> {
  const second = writeMemberStore('2', '{"k":2}');
  const failed = await failedAfterMigration();
  chatOnGen1(second, 'ses_newer');
  return { ...failed, second };
}

/** The restore is refused before the confirmation, and no store was touched. */
async function assertRefusedUntouched(jobId: string, member: string, second: string): Promise<void> {
  const startedAt = Date.now();
  await assert.rejects(
    startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', userId: 1, acks: undefined }), codeOf('STORE_IN_USE'));
  assert.ok(Date.now() - startedAt < 3_000, 'a locked store does not hold the server for the default 5 s');
  assert.deepEqual(tables(member), ['session', 'session_v2']);
  assert.deepEqual([asidesOf(member), asidesOf(second)], [[], []]);
}

test('L1: a locked store is refused, not counted as converted; the restore works after release', async () => {
  const { jobId, member, second } = await failedMoveWithNewerChat();
  const lock = new Database(second);
  lock.pragma('locking_mode = EXCLUSIVE');
  lock.exec("INSERT INTO session(id,title) VALUES ('ses_locked', 'x')");
  try {
    await assertRefusedUntouched(jobId, member, second);
  } finally {
    lock.close();
  }
  assert.equal(await restoreOffered(jobId), 'rolled_back');
  assert.deepEqual(tables(member), ['session']);
  assert.deepEqual(sessions(second), ['ses_1', 'ses_newer', 'ses_locked']);
});

test('L1: a store locked between the confirmation and the lease is refused under the lease', async () => {
  const { jobId, member, second } = await failedMoveWithNewerChat();
  const request = { harness: 'opencode', jobId, scope: 'binary+data', userId: 1 };
  const acks = acksOf(await requiredOf(startManualRollback({ ...request, acks: undefined })));
  const lock = new Database(second);
  _setSnapshotRuntimeOverrides({ ...w.rt, hasLiveSession: () => {
    lock.pragma('locking_mode = EXCLUSIVE');
    lock.exec("INSERT OR IGNORE INTO session(id,title) VALUES ('ses_locked', 'x')");
    return false;
  } });
  try {
    await assert.rejects(startManualRollback({ ...request, acks }), codeOf('STORE_IN_USE'));
  } finally {
    lock.close();
  }
  assert.deepEqual([asidesOf(member), asidesOf(second)], [[], []]);
  assert.equal(isHarnessRecoveryBlocked('opencode'), false);
});

test('L1: a store this account may not open is refused', { skip: process.getuid?.() === 0 }, async () => {
  const { jobId, member, second } = await failedMoveWithNewerChat();
  fs.chmodSync(second, 0o000);
  try {
    await assertRefusedUntouched(jobId, member, second);
  } finally {
    fs.chmodSync(second, 0o600);
  }
  assert.deepEqual(sessions(second), ['ses_1', 'ses_newer']);
});

test('L1: a damaged store is still replaced by its copy', async () => {
  const { jobId, second } = await failedMoveWithNewerChat();
  fs.writeFileSync(second, 'not a database '.repeat(400));
  assert.equal(await restoreOffered(jobId, ([data]) => {
    assert.equal((data as unknown as { facts: { storeCount: number } }).facts.storeCount, 2);
  }), 'rolled_back');
  assert.deepEqual(sessions(second), ['ses_1']);
  assert.equal(asidesOf(second).length > 0, true, 'the damaged file is kept aside');
});

test('N1: a store converted between the confirmation and the lease asks again with the new count', async () => {
  const second = writeMemberStore('2', '{"k":2}');
  const { jobId } = await failedAfterMigration();
  const request = { harness: 'opencode', jobId, scope: 'binary+data', userId: 1 };
  const first = await requiredOf(startManualRollback({ ...request, acks: undefined }));
  _setSnapshotRuntimeOverrides({ ...w.rt, hasLiveSession: () => { if (tables(second).length === 1) migrateLikeGen2(second); return false; } });
  const again = await requiredOf(startManualRollback({ ...request, acks: acksOf(first) }));
  assert.equal((again[0] as unknown as { facts: { storeCount: number } }).facts.storeCount, 2);
  assert.deepEqual(tables(second), ['session', 'session_v2'], 'nothing replaced without the new answer');
  assert.equal(isHarnessRecoveryBlocked('opencode'), false);
});

test('N2: the offer outlives a refused ordinary update', async () => {
  const { jobId, member } = await failedAfterMigration();
  w.clock.now += 1000;
  await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), { code: 'CROSSING_UNAVAILABLE' });
  assert.deepEqual(offerOf(), [jobId]);
  assert.equal(await restoreOffered(jobId), 'rolled_back');
  assert.deepEqual(tables(member), ['session']);
  assert.deepEqual(offerOf(), []);
});

test('N2: after a second crossing the first copy is still offered; the second never replaces with a converted copy', async () => {
  const { jobId: first, member } = await failedAfterMigration();
  w.clock.now += 1000;
  _setCrossingDepsOverrides(readyDeps());
  const second = await cross();
  assert.equal(getHarnessUpdateJob(second)!.status, 'succeeded');
  assert.deepEqual(offerOf(), [first]);
  const db = new Database(member);
  db.exec("INSERT INTO session_v2 VALUES ('ses_later')");
  db.close();
  const request = { harness: 'opencode', jobId: second, scope: 'binary+data', userId: 1, acks: undefined };
  await assert.rejects(startManualRollback(request), codeOf('ROLLBACK_GENERATION_CHANGED'));
  assert.equal(liveVersion(binary()), '2.6.4');
  assert.ok(fs.readFileSync(member).includes('ses_later'));
  assert.deepEqual(asidesOf(member), [], 'its copy was already converted: nothing to gain, so nothing is replaced');
  assert.equal(offerOf().at(-1), first, 'the oldest offer holds the copy from before OpenCode 2');
  assert.equal(await restoreOffered(first), 'rolled_back');
  assert.deepEqual(sessions(member), ['ses_1']);
});

test('an acknowledged failed crossing keeps its copy and the offer', async () => {
  const { jobId, member } = await failedAfterMigration();
  const dir = jobSnapshotDir(w.snapshotRoot, 'opencode', jobId);
  writeManifest(dir, { ...loadManifest(dir), state: 'rollback_failed' });
  markHarnessRecoveryBlocked('opencode');
  await startRecovery('opencode', { action: 'acknowledge', userId: 1 });
  assert.equal(loadManifest(dir).state, 'abandoned');
  w.clock.now += 30 * 24 * 60 * 60 * 1000;
  pruneHarnessSnapshots(resolveSnapshotRuntime(w.rt), 'opencode');
  assert.doesNotThrow(() => assertSnapshotCountWithinCap(w.snapshotRoot, 'opencode', 0));
  assert.deepEqual(offerOf(), [jobId]);
  assert.equal(await restoreOffered(jobId), 'rolled_back');
  assert.deepEqual(tables(member), ['session']);
});

test('F1: the offered data restore that fails while swapping can be retried; nothing is lost', async () => {
  const { jobId, member } = await failedAfterMigration();
  const request = { harness: 'opencode', jobId, scope: 'binary+data', userId: 1 };
  const acks = acksOf(await requiredOf(startManualRollback({ ...request, acks: undefined })));
  const undo = failStoreSwap(member);
  try {
    const job = await startManualRollback({ ...request, acks });
    await _awaitHarnessJob(job.jobId);
    assert.equal(getHarnessUpdateJob(job.jobId)!.status, 'rollback_failed');
  } finally {
    undo();
  }
  const dir = jobSnapshotDir(w.snapshotRoot, 'opencode', jobId);
  assert.equal(loadManifest(dir).restore?.phase, 'swapping');
  pruneHarnessSnapshots(resolveSnapshotRuntime(w.rt), 'opencode');
  const retry = await startRecovery('opencode', { action: 'retry', userId: 1 });
  await _awaitHarnessJob((retry as { jobId: string }).jobId);
  assert.equal(loadManifest(dir).state, 'rolled_back');
  assert.deepEqual(tables(member), ['session']);
  assert.deepEqual(tables(`${member}.nassaj-pre-restore-${jobId}`), ['session', 'session_v2']);
});

test('F2: a crossing made before any member had data says its data can be restored', async () => {
  installGen1();
  const jobId = await cross();
  const late = writeGen2Store('3');
  const [summary] = listHarnessSnapshots('opencode');
  assert.equal(summary.storeCount, 0);
  assert.equal(summary.dataRestorable, true);
  const request = { harness: 'opencode', jobId, userId: 1 };
  await assert.rejects(startManualRollback({ ...request, scope: 'binary', acks: undefined }), codeOf('CROSSING_ROLLBACK_NEEDS_DATA'));
  const acks = acksOf(await requiredOf(startManualRollback({ ...request, scope: 'binary+data', acks: undefined })));
  const job = await startManualRollback({ ...request, scope: 'binary+data', acks });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)!.status, 'rolled_back');
  assert.equal(fs.existsSync(late), false);
  assert.ok(fs.existsSync(`${late}.nassaj-pre-restore-${jobId}`));
});

test('I2: a server crash during a failed crossing keeps the converted store and the offer', async () => {
  const { jobId, member } = await failedAfterMigration();
  const dir = jobSnapshotDir(w.snapshotRoot, 'opencode', jobId);
  writeManifest(dir, { ...loadManifest(dir), state: 'verifying' });
  fs.writeFileSync(binary(), GEN2);
  const report = await reconcileHarnessSnapshots();
  assert.equal(report.rolledBack, 1);
  assert.equal(liveVersion(binary()), '1.19.6');
  assert.deepEqual(tables(member), ['session', 'session_v2']);
  await requiredOf(startManualRollback({ harness: 'opencode', jobId, scope: 'binary+data', acks: undefined, userId: 1 }));
});

test('a failed crossing that converted nothing leaves no offer', async () => {
  installGen1();
  writeMemberStore('1', '{"k":1}');
  _setCrossingDepsOverrides(readyDeps({ selfTest: async () => ({ verdict: 'failed', check: 'hello' }) }));
  const jobId = await cross();
  assert.equal(getHarnessUpdateJob(jobId)!.error?.code, 'update_failed');
  await assert.rejects(startManualRollback({ harness: 'opencode', jobId, scope: 'binary', acks: undefined, userId: 1 }),
    codeOf('SNAPSHOT_NOT_FOUND'));
  pruneHarnessSnapshots(resolveSnapshotRuntime(w.rt), 'opencode');
  assert.equal(listHarnessSnapshots('opencode').length, 0);
});

test('a terminal on a store created after the crossing is seen by the data restore', async () => {
  installGen1();
  writeMemberStore('1', '{"k":1}');
  const jobId = await cross();
  const late = writeGen2Store('3');
  const request = { harness: 'opencode', jobId, scope: 'binary+data', userId: 1 };
  const acks = acksOf(await requiredOf(startManualRollback({ ...request, acks: undefined })));
  _setSnapshotRuntimeOverrides({ ...w.rt, assertNoHolders: realHolderScan(w, (proc) => fakeProcess(proc, 4244, 'opencode', late)) });
  await assert.rejects(startManualRollback({ ...request, acks }), (e: unknown) => e instanceof AppError && e.code === 'STORE_IN_USE'
    && JSON.stringify(e.details) === '{"storeHolders":[{"pid":4244,"comm":"opencode"}]}');
  assert.ok(fs.existsSync(late));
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
  assert.match(data.textEn, /permission is asked for every restore/u);
  assert.match(data.textEn, /will not open after the restore/u);
  assert.match(data.textAr, /ويُطلب هذا الإذن عند كل استعادة/u);
  assert.match(data.textEn, /API keys stay as they are\./u, 'B-2083: keys are not restored');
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

test('the ordinary updater never runs on an older install', async () => {
  installGen1();
  await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), { code: 'CROSSING_UNAVAILABLE' });
  assert.deepEqual(w.commands, []);
  assert.equal(liveVersion(binary()), '1.19.6');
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

test('a successful crossing covers its own pending migrations, never a later legacy store', async () => {
  installGen1();
  writeMemberStore('1', '{}');
  await cross();
  const job = await startHarnessUpdate('opencode', { userId: 1 });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)?.status, 'noop');
  writeMemberStore('2', '{}');
  await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), codeOf('CROSSING_UNAVAILABLE'));
});

test('a replacement at the same member path has no permission for a lazy migration', async () => {
  installGen1();
  const member = writeMemberStore('1', '{}');
  await cross();
  fs.renameSync(member, member + '.old');
  writeMemberStore('1', '{}');
  await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), codeOf('CROSSING_UNAVAILABLE'));
});

test('a new legacy message in the WAL needs a new backup even before checkpointing', async () => {
  installGen1();
  const member = writeMemberStore('1', '{}');
  await cross();
  const writer = new Database(member);
  try {
    writer.exec("INSERT INTO session(id,title) VALUES ('pending','new')");
    await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), codeOf('CROSSING_UNAVAILABLE'));
  } finally {
    writer.close();
  }
});

test('an unexpected WAL beside the SQLite backup cannot authorize a lazy migration', async () => {
  installGen1();
  writeMemberStore('1', '{}');
  const dir = jobSnapshotDir(w.snapshotRoot, 'opencode', await cross());
  const set = loadManifest(dir).stores!.sets.find((s) => s.storeId === 'opencode')!;
  writeFixtureFile(path.join(dir, set.members[0].backupRel!) + '-wal', 'unexpected');
  await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), codeOf('CROSSING_UNAVAILABLE'));
});

test('a migrated store appearing under the lease stops a stale historical restore before installation', async () => {
  installGen1();
  let installed = false;
  _setSnapshotRuntimeOverrides({
    ...w.rt,
    hasLiveSession: () => { writeGen2Store('1'); return false; },
    installCompatAsset: async () => { installed = true; },
  });
  await assert.rejects(startRestoreCompatible('opencode', { userId: 1, acks: undefined }), codeOf('RESTORE_COMPATIBLE_CROSSED'));
  assert.equal(installed, false);
});


/** A real legacy schema with a completed crossing predating sourceIdentity. */
async function historicalCopy() {
  installGen1();
  const file = writeLegacyStore(path.join(dataDir('1'), 'opencode.db'));
  const dir = jobSnapshotDir(w.snapshotRoot, 'opencode', await cross());
  const manifest = loadManifest(dir);
  const set = manifest.stores!.sets.find((s) => s.storeId === 'opencode')!;
  delete set.sourceIdentity;
  writeManifest(dir, manifest);
  return { file, backup: path.join(dir, set.members[0].backupRel!) };
}

test('unchanged historical SQLite backup still covers pending migration without source identity', async () => {
  await historicalCopy();
  const job = await startHarnessUpdate('opencode', { userId: 1 });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)?.status, 'noop');
});

test('re-copying stale bytes cannot renew historical permission after a member writes', async () => {
  const { file, backup } = await historicalCopy();
  const db = new Database(file);
  db.exec("UPDATE session SET title='changed since migration'");
  db.close();
  fs.copyFileSync(backup, backup + '.new');
  fs.renameSync(backup + '.new', backup);
  await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), codeOf('CROSSING_UNAVAILABLE'));
});

test('historical comparison can read an intact pair without Linux descriptors', async () => {
  const { file } = await historicalCopy();
  assert.equal(await onWindowsComputer(() => hasOpenCodeStoreBackup(file, w.snapshotRoot)), true);
});

test('a symlink replacing a historical backup cannot authorize migration', async () => {
  const { file, backup } = await historicalCopy();
  fs.renameSync(backup, backup + '.original');
  fs.symlinkSync(backup + '.original', backup);
  assert.equal(hasOpenCodeStoreBackup(file, w.snapshotRoot), false);
});

for (const side of ['file', 'backup'] as const) {
  test(`a hard link to the historical ${side} prevents migration on either platform`, async () => {
    const files = await historicalCopy();
    fs.linkSync(files[side], files[side] + '.link');
    const covered = () => hasOpenCodeStoreBackup(files.file, w.snapshotRoot);
    assert.equal(covered(), false);
    assert.equal(await onWindowsComputer(covered), false);
  });

  test(`a historical store with a WAL on ${side} needs another migration`, async () => {
    const files = await historicalCopy();
    const db = new Database(files[side]);
    try {
      db.pragma('journal_mode = WAL');
      db.exec("UPDATE session SET title='pending write'");
      await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), codeOf('CROSSING_UNAVAILABLE'));
    } finally {
      db.close();
    }
  });
}

test('a partial legacy schema permits neither a historical restore nor lazy migration', async () => {
  installGen1();
  const file = writeMemberStore('1', '{}');
  const db = new Database(file);
  db.exec('DROP TABLE part');
  db.close();
  await assert.rejects(startRestoreCompatible('opencode', { userId: 1, acks: undefined }), codeOf('RESTORE_COMPATIBLE_CROSSED'));
  const id = await cross();
  await assert.rejects(startHarnessUpdate('opencode', { userId: 1 }), codeOf('CROSSING_UNAVAILABLE'));
  await assert.rejects(startManualRollback({ harness: 'opencode', jobId: id, scope: 'binary', userId: 1, acks: undefined }),
    codeOf('ROLLBACK_GENERATION_CHANGED'));
});

for (const [name, installedContract] of Object.entries({
  unavailable: async () => ({ verdict: 'not_run', check: 'scratch' } as const),
  verifiedStore: async () => ({ verdict: 'not_run', check: 'scratch', storeVerified: true } as const),
  identity: async () => ({ verdict: 'failed', check: 'identity' } as const),
  exception: async () => { throw new Error('probe exception'); },
})) {
  test(`the historical binary cannot replace an installation on inconclusive evidence: ${name}`, async () => {
    installGen1();
    _setCrossingDepsOverrides(readyDeps({ installedContract }));
    await assert.rejects(startRestoreCompatible('opencode', { userId: 1, acks: undefined }), codeOf('RESTORE_COMPATIBLE_CROSSED'));
  });
}

test('the ordinary path recognizes a verified store even when the loopback model is unavailable', async () => {
  installGen1();
  _setCrossingDepsOverrides(readyDeps({
    installedContract: async () => ({ verdict: 'not_run', check: 'scratch', storeVerified: true }),
  }));
  assert.equal((await gen1Status())?.updatable, true);
  const job = await startHarnessUpdate('opencode', { userId: 1 });
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)?.status, 'succeeded');
});
