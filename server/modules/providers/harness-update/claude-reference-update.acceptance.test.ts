/**
 * ADR-275 S1 acceptance, in the owner's terms: Codex and OpenCode update exactly as Claude does.
 *
 * - «ضغطت تحديث الكل وعندي حاويات وطرفية مفتوحة ومجلد Codex مفتوح للمجموعة، فتحدّث Codex وOpenCode مثل كلود»
 * - «فشل التحديث ورجع القديم، ومحادثتي التي كتبتها أثناءه موجودة»
 *
 * Fake world under /var/tmp with real SQLite stores; the holder scan is the production one over a
 * fixture `/proc`, so a refusal here is the refusal the owner saw.
 */

// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';

import Database from 'better-sqlite3';

import { initializeDatabase } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { historicalOpenCodeSnapshot } from './__tests__/historical-opencode.js';
import { _setCrossingDepsOverrides } from './opencode-crossing/crossing-deps.js';
import { pruneHarnessSnapshots } from './harness-retention.js';
import { _resetHarnessLeases, isHarnessLeased } from './lease.js';
import { listHarnessSnapshots, startManualRollback } from './rollback.service.js';
import { loadManifest, writeManifest } from './snapshot/manifest.js';
import { SNAPSHOT_MAX_AGE_MS } from './snapshot/retention.js';
import { removeFixture, writeFixtureFile } from './snapshot/__tests__/fixtures.js';
import { _setSnapshotRuntimeOverrides, resolveSnapshotRuntime } from './snapshot-runtime.js';
import { _resetHarnessLaunches, clearHarnessRecoveryBlocked, isHarnessRecoveryBlocked } from './spawn-admission.js';
import { _setSharedSpawnLedger } from './spawn-ledger.js';
import { HarnessBatches } from './update-batches.js';
import { waitForHarnessUpdateJob } from './update-jobs.js';
import { _awaitHarnessJob, _resetHarnessJobs, getHarnessUpdateJob, startHarnessUpdate } from './update.service.js';
import {
  codexInstaller, fakeAsset, fakeProcess, FOREIGN_PID, installCodex, installSingleFile, liveVersion, makeWorld, ok, realHolderScan, type World,
} from './__tests__/harness-world.js';

const worlds: World[] = [];
let w: World;

before(async () => {
  await initializeDatabase();
});

beforeEach(() => {
  _setCrossingDepsOverrides(null);
  _resetHarnessLeases();
  _resetHarnessJobs();
  _resetHarnessLaunches();
  for (const id of ['codex', 'opencode']) clearHarnessRecoveryBlocked(id);
  w = makeWorld();
  worlds.push(w);
  _setSnapshotRuntimeOverrides(w.rt);
  _setSharedSpawnLedger(w.ledger);
});

after(() => {
  _setSnapshotRuntimeOverrides(null);
  _setSharedSpawnLedger(null);
  for (const x of worlds) removeFixture(x.root);
});

const codeOf = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;
const openCodeBinary = () => path.join(w.home, '.opencode', 'bin', 'opencode');

interface Tool {
  id: 'codex' | 'opencode';
  /** Installs the old version and returns the live binary and the member's database path. */
  install(): { binary: string; store: string };
  /** The vendor updater: moves to the new version, runs `during`, exits with `code`. */
  update(code: number, during?: () => void): void;
  from: string;
  to: string;
}

const TOOLS: Tool[] = [
  {
    id: 'codex', from: '1.0.0', to: '2.0.0',
    install: () => ({
      store: path.join(installCodex(w, '1.0.0').codexHome, 'state_5.sqlite'),
      binary: path.join(w.home, '.local', 'bin', 'codex'),
    }),
    update: (code, during) => { w.updater = codexInstaller(w, '2.0.0', code, during); },
  },
  {
    id: 'opencode', from: '2.6.4', to: '2.6.7',
    install: () => ({
      binary: installSingleFile(w, '.opencode/bin/opencode', 'opencode v2.6.4'),
      store: path.join(w.home, '.nassaj-users', '1', '.local', 'share', 'opencode', 'opencode.db'),
    }),
    update: (code, during) => {
      const asset = path.join(w.root, 'release');
      writeFixtureFile(asset, 'opencode v2.6.7', 0o755);
      _setCrossingDepsOverrides({
        installedContract: async () => ({ verdict: 'passed', check: null }),
        newestAsset: async () => fakeAsset(asset, '2.6.7'),
        installAsset: async ({ destPath }) => {
          fs.copyFileSync(asset, destPath);
          during?.();
          if (code) throw new Error('simulated install failure');
        },
        selfTest: async () => ({ verdict: 'passed', check: null }),
      });
    },
  },
];

/** A real conversation database, left open by the caller like a running terminal would. */
function openConversations(store: string): Database.Database {
  fs.mkdirSync(path.dirname(store), { recursive: true });
  const db = new Database(store);
  db.pragma('journal_mode = WAL');
  db.exec("CREATE TABLE message (text TEXT); INSERT INTO message VALUES ('before the update');");
  if (store.endsWith('opencode.db')) {
    db.exec('CREATE TABLE session_v2(id,parent_id,directory,title,time_created,time_updated);'
      + 'CREATE TABLE session_message(id,session_id,time_created,time_updated,type,data);'
      + 'CREATE TABLE session_part(ordinal,message_id,session_id,time_created,time_updated,data);');
  }
  return db;
}

function messages(store: string): string[] {
  const db = new Database(store, { readonly: true });
  try {
    return (db.prepare('SELECT text FROM message ORDER BY rowid').all() as { text: string }[]).map((r) => r.text);
  } finally {
    db.close();
  }
}

/** The store folder is group-writable and nothing above it keeps other users out. */
function shareStoreFolder(store: string): void {
  fs.chmodSync(path.dirname(store), 0o775);
  fs.chmodSync(w.home, 0o755);
  fs.chmodSync(w.root, 0o755);
}

async function run(id: string) {
  const job = await startHarnessUpdate(id, { userId: 1 });
  await _awaitHarnessJob(job.jobId);
  return { job: getHarnessUpdateJob(job.jobId)!, dir: path.join(w.snapshotRoot, id, job.jobId) };
}

const NEIGHBOURS: Record<string, (proc: string, store: string) => void> = {
  'an unreadable process': (proc) => fakeProcess(proc, 4242, 'node'),
  'a container process': (proc) => fakeProcess(proc, FOREIGN_PID, 'postgres'),
  'an open terminal': (proc, store) => fakeProcess(proc, 4244, 'codex', store),
};

for (const tool of TOOLS) {
  for (const [name, neighbour] of Object.entries(NEIGHBOURS)) {
    test(`${tool.id} updates like Claude with ${name} and a 0775 store folder`, async () => {
      const { binary, store } = tool.install();
      openConversations(store).close();
      shareStoreFolder(store);
      _setSnapshotRuntimeOverrides({ ...w.rt, assertNoHolders: realHolderScan(w, (proc) => neighbour(proc, store)) });
      tool.update(0);
      const { job, dir } = await run(tool.id);
      assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
      assert.equal(liveVersion(binary), tool.to);
      const m = loadManifest(dir);
      assert.equal(m.stores, null, 'the program only, as for Claude: conversations are not copied');
      assert.equal(fs.statSync(path.dirname(store)).mode & 0o777, 0o775, 'the folder mode is left alone');
      assert.equal(listHarnessSnapshots(tool.id)[0].storeCount, 0);
    });
  }

  test(`${tool.id}: a message written during a failed update is still there after the automatic rollback`, async () => {
    const { binary, store } = tool.install();
    const terminal = openConversations(store);
    tool.update(1, () => terminal.exec("INSERT INTO message VALUES ('during the update')"));
    const { job } = await run(tool.id);
    assert.equal(job.status, 'rolled_back', JSON.stringify(job.error));
    assert.equal(liveVersion(binary), tool.from);
    terminal.exec("INSERT INTO message VALUES ('after the rollback')");
    terminal.close();
    assert.deepEqual(messages(store), ['before the update', 'during the update', 'after the rollback']);
    assert.equal(fs.readdirSync(path.dirname(store)).some((n) => n.includes('.nassaj-')), false, 'nothing was moved aside');
  });

  test(`${tool.id}: a manual rollback returns the program and leaves conversations as they are`, async () => {
    const { binary, store } = tool.install();
    const terminal = openConversations(store);
    tool.update(0);
    const { job } = await run(tool.id);
    terminal.exec("INSERT INTO message VALUES ('on the new version')");
    terminal.close();
    const back = await startManualRollback({ harness: tool.id, jobId: job.jobId, scope: 'binary', acks: undefined, userId: 1 });
    await _awaitHarnessJob(back.jobId);
    assert.equal(getHarnessUpdateJob(back.jobId)!.status, 'rolled_back');
    assert.equal(liveVersion(binary), tool.from);
    assert.deepEqual(messages(store), ['before the update', 'on the new version']);
  });
}

test('two members press update at the same moment: one update runs, the other is told so', async () => {
  const tool = TOOLS[0];
  const { binary } = tool.install();
  tool.update(0);
  const pressed = await Promise.allSettled([1, 2].map((userId) => startHarnessUpdate(tool.id, { userId })));
  const started = pressed.filter((p) => p.status === 'fulfilled');
  assert.equal(started.length, 1);
  assert.ok(codeOf('HARNESS_UPDATE_IN_PROGRESS')(pressed.find((p) => p.status === 'rejected')?.reason));
  await _awaitHarnessJob(started[0].value.jobId);
  assert.equal(getHarnessUpdateJob(started[0].value.jobId)!.status, 'succeeded');
  assert.equal(liveVersion(binary), tool.to);
  assert.equal(w.commands.length, 1, 'the vendor updater ran once');
});

// ---------------------------------------------------------------- I3: another OpenCode generation

/** An ordinary OpenCode update whose snapshot is still restorable. */
async function ordinaryOpenCodeRun(): Promise<string> {
  installSingleFile(w, '.opencode/bin/opencode', 'opencode 1.18.32');
  const job = await historicalOpenCodeSnapshot();
  await _awaitHarnessJob(job.jobId);
  assert.equal(getHarnessUpdateJob(job.jobId)?.status, 'succeeded');
  return job.jobId;
}

const crossed = () => {
  _setCrossingDepsOverrides({ installedContract: async () => ({ verdict: 'passed', check: null }) });
  fs.writeFileSync(openCodeBinary(), 'opencode v2.6.4');
};

test('I3: an ordinary snapshot from before the crossing cannot be rolled back on OpenCode 2', async () => {
  const jobId = await ordinaryOpenCodeRun();
  crossed();
  for (const scope of ['binary', 'binary+data']) {
    await assert.rejects(startManualRollback({ harness: 'opencode', jobId, scope, acks: undefined, userId: 1 }),
      codeOf('ROLLBACK_GENERATION_CHANGED'));
  }
  assert.equal(liveVersion(openCodeBinary()), '2.6.4');
});

/** The installed OpenCode no longer answers `--version`. */
const unreadable = () => fs.writeFileSync(openCodeBinary(), 'broken install');
const goBack = (jobId: string) => startManualRollback({ harness: 'opencode', jobId, scope: 'binary', acks: undefined, userId: 1 });

test('F4: an install that answers no version, with nothing from OpenCode 2 around, can be rolled back', async () => {
  const jobId = await ordinaryOpenCodeRun();
  unreadable();
  await _awaitHarnessJob((await goBack(jobId)).jobId);
  assert.equal(liveVersion(openCodeBinary()), '1.18.32');
});

test('F4: an install that answers no version is not rolled back under data OpenCode 2 converted', async () => {
  const jobId = await ordinaryOpenCodeRun();
  const db = openConversations(path.join(w.home, '.local', 'share', 'opencode', 'opencode.db'));
  db.close();
  unreadable();
  await assert.rejects(goBack(jobId), codeOf('ROLLBACK_GENERATION_CHANGED'));
});

test('F4: an install that answers no version is not rolled back past a finished crossing', async () => {
  const jobId = await ordinaryOpenCodeRun();
  const dir = path.join(w.snapshotRoot, 'opencode', jobId);
  const crossing = path.join(w.snapshotRoot, 'opencode', 'job-crossing');
  fs.mkdirSync(crossing, { mode: 0o700 });
  writeManifest(crossing, { ...loadManifest(dir), jobId: 'job-crossing', kind: 'crossing' });
  unreadable();
  await assert.rejects(goBack(jobId), codeOf('ROLLBACK_GENERATION_CHANGED'));
});

test('I3: a crossing that finished while the rollback waited is seen again under the lease', async () => {
  const jobId = await ordinaryOpenCodeRun();
  _setSnapshotRuntimeOverrides({ ...w.rt, hasLiveSession: () => { crossed(); return false; } });
  await assert.rejects(startManualRollback({ harness: 'opencode', jobId, scope: 'binary', acks: undefined, userId: 1 }),
    codeOf('ROLLBACK_GENERATION_CHANGED'));
  assert.equal(liveVersion(openCodeBinary()), '2.6.4');
  assert.equal(isHarnessLeased('opencode'), false, 'the refusal releases the lease');
  assert.equal(isHarnessRecoveryBlocked('opencode'), false);
});

// ---------------------------------------------------------------- I4: files left aside by older versions

test('I4: files an older version moved aside are still cleaned up for Codex and OpenCode', () => {
  const asides = [
    path.join(w.home, '.codex', 'state_5.sqlite.nassaj-pre-restore-gone'),
    path.join(w.home, '.nassaj-users', '1', '.local', 'share', 'opencode', 'opencode.db.nassaj-pre-restore-gone'),
  ];
  for (const file of asides) writeFixtureFile(file, 'old', 0o600);
  pruneHarnessSnapshots(resolveSnapshotRuntime({ now: () => Date.now() }));
  assert.ok(asides.every((file) => fs.existsSync(file)), 'kept for the 7 days');
  pruneHarnessSnapshots(resolveSnapshotRuntime({ now: () => Date.now() + SNAPSHOT_MAX_AGE_MS + 60_000 }));
  assert.deepEqual(asides.filter((file) => fs.existsSync(file)), []);
});

test('F3: a linked database or a closed .codex folder of one member stops no update and no cleanup', async () => {
  const linked = path.join(w.home, '.codex', 'linked.sqlite');
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.symlinkSync('/etc/hostname', linked);
  const closed = path.join(w.home, '.nassaj-users', '2', '.codex');
  fs.mkdirSync(closed, { recursive: true });
  const aside = path.join(w.home, '.codex', 'state_5.sqlite.nassaj-pre-restore-gone');
  writeFixtureFile(aside, 'old', 0o600);
  const agy = installSingleFile(w, '.local/bin/agy', 'agy 1.0.0');
  w.updater = () => { fs.writeFileSync(agy, 'agy 1.1.0'); return ok(); };
  fs.chmodSync(closed, 0o000);
  try {
    const { job } = await run('antigravity');
    assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
    pruneHarnessSnapshots(resolveSnapshotRuntime({ now: () => Date.now() + SNAPSHOT_MAX_AGE_MS + 60_000 }));
    assert.equal(fs.existsSync(aside), false);
  } finally {
    fs.chmodSync(closed, 0o700);
  }
});

// ---------------------------------------------------------------- F8: "update all"

test('«تحديث الكل»: Codex and OpenCode update in one batch beside containers and open terminals', async () => {
  const [codex, opencode] = TOOLS;
  const stores = TOOLS.map((tool) => tool.install().store);
  for (const store of stores) {
    openConversations(store).close();
    shareStoreFolder(store);
  }
  codex.update(0);
  opencode.update(0);
  _setSnapshotRuntimeOverrides({ ...w.rt, assertNoHolders: realHolderScan(w, (proc) => {
    fakeProcess(proc, 4242, 'node');
    fakeProcess(proc, FOREIGN_PID, 'postgres');
    stores.forEach((store, i) => fakeProcess(proc, 4244 + i, 'terminal', store));
  }) });
  const targets = new Map(TOOLS.map((tool) => [tool.id as string, tool]));
  const live = (id: string) => liveVersion(id === 'codex' ? path.join(w.home, '.local', 'bin', 'codex') : openCodeBinary());
  const batches = new HarnessBatches({
    owner: () => true,
    inspect: async (id) => ({
      provider: id, installedVersion: targets.has(id) ? live(id) : null, latestVersion: targets.get(id)?.to ?? null, upToDate: false, checkedAt: '',
      state: 'updatable', updatable: true, updating: false, activeJobId: null, reason: 'update-available',
    }),
    launch: (id, userId) => startHarnessUpdate(id, { userId, trigger: 'manual', installedOnly: true }),
    settle: waitForHarnessUpdateJob,
    readJob: getHarnessUpdateJob,
    installed: async (id) => live(id),
    parallel: () => 5,
  });
  batches.start(1, { requestId: randomUUID() });
  while (batches.current(1)!.status !== 'finished') await new Promise((resolve) => { setTimeout(resolve, 10); });
  const rows = batches.current(1)!.rows.filter((row) => targets.has(row.provider)).map((row) => [row.provider, row.status, row.toVersion]);
  assert.deepEqual(rows.sort(), [['codex', 'updated', '2.0.0'], ['opencode', 'updated', '2.6.7']]);
  assert.deepEqual(stores.map(messages), [['before the update'], ['before the update']]);
});
