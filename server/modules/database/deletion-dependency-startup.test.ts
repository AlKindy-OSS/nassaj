/**
 * B-1876: the manifest scan must accept a database built by the REAL startup path
 * (initializeDatabase: INIT_SCHEMA_SQL + runMigrations + every additive startup
 * migration), not only the CREATE TABLE text exported by schema.ts.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { assertDeletionDependencies } from '@/modules/database/deletion-dependency-manifest.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { stopReconcileScheduler } from '@/modules/database/project-reconcile.service.js';

test('a database built by the real startup migrations has every session/project column classified', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'deletion-dependency-startup-'));
  const previousPath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    stopReconcileScheduler();
    const db = getConnection();
    for (const table of ['peer_messages', 'peer_holds', 'peer_session_cost_totals', 'peer_agent_origin_hops', 'session_permission_modes']) {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), `${table} is created at startup`);
    }
    assert.doesNotThrow(() => assertDeletionDependencies(db));
  } finally {
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
});
