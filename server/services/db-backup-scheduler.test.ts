/** ADR-266 scheduler unit cases: the interval knob, maintenance skip, disabled and status words. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  createDbBackupScheduler,
  dbBackupHealth,
  parseBackupIntervalHours,
} from '@/services/db-backup-scheduler.js';

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };

test('interval knob: unset → 24, 0 disables, integers ≥ 1 kept, anything else → 24 with a warning', () => {
  const warnings: string[] = [];
  const warn = { warn: (line: string) => { warnings.push(line); } };
  assert.equal(parseBackupIntervalHours(undefined, warn), 24);
  assert.equal(parseBackupIntervalHours('', warn), 24);
  assert.equal(parseBackupIntervalHours('0', warn), 0);
  assert.equal(parseBackupIntervalHours('1', warn), 1);
  assert.equal(parseBackupIntervalHours(' 6 ', warn), 6);
  assert.equal(warnings.length, 0);
  for (const invalid of ['-1', '0.5', '1.5', 'daily', '1e3', '99999999']) {
    assert.equal(parseBackupIntervalHours(invalid, warn), 24, invalid);
  }
  assert.equal(warnings.length, 6);
  assert.match(warnings[0], /\[db-backup\] invalid NASSAJ_DB_BACKUP_INTERVAL_HOURS/);
});

async function withDatabase(run: (databasePath: string) => Promise<void>) {
  const root = await mkdtemp('/var/tmp/nassaj-b855-scheduler-');
  const databasePath = path.join(root, 'auth.db');
  const db = new Database(databasePath);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  db.close();
  try { await run(databasePath); } finally { await rm(root, { recursive: true, force: true }); }
}

test('disabled: no backup, health says disabled, start() arms no timer', async () => {
  await withDatabase(async (databasePath) => {
    const scheduler = createDbBackupScheduler({ databasePath, env: { NASSAJ_DB_BACKUP_INTERVAL_HOURS: '0' },
      logger: quiet });
    scheduler.start();
    assert.deepEqual(await scheduler.checkNow(), { status: 'skipped', code: 'disabled' });
    assert.deepEqual(dbBackupHealth(scheduler), { status: 'disabled' });
    assert.equal(fs.existsSync(path.join(path.dirname(databasePath), 'scheduled-backups')), false);
  });
});

test('maintenance gate closed (or unreadable): the check skips without touching disk', async () => {
  await withDatabase(async (databasePath) => {
    for (const isMaintenanceActive of [() => true, () => { throw new Error('update_journal_unavailable'); }]) {
      const scheduler = createDbBackupScheduler({ databasePath, env: {}, isMaintenanceActive, logger: quiet });
      assert.deepEqual(await scheduler.checkNow(), { status: 'skipped', code: 'maintenance' });
    }
    assert.equal(fs.existsSync(path.join(path.dirname(databasePath), 'scheduled-backups')), false);
  });
});

test('a worker failure reads failed, is audited, and the owner sees its code', async () => {
  await withDatabase(async (databasePath) => {
    const audits: string[] = [];
    const clock = Date.parse('2026-12-19T00:00:00.000Z');
    const scheduler = createDbBackupScheduler({
      databasePath, env: {}, now: () => clock, logger: quiet,
      audit: (action) => { audits.push(action); },
      runTask: async () => { throw new Error('database_snapshot_insufficient_disk'); },
    });
    const outcome = await scheduler.checkNow();
    assert.equal(outcome.status, 'failed');
    assert.deepEqual(dbBackupHealth(scheduler), { status: 'failed' });
    assert.deepEqual(audits, ['db_backup_failed']);
    const owner = scheduler.ownerStatus();
    assert.equal(owner.lastErrorCode, 'insufficient_disk');
    assert.equal(owner.count, 0);
    assert.equal(typeof owner.providerSecretsKeySource, 'string');
  });
});

test('low disk reads insufficient_disk on /health', async () => {
  await withDatabase(async (databasePath) => {
    const scheduler = createDbBackupScheduler({ databasePath, env: {}, logger: quiet,
      statfs: () => ({ type: 0xef53, bavail: 0, bsize: 4096 }) });
    assert.equal((await scheduler.checkNow()).status, 'insufficient_disk');
    assert.deepEqual(dbBackupHealth(scheduler), { status: 'insufficient_disk' });
  });
});

test('owner status after a success: count, size, last success, no error', async () => {
  await withDatabase(async (databasePath) => {
    const clock = Date.parse('2026-12-19T00:00:00.000Z');
    const audits: string[] = [];
    const scheduler = createDbBackupScheduler({ databasePath, env: {}, now: () => clock, logger: quiet,
      audit: action => { audits.push(action); } });
    assert.equal((await scheduler.checkNow()).status, 'ok');
    assert.deepEqual(audits, ['db_backup_succeeded']);
    const owner = scheduler.ownerStatus();
    assert.equal(owner.status, 'ok');
    assert.equal(owner.count, 1);
    assert.ok(owner.totalBytes > 0);
    assert.equal(owner.lastSuccessAt, '2026-12-19T00:00:00.000Z');
    assert.equal(owner.lastErrorCode, null);
    assert.equal(owner.intervalHours, 24);
  });
});
