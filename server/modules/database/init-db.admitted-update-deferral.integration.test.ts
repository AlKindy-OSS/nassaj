/**
 * ADR-242 amendment A1 (group 7 deferral, the second reviewed rebuild on the
 * admitted path): after an admitted boot on the forward snapshot the update
 * button parks on busy sessions and cancels; receipts and effects survive the
 * rebuild; every failure point degrades without losing data or the process.
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import BetterSqlite3, { type Database } from 'better-sqlite3';

// eslint-disable-next-line boundaries/no-unknown -- Preserve the real builtins-only bootstrap exports in admission tests.
import * as startupContext from '../../bootstrap-startup-context.js';

import {
  FORWARD_OWNER_ID, materializeForwardSnapshot, withSnapshotBoot, type SnapshotBootRuntime,
} from './__tests__/admitted-boot-fixture.js';

let admitted = false;
mock.module(new URL('../../bootstrap-startup-context.js', import.meta.url).href, {
  exports: { ...startupContext, requireStartupAdmission: () => admitted },
});

const database = await import('@/modules/database/index.js');
const { closeConnection, getConnection, initializeDatabase, schemaCatchupStatus, sourceUpdateJobsDb,
  stopReconcileScheduler, getHardDeleteReadiness, SchemaGroupUnavailableError } = database;
const { resetSchemaCatchupRegistryForTests } = await import('@/modules/database/schema-catchup-registry.js');
const { migrateSourceUpdateDeferral, SOURCE_UPDATE_DEFERRAL_COLUMNS, sourceUpdateJobsRebuildTableSql } =
  await import('@/modules/database/migrations.js');

const runtime: SnapshotBootRuntime = {
  closeConnection, getConnection, initializeDatabase, stopReconcileScheduler,
  resetRegistry: resetSchemaCatchupRegistryForTests, setAdmitted: (value) => { admitted = value; },
};

const JOB = 'seeded-job';
/** A terminal job with one receipt and one effect: the children the rebuild must keep. */
function seedJobWithChildren(db: Database): void {
  db.prepare(`INSERT INTO source_update_jobs (id, expected_version, owner_id, idempotency_key_hash,
    request_fingerprint, strategy, state) VALUES (?, '1.0.0', ?, ?, ?, 'git-checkout-v2', 'activated')`)
    .run(JOB, FORWARD_OWNER_ID, 'd'.repeat(64), 'e'.repeat(64));
  db.prepare(`INSERT INTO source_update_receipts (job_id, sequence, worker_fence, phase, kind, facts_sha256)
    VALUES (?, 1, 0, 'accepted', 'intent', ?)`).run(JOB, 'f'.repeat(64));
  db.prepare(`INSERT INTO source_update_effects (job_id, effect_id, worker_fence, effect_kind, pid, start_ticks,
    boot_id, pgid, state) VALUES (?, 'e1', 0, 'build', 4242, '1', 'boot', 4242, 'terminated')`).run(JOB);
}
const childCount = (db: Database): number =>
  (db.prepare('SELECT (SELECT COUNT(*) FROM source_update_receipts) + (SELECT COUNT(*) FROM source_update_effects) AS n')
    .get() as { n: number }).n;
const tableSql = (db: Database): string =>
  (db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='source_update_jobs'").get() as { sql: string }).sql;
const columnsOf = (db: Database): string[] =>
  (db.prepare('SELECT name FROM pragma_table_info(?)').all('source_update_jobs') as Array<{ name: string }>)
    .map(row => row.name);

let jobSequence = 0;
const jobInput = () => {
  jobSequence += 1;
  return { id: `job-${jobSequence}`, ownerId: FORWARD_OWNER_ID, expectedVersion: '9.9.9',
    idempotencyKeyHash: String(jobSequence).padStart(64, '0'), requestFingerprint: 'c'.repeat(64),
    strategy: 'git-checkout-v2' as const, deferralDeadlineAt: Date.now() + 60_000 };
};

test('A1: on a busy node the update button parks on sessions, cancels, and keeps receipts and effects', async () => {
  await withSnapshotBoot(runtime, 'admitted', (db) => {
    assert.ok(tableSql(db).includes("'awaiting_sessions'"), 'widened state CHECK');
    assert.equal(childCount(db), 2, 'receipts and effects preserved');
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.deepEqual(schemaCatchupStatus(), { ready: true, failed: [] });
    const parked = sourceUpdateJobsDb.createDeferred(jobInput(), 'awaiting_sessions');
    assert.equal(parked.job?.state, 'awaiting_sessions');
    assert.equal(sourceUpdateJobsDb.cancelDeferred(parked.job!.id, FORWARD_OWNER_ID), true);
    assert.equal(sourceUpdateJobsDb.getById(parked.job!.id)?.state, 'cancelled');
    assert.equal(getHardDeleteReadiness().unclassified.includes('foreign_keys_off'), false);
  }, seedJobWithChildren);
});

test('A1/S-4: a rebuild failing inside its transaction keeps the old table, adds the columns, refuses only parking', async () => {
  await withSnapshotBoot(runtime, 'admitted', async (db, reboot) => {
    assert.equal(tableSql(db).includes("'awaiting_sessions'"), false, 'old table intact (rolled back)');
    assert.equal(childCount(db), 2);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1, 'foreign keys read back ON');
    assert.deepEqual(schemaCatchupStatus().failed, ['update_jobs_deferral']);
    for (const spec of SOURCE_UPDATE_DEFERRAL_COLUMNS) assert.ok(columnsOf(db).includes(spec.column), spec.column);
    // Immediate updates and the deferral timers' readers keep working.
    assert.ok(sourceUpdateJobsDb.createOrReuse(jobInput()).job);
    assert.deepEqual(sourceUpdateJobsDb.listAwaitingSessions(), []);
    assert.deepEqual(sourceUpdateJobsDb.listRestartQueuedDeferred(), []);
    assert.equal(sourceUpdateJobsDb.expireDeferrals(Date.now()), 0);
    assert.throws(() => sourceUpdateJobsDb.createDeferred(jobInput(), 'awaiting_sessions'), SchemaGroupUnavailableError);
    assert.throws(() => sourceUpdateJobsDb.cancelDeferred('job-x', FORWARD_OWNER_ID), SchemaGroupUnavailableError);
    // The fault is gone at the next boot: the rebuild runs and the group clears.
    db.exec('DROP VIEW source_update_jobs__new');
    await reboot();
    assert.ok(tableSql(getConnection()).includes("'awaiting_sessions'"));
    assert.equal(childCount(getConnection()), 2);
    assert.deepEqual(schemaCatchupStatus(), { ready: true, failed: [] });
  }, (db) => {
    seedJobWithChildren(db);
    // A view under the rebuild's scratch name makes its DROP TABLE IF EXISTS fail inside the transaction.
    db.exec('CREATE VIEW source_update_jobs__new AS SELECT 1 AS id');
  });
});

test('A1/S-5: a failure after COMMIT keeps the new table; the group clears at the next boot', async () => {
  await withSnapshotBoot(runtime, 'admitted', async (db, reboot) => {
    assert.ok(tableSql(db).includes("'awaiting_sessions'"), 'the committed rebuild is kept');
    assert.equal(childCount(db), 2);
    assert.deepEqual(schemaCatchupStatus().failed, ['update_jobs_deferral']);
    assert.ok(sourceUpdateJobsDb.createOrReuse(jobInput()).job, 'one active job is still enforced in code');
    db.exec('DROP TABLE idx_source_update_jobs_status_created');
    await reboot();
    assert.deepEqual(schemaCatchupStatus(), { ready: true, failed: [] });
    assert.ok(getConnection().prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?")
      .get('idx_source_update_jobs_status_created'));
  }, (db) => {
    seedJobWithChildren(db);
    // A table holding an index name makes the post-commit CREATE INDEX IF NOT EXISTS fail.
    db.exec('DROP INDEX idx_source_update_jobs_status_created');
    db.exec('CREATE TABLE idx_source_update_jobs_status_created (x INTEGER)');
  });
});

test('A1/S-1: an open transaction refuses the rebuild before any drop; children intact, foreign keys ON', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const directory = await mkdtemp('/var/tmp/nassaj-admitted-deferral-');
  const databasePath = `${directory}/auth.db`;
  const db = new BetterSqlite3(databasePath);
  try {
    materializeForwardSnapshot(db, databasePath);
    seedJobWithChildren(db);
    db.pragma('foreign_keys = ON');
    db.exec('BEGIN');
    assert.throws(() => migrateSourceUpdateDeferral(db), { code: 'SOURCE_UPDATE_REBUILD_IN_TRANSACTION' });
    db.exec('ROLLBACK');
    assert.equal(childCount(db), 2);
    assert.equal(tableSql(db).includes("'awaiting_sessions'"), false);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('A1: the fallback column definitions are the rebuild table definitions', () => {
  const rebuilt = sourceUpdateJobsRebuildTableSql('source_update_jobs').replace(/\s+/g, ' ');
  for (const spec of SOURCE_UPDATE_DEFERRAL_COLUMNS) assert.ok(rebuilt.includes(`${spec.column} ${spec.definition},`), spec.column);
});
