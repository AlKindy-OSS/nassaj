/** ADR-266 unit cases for one scheduled backup: writes during the copy, disk, lock, destination. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { listScheduledBackups, runScheduledBackup } from '@/modules/database/scheduled-backup.js';

const NOW = Date.parse('2026-12-19T03:00:00.000Z');
const quiet = { log: () => undefined, warn: () => undefined };

/** A WAL database with `rows` rows in /var/tmp (the backup refuses tmpfs). */
async function withDatabase(rows: number, run: (databasePath: string, db: Database.Database) => Promise<void>) {
  const root = await mkdtemp('/var/tmp/nassaj-b855-unit-');
  const databasePath = path.join(root, 'auth.db');
  const db = new Database(databasePath);
  try {
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body BLOB)');
    const insert = db.prepare('INSERT INTO t(body) VALUES (?)');
    db.transaction(() => { for (let index = 0; index < rows; index += 1) insert.run(Buffer.alloc(512, index % 251)); })();
    await run(databasePath, db);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
}

const backupDirectory = (databasePath: string) => path.join(path.dirname(databasePath), 'scheduled-backups');

test('writes keep landing while the worker copies, and the copy is consistent', async () => {
  await withDatabase(40_000, async (databasePath, db) => {
    const insert = db.prepare('INSERT INTO t(body) VALUES (?)');
    let writes = 0;
    const writer = setInterval(() => { insert.run(Buffer.from('during')); writes += 1; }, 1);
    let outcome;
    try {
      outcome = await runScheduledBackup({ databasePath, nowMs: NOW, logger: quiet });
    } finally {
      clearInterval(writer);
    }
    assert.equal(outcome.status, 'ok', JSON.stringify(outcome));
    assert.ok(writes > 0, 'the event loop was not blocked by the copy');
    const copy = new Database(path.join(backupDirectory(databasePath), outcome.file!), { readonly: true });
    try {
      assert.equal(copy.pragma('integrity_check', { simple: true }), 'ok');
      const count = (copy.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n;
      assert.ok(count >= 40_000);
    } finally {
      copy.close();
    }
  });
});

test('low disk: insufficient_disk, no copy written', async () => {
  await withDatabase(10, async (databasePath) => {
    const statfs = () => ({ type: 0xef53, bavail: 1, bsize: 4096 });
    const outcome = await runScheduledBackup({ databasePath, nowMs: NOW, statfs, logger: quiet });
    assert.deepEqual(outcome, { status: 'insufficient_disk', code: 'insufficient_disk' });
    assert.deepEqual(listScheduledBackups(backupDirectory(databasePath)), []);
  });
});

test('tmpfs destination is refused as a failure', async () => {
  await withDatabase(10, async (databasePath) => {
    const statfs = () => ({ type: 0x01021994, bavail: 1e9, bsize: 4096 });
    const outcome = await runScheduledBackup({ databasePath, nowMs: NOW, statfs, logger: quiet });
    assert.deepEqual(outcome, { status: 'failed', code: 'tmpfs' });
  });
});

test('lock: a live fresh holder skips; a dead or too-old holder is taken over', async () => {
  await withDatabase(10, async (databasePath) => {
    const directory = backupDirectory(databasePath);
    fs.mkdirSync(directory, { mode: 0o700 });
    const lock = path.join(directory, '.backup.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: 4242, startedAtMs: NOW - 60_000 }), { mode: 0o600 });

    const held = await runScheduledBackup({ databasePath, nowMs: NOW, isPidAlive: () => true, logger: quiet });
    assert.deepEqual(held, { status: 'skipped', code: 'locked' });
    assert.ok(fs.existsSync(lock), 'a live holder keeps its lock');

    const dead = await runScheduledBackup({ databasePath, nowMs: NOW, isPidAlive: () => false, logger: quiet });
    assert.equal(dead.status, 'ok');
    assert.equal(fs.existsSync(lock), false, 'the lock is released after the run');

    fs.writeFileSync(lock, JSON.stringify({ pid: 4242, startedAtMs: NOW - 3 * 60 * 60 * 1000 }), { mode: 0o600 });
    const old = await runScheduledBackup({ databasePath, nowMs: NOW + 1000, isPidAlive: () => true, logger: quiet });
    assert.equal(old.status, 'ok', 'a lock older than the limit is taken over');
    assert.equal(listScheduledBackups(directory).length, 2);
  });
});

test('symlinked destination is refused and nothing is written through it', async () => {
  await withDatabase(10, async (databasePath) => {
    const elsewhere = path.join(path.dirname(databasePath), 'elsewhere');
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    fs.symlinkSync(elsewhere, backupDirectory(databasePath));
    const outcome = await runScheduledBackup({ databasePath, nowMs: NOW, logger: quiet });
    assert.deepEqual(outcome, { status: 'failed', code: 'directory_insecure' });
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });
});

test('a directory owned by another uid is refused', async () => {
  await withDatabase(10, async (databasePath) => {
    const foreignUid = (process.getuid?.() ?? 0) + 1;
    const outcome = await runScheduledBackup({ databasePath, nowMs: NOW, expectedUid: foreignUid, logger: quiet });
    assert.deepEqual(outcome, { status: 'failed', code: 'directory_insecure' });
  });
});

test('a group-readable existing directory is refused (mode must be 0700)', async () => {
  await withDatabase(10, async (databasePath) => {
    fs.mkdirSync(backupDirectory(databasePath), { mode: 0o750 });
    fs.chmodSync(backupDirectory(databasePath), 0o750);
    const outcome = await runScheduledBackup({ databasePath, nowMs: NOW, logger: quiet });
    assert.deepEqual(outcome, { status: 'failed', code: 'directory_insecure' });
  });
});

test('orphan .tmp copies from a killed run are removed; unrelated files stay', async () => {
  await withDatabase(10, async (databasePath) => {
    const directory = backupDirectory(databasePath);
    fs.mkdirSync(directory, { mode: 0o700 });
    const orphans = ['db-20261201T000000.000Z.sqlite.tmp',
      'db-20261201T000000.000Z.connector-runtime-authority.json.tmp',
      'db-20261201T000000.000Z.fence-lifts.jsonl.tmp'];
    for (const name of orphans) fs.writeFileSync(path.join(directory, name), 'partial', { mode: 0o600 });
    const unrelated = ['notes.tmp', 'db-latest.sqlite.tmp', 'keep.txt'];
    for (const name of unrelated) fs.writeFileSync(path.join(directory, name), 'x', { mode: 0o600 });
    const loose = 'db-20261202T000000.000Z.sqlite.tmp';
    fs.writeFileSync(path.join(directory, loose), 'x', { mode: 0o644 });
    fs.chmodSync(path.join(directory, loose), 0o644);

    const outcome = await runScheduledBackup({ databasePath, nowMs: NOW, logger: quiet });
    assert.equal(outcome.status, 'ok');
    const left = fs.readdirSync(directory);
    for (const name of orphans) assert.ok(!left.includes(name), `${name} removed`);
    for (const name of [...unrelated, loose]) assert.ok(left.includes(name), `${name} untouched`);
  });
});

test('a worker crash during the copy leaves no file behind', async () => {
  await withDatabase(10, async (databasePath) => {
    const runTask = async () => { throw new Error('db_backup_worker_crashed'); };
    const outcome = await runScheduledBackup({ databasePath, nowMs: NOW, runTask, logger: quiet });
    assert.deepEqual(outcome, { status: 'failed', code: 'worker_crashed' });
    assert.deepEqual(fs.readdirSync(backupDirectory(databasePath)), []);
  });
});
