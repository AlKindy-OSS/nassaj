/**
 * ADR-266 backup worker: runs the two blocking SQLite steps of a scheduled
 * backup off the server's event loop.
 *
 *  - `copy`:   pre-create `target` empty with O_EXCL 0600, open the source
 *              read-only with a small page cache and `VACUUM INTO` it. VACUUM
 *              INTO reads through SQLite, so commits still in the `-wal` file
 *              are included. Then fchmod 0600 and fsync.
 *  - `verify`: integrity_check on a read-only open, plus a non-empty schema.
 *
 * No `process.umask` here: it throws inside worker threads; the empty 0600
 * file is what keeps the copy private (SQLite reuses an empty target file).
 */
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

import BetterSqlite3 from 'better-sqlite3';

import { verifySqliteIntegrity } from './sqlite-backup-core.js';

type Task = { kind: 'copy'; source: string; target: string } | { kind: 'verify'; target: string };

const BACKUP_CACHE_KIB = 2048;

const copy = (source: string, target: string): { bytes: number } => {
  const created = fs.openSync(target, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  fs.closeSync(created);
  const database = new BetterSqlite3(source, { readonly: true, fileMustExist: true });
  try {
    database.pragma(`cache_size = -${BACKUP_CACHE_KIB}`);
    database.prepare('VACUUM INTO ?').run(target);
  } finally {
    database.close();
  }
  const descriptor = fs.openSync(target, 'r+');
  try {
    fs.fchmodSync(descriptor, 0o600);
    fs.fsyncSync(descriptor);
    return { bytes: fs.fstatSync(descriptor).size };
  } finally {
    fs.closeSync(descriptor);
  }
};

const verify = (target: string): { ok: boolean } => {
  if (!verifySqliteIntegrity(target)) return { ok: false };
  const database = new BetterSqlite3(target, { readonly: true, fileMustExist: true });
  try {
    const row = database.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'").get() as { n: number };
    return { ok: row.n > 0 };
  } finally {
    database.close();
  }
};

const run = (task: Task): unknown => (task.kind === 'copy' ? copy(task.source, task.target) : verify(task.target));

try {
  parentPort?.postMessage({ ok: true, result: run(workerData as Task) });
} catch (error) {
  const code = (error as NodeJS.ErrnoException)?.code;
  parentPort?.postMessage({ ok: false, error: typeof code === 'string' ? code : 'worker_task_failed' });
}
