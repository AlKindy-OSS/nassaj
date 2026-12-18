/**
 * B-213 Stage 1 — the run_liveness migration is additive, idempotent, one statement per
 * exec (admitted boot path contract) and reversible; a real boot creates it on both paths
 * and the repository deletes only the exact row (H2).
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { runLivenessDb, type RunLivenessRow } from '@/modules/database/index.js';

import { migrateRunLiveness, rollbackRunLiveness, RUN_LIVENESS_TABLE_SQL } from './run-liveness.migration.js';

const row = (overrides: Partial<RunLivenessRow> = {}): RunLivenessRow => ({
  sessionId: 's1', provider: 'claude', bootId: 'boot-a', cliPid: 100, cliStartTicks: '5000',
  runTag: 'tag-1', starterUserId: 7, serverPid: 50, serverStartTicks: '400', recordedAt: 1000, ...overrides,
});

test('migration creates run_liveness twice without error and rolls back cleanly', () => {
  const db = new Database(':memory:');
  migrateRunLiveness(db);
  migrateRunLiveness(db);
  const columns = (db.prepare('PRAGMA table_info(run_liveness)').all() as Array<{ name: string; pk: number }>);
  assert.deepEqual(columns.map((c) => c.name), [
    'session_id', 'provider', 'boot_id', 'cli_pid', 'cli_start_ticks', 'run_tag', 'starter_user_id',
    'server_pid', 'server_start_ticks', 'recorded_at',
  ]);
  assert.deepEqual(columns.filter((c) => c.pk > 0).map((c) => c.name),
    ['session_id', 'boot_id', 'cli_pid', 'cli_start_ticks'], 'H2: keyed by session and the exact CLI identity');
  rollbackRunLiveness(db);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'run_liveness'").get(), undefined);
  db.close();
});

test('the table SQL is a single statement (reviewed startup effect)', () => {
  assert.equal(RUN_LIVENESS_TABLE_SQL.trim().startsWith('CREATE TABLE IF NOT EXISTS run_liveness'), true);
  assert.equal(RUN_LIVENESS_TABLE_SQL.includes(';'), false);
});

test('a real boot creates the table; rows survive a reconnect; delete removes only the exact row', async () => {
  const prev = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'run-liveness-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'db.sqlite');
  try {
    await initializeDatabase();
    runLivenessDb.insert(row());
    runLivenessDb.insert(row({ cliPid: 101, cliStartTicks: '6000' }));
    runLivenessDb.insert(row({ sessionId: 's2' }));
    closeConnection();
    await initializeDatabase();
    assert.equal(runLivenessDb.listAll().length, 3);
    assert.deepEqual(runLivenessDb.listBySession('s1').map((r) => r.cliPid).sort(), [100, 101]);
    // Same pid, different start ticks: a reused pid is NOT the recorded row.
    runLivenessDb.deleteExact({ sessionId: 's1', bootId: 'boot-a', cliPid: 100, cliStartTicks: '9999' });
    assert.equal(runLivenessDb.listBySession('s1').length, 2);
    runLivenessDb.deleteExact({ sessionId: 's1', bootId: 'boot-a', cliPid: 100, cliStartTicks: '5000' });
    assert.deepEqual(runLivenessDb.listBySession('s1').map((r) => r.cliPid), [101]);
    assert.deepEqual(runLivenessDb.listBySession('s2')[0], row({ sessionId: 's2' }));
    // Re-recording the same identity replaces, never duplicates.
    runLivenessDb.insert(row({ sessionId: 's2', recordedAt: 2000 }));
    assert.equal(runLivenessDb.listBySession('s2').length, 1);
    assert.equal(runLivenessDb.listBySession('s2')[0].recordedAt, 2000);
  } finally {
    closeConnection();
    if (prev === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = prev;
    await rm(dir, { recursive: true, force: true });
  }
});
