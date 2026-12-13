/**
 * Stage timers (update dialog): the database records when a source-update job
 * entered each state, whichever code path moved it, so the dialog can show
 * real per-stage durations. Additive: no update-flow write changes.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { migrateSourceUpdateStateLog } from '@/modules/database/migrations.js';
import {
  hashSourceUpdateIdempotencyKey,
  sourceUpdateJobsDb,
  sourceUpdateRequestFingerprint,
} from '@/modules/database/repositories/source-update-jobs.db.js';

async function withDb(run: (ownerId: number) => void | Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'source-update-state-log-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  const result = getConnection().prepare(
    `INSERT INTO users(username, password_hash, role) VALUES ('update-owner', 'not-a-secret', 'owner')`,
  ).run();
  try { await run(Number(result.lastInsertRowid)); } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

function request(ownerId: number) {
  const strategy = 'git-checkout-v2' as const;
  return {
    id: crypto.randomUUID(), ownerId, expectedVersion: '1.44.0.2', strategy,
    idempotencyKeyHash: hashSourceUpdateIdempotencyKey(crypto.randomUUID()),
    requestFingerprint: sourceUpdateRequestFingerprint(ownerId, '1.44.0.2', strategy),
    deferralDeadlineAt: Date.now() + 3_600_000,
  };
}

test('state log records creation and each state change, not same-state writes', async () => {
  await withDb((ownerId) => {
    const before = Date.now();
    const { job } = sourceUpdateJobsDb.createDeferred(request(ownerId), 'awaiting_sessions');
    const id = String(job!.id);
    assert.equal(sourceUpdateJobsDb.recordIdleObservation(id, Date.now()), true);
    assert.equal(sourceUpdateJobsDb.promoteIdle(id), true);
    const log = sourceUpdateJobsDb.listStateLog(id);
    assert.deepEqual(log.map((entry) => entry.state), ['awaiting_sessions', 'accepted']);
    for (const entry of log) {
      assert.ok(Number.isSafeInteger(entry.enteredAtMs));
      assert.ok(entry.enteredAtMs >= before - 1_000 && entry.enteredAtMs <= Date.now() + 1_000);
    }
    assert.ok(log[1].enteredAtMs >= log[0].enteredAtMs);
  });
});

test('state log is idempotent across a second migration run', async () => {
  await withDb(async (ownerId) => {
    closeConnection();
    await initializeDatabase();
    const { job } = sourceUpdateJobsDb.createOrReuse(request(ownerId));
    assert.deepEqual(sourceUpdateJobsDb.listStateLog(String(job!.id)).map((entry) => entry.state), ['accepted']);
  });
});

test('listStateLog returns [] for an unknown job', async () => {
  await withDb(() => {
    assert.deepEqual(sourceUpdateJobsDb.listStateLog('missing'), []);
  });
});

test('a same-state write through the real repository paths adds no log row', async () => {
  await withDb((ownerId) => {
    const { job } = sourceUpdateJobsDb.createDeferred(request(ownerId), 'awaiting_sessions');
    const id = String(job!.id);
    assert.equal(sourceUpdateJobsDb.recordIdleObservation(id, Date.now()), true);
    assert.equal(sourceUpdateJobsDb.clearIdleObservation(id), true);
    assert.equal(sourceUpdateJobsDb.recordIdleObservation(id, Date.now()), true);
    assert.deepEqual(sourceUpdateJobsDb.listStateLog(id).map((entry) => entry.state), ['awaiting_sessions']);
  });
});

test('listStateLog returns the most recent 200 entries, oldest first', async () => {
  await withDb((ownerId) => {
    const { job } = sourceUpdateJobsDb.createOrReuse(request(ownerId));
    const id = String(job!.id);
    const insert = getConnection().prepare(
      'INSERT INTO source_update_state_log(job_id, state, entered_at_ms) VALUES (?, ?, ?)');
    for (let i = 0; i < 250; i += 1) insert.run(id, i % 2 ? 'resolving' : 'accepted', 10_000_000_000_000 + i);
    const log = sourceUpdateJobsDb.listStateLog(id);
    assert.equal(log.length, 200);
    assert.equal(log[0].enteredAtMs, 10_000_000_000_050);
    assert.equal(log[199].enteredAtMs, 10_000_000_000_249);
  });
});

test('a failing state-log migration never stops the boot nor the update writes', async () => {
  await withDb(async (ownerId) => {
    const db = getConnection();
    db.exec(`DROP TRIGGER trg_source_update_state_log_insert; DROP TRIGGER trg_source_update_state_log_update;
      DROP TABLE source_update_state_log;
      CREATE TABLE idx_source_update_state_log_job (x INTEGER);`);
    assert.doesNotThrow(() => migrateSourceUpdateStateLog(db));
    closeConnection();
    await initializeDatabase();
    const after = getConnection();
    const objects = after.prepare(
      "SELECT name FROM sqlite_master WHERE name = 'source_update_state_log' OR name LIKE 'trg_source_update_state_log%'",
    ).all();
    assert.deepEqual(objects, [], 'all-or-nothing: no trigger without its table and index');
    const { job } = sourceUpdateJobsDb.createDeferred(request(ownerId), 'awaiting_sessions');
    assert.equal(sourceUpdateJobsDb.promoteIdle(String(job!.id)), true);
  });
});
