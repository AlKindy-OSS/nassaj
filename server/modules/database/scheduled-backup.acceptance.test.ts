/**
 * B-855 / ADR-266 acceptance, in the owner's terms: "the server keeps a daily
 * copy of its database by itself, a copy I can restore, never more than seven,
 * a broken copy never replaces a good one, and /health tells me when copies
 * stop."
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { stopReconcileScheduler } from '@/modules/database/project-reconcile.service.js';
import { runBackupWorkerTask, type BackupWorkerTask } from '@/modules/database/scheduled-backup.js';
// eslint-disable-next-line boundaries/no-unknown -- the acceptance drives the scheduler service end to end.
import { createDbBackupScheduler, dbBackupHealth } from '@/services/db-backup-scheduler.js';

const HOUR = 60 * 60 * 1000;
const PROOF_KEY = 'b855-uncheckpointed-proof';

const modeOf = (target: string) => fs.statSync(target).mode & 0o777;
const backupsIn = (directory: string) => fs.readdirSync(directory).filter(name => /^db-.*\.sqlite$/.test(name)).sort();

test('scheduled backups: restorable WAL copy, private files, seven kept, broken copy discarded, health', async () => {
  // /var/tmp on purpose: the backup refuses tmpfs destinations (RAM-backed).
  const root = await mkdtemp('/var/tmp/nassaj-b855-acceptance-');
  const previousPath = process.env.DATABASE_PATH;
  const databasePath = path.join(root, 'live', 'auth.db');
  fs.mkdirSync(path.dirname(databasePath), { mode: 0o700 });
  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  let clock = Date.parse('2026-12-19T00:00:00.000Z');
  const audits: Array<{ action: string; metadata: unknown }> = [];
  let corruptNext = false;
  const runTask = async (task: BackupWorkerTask) => {
    const result = await runBackupWorkerTask(task);
    if (task.kind === 'copy' && corruptNext) {
      corruptNext = false;
      const descriptor = fs.openSync(task.target, 'r+');
      try { fs.writeSync(descriptor, Buffer.alloc(4096, 0x5a), 0, 4096, 0); } finally { fs.closeSync(descriptor); }
    }
    return result;
  };
  try {
    await initializeDatabase();
    stopReconcileScheduler();
    const db = getConnection();
    db.pragma('wal_autocheckpoint = 0');
    db.prepare('INSERT INTO app_config(key, value) VALUES (?, ?)').run(PROOF_KEY, 'committed-in-wal');
    assert.ok(fs.statSync(`${databasePath}-wal`).size > 0, 'the proof row is committed but not checkpointed');

    const scheduler = createDbBackupScheduler({
      databasePath,
      env: { NASSAJ_DB_BACKUP_INTERVAL_HOURS: '24' },
      now: () => clock,
      isMaintenanceActive: () => false,
      audit: (action, metadata) => audits.push({ action, metadata }),
      runTask,
      logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
    });
    const directory = path.join(path.dirname(databasePath), 'scheduled-backups');

    // First check after boot: no backup on disk yet, so one is due.
    const first = await scheduler.checkNow();
    assert.equal(first.status, 'ok', JSON.stringify(first));
    assert.equal(modeOf(directory), 0o700, 'backup directory is owner-only');
    let names = backupsIn(directory);
    assert.equal(names.length, 1);
    assert.equal(modeOf(path.join(directory, names[0])), 0o600, 'backup file is owner-only');
    const pairedAuthority = path.join(directory, names[0].replace(/\.sqlite$/, '.connector-runtime-authority.json'));
    assert.equal(modeOf(pairedAuthority), 0o600, 'the connector authority file is copied beside it');

    // Before the interval nothing new is taken; after it, one more copy.
    clock += 23 * HOUR;
    assert.equal((await scheduler.checkNow()).status, 'skipped');
    assert.deepEqual(audits, [{ action: 'db_backup_succeeded', metadata: {} }]);
    assert.equal(backupsIn(directory).length, 1);
    clock += 1 * HOUR;
    assert.equal((await scheduler.checkNow()).status, 'ok');
    assert.equal(backupsIn(directory).length, 2);

    // /health: ok while fresh, stale once copies stop arriving.
    assert.deepEqual(dbBackupHealth(scheduler), { status: 'ok' });
    clock += 72 * HOUR;
    assert.deepEqual(dbBackupHealth(scheduler), { status: 'stale' });

    // Eight more daily cycles leave exactly seven copies.
    for (let cycle = 0; cycle < 8; cycle += 1) {
      clock += 24 * HOUR;
      assert.equal((await scheduler.checkNow()).status, 'ok');
    }
    names = backupsIn(directory);
    assert.equal(names.length, 7, 'retention keeps seven');
    assert.deepEqual(dbBackupHealth(scheduler), { status: 'ok' });

    // A copy that fails verification is deleted; the good ones stay; status failed.
    corruptNext = true;
    clock += 24 * HOUR;
    const failed = await scheduler.checkNow();
    assert.equal(failed.status, 'failed');
    assert.deepEqual(backupsIn(directory), names, 'nothing pruned and the broken copy is gone');
    assert.deepEqual(dbBackupHealth(scheduler), { status: 'failed' });
    assert.deepEqual(audits, [
      ...Array.from({ length: 10 }, () => ({ action: 'db_backup_succeeded', metadata: {} })),
      { action: 'db_backup_failed', metadata: { status: 'failed', code: failed.code ?? null } },
    ]);
    assert.deepEqual(fs.readdirSync(directory).filter(name => name.includes('.tmp')), [], 'no temp file left');

    // Restore the newest copy with its authority file to a fresh path and boot it.
    const newest = names[names.length - 1];
    const restoredPath = path.join(root, 'restored', 'auth.db');
    fs.mkdirSync(path.dirname(restoredPath), { mode: 0o700 });
    await copyFile(path.join(directory, newest), restoredPath);
    await copyFile(path.join(directory, newest.replace(/\.sqlite$/, '.connector-runtime-authority.json')),
      `${restoredPath}.connector-runtime-authority.json`);
    fs.chmodSync(restoredPath, 0o600);
    fs.chmodSync(`${restoredPath}.connector-runtime-authority.json`, 0o600);
    closeConnection();
    process.env.DATABASE_PATH = restoredPath;
    await initializeDatabase();
    stopReconcileScheduler();
    const restored = getConnection().prepare('SELECT value FROM app_config WHERE key = ?').get(PROOF_KEY) as
      { value: string } | undefined;
    assert.equal(restored?.value, 'committed-in-wal', 'the uncheckpointed row survived backup and restore');
  } finally {
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test('the backup worker ships in the server build (tsc input, not excluded)', async () => {
  const ts = (await import('typescript')).default;
  const configPath = path.resolve('server/tsconfig.json');
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined,
  });
  const files = new Set(parsed?.fileNames.map(name => path.resolve(name)));
  assert.ok(files.has(path.resolve('server/modules/database/sqlite-backup.worker.ts')),
    'sqlite-backup.worker.ts is compiled into dist-server');
});
