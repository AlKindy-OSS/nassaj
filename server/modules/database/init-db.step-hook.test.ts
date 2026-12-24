/**
 * ADR-257 S0 (T-2215): initializeDatabase times its sub-steps through an
 * injected step hook, in boot order, without changing what runs or its order.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';

const ORDINARY_STEPS = [
  'credential_registry_snapshot', 'guarded_bootstrap', 'apply_schema', 'run_migrations', 'secondary_migrations', 'source_update_deferral',
  'retire_provider_sharing', 'workspace_alias_ratchet', 'connector_substrate', 'universal_conversation',
  'prune_audit_log', 'prune_orphan_session_refs', 'audit_participant_ownership', 'hard_delete_readiness',
  'start_schedulers',
];

/** Run `body` against a fresh database file on a disk-backed temp directory. */
async function withFreshDatabase(body: () => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(process.env.TMPDIR || '/var/tmp', 'init-db-step-hook-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'db.sqlite');
  try {
    await body();
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test('the ordinary boot path reports every sub-step once, in boot order', async () => {
  await withFreshDatabase(async () => {
    const finished: Array<{ name: string; ms: number }> = [];
    const started: string[] = [];
    const step = <T>(name: string, fn: () => T): T => {
      started.push(name);
      const startedAt = performance.now();
      const value = fn();
      finished.push({ name, ms: Math.round(performance.now() - startedAt) });
      return value;
    };
    await initializeDatabase({ step });
    assert.deepEqual(started, ORDINARY_STEPS);
    assert.ok(started.indexOf('prune_orphan_session_refs') < started.indexOf('start_schedulers'),
      'the orphan prune still precedes the reconcile scheduler');
    console.log(`# initializeDatabase sub-steps (fresh database, ms): ${JSON.stringify(finished)}`);
  });
});

test('without a hook the boot path still completes', async () => {
  await withFreshDatabase(async () => {
    await assert.doesNotReject(initializeDatabase());
  });
});
