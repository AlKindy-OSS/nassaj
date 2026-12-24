/**
 * ADR-266 (B-855): one scheduled backup of the application database.
 *
 * Layout, beside the database file:
 *   scheduled-backups/                        0700, owned by this uid, not a symlink
 *     db-<UTC>.sqlite                         0600, VACUUM INTO copy, verified
 *     db-<UTC>.connector-runtime-authority.json   paired copy (needed to boot it)
 *     db-<UTC>.fence-lifts.jsonl              best-effort paired copy
 *     .backup.lock                            pid + start time, O_EXCL
 *
 * The blocking SQLite work runs in `sqlite-backup.worker.ts`. A copy becomes
 * visible (renamed to its final name) only after integrity_check passes, and
 * older copies are pruned only after that, so the newest good copy is never
 * lost to a failed attempt. Nothing here throws to the caller: every failure
 * is an outcome with a short code.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import {
  assertSecureBackupDirectory,
  assertSecureBackupFile,
  currentOwnerUid,
} from '@/modules/database/sqlite-backup-core.js';
import { fsyncPath } from '@/platform/owner-only.js';

import { assertSnapshotStorage } from '../../../scripts/lib/source-update-database-snapshot.mjs';

export const SCHEDULED_BACKUP_DIR_NAME = 'scheduled-backups';
export const SCHEDULED_BACKUP_RETENTION = 7;
export const SCHEDULED_BACKUP_LOCK_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const ERROR_PREFIX = 'db_backup';
const LOCK_NAME = '.backup.lock';
const BACKUP_NAME = /^db-(\d{8}T\d{6}\.\d{3}Z)\.sqlite$/;
const PAIRED_SUFFIXES = ['.connector-runtime-authority.json', '.fence-lifts.jsonl'] as const;
const ORPHAN_TEMP_NAME = /^db-\d{8}T\d{6}\.\d{3}Z\.(?:sqlite|connector-runtime-authority\.json|fence-lifts\.jsonl)\.tmp$/;
const WORKER_HEAP_MB = 64;

export type BackupWorkerTask = { kind: 'copy'; source: string; target: string } | { kind: 'verify'; target: string };
export type BackupOutcome = {
  status: 'ok' | 'failed' | 'insufficient_disk' | 'skipped';
  code?: string;
  file?: string;
  bytes?: number;
};
export type ScheduledBackupEntry = { name: string; takenAtMs: number; bytes: number };
type StatFs = (target: string) => { type: number | bigint; bavail: number | bigint; bsize: number | bigint };

export type RunScheduledBackupOptions = {
  databasePath: string;
  nowMs: number;
  runTask?: (task: BackupWorkerTask) => Promise<unknown>;
  statfs?: StatFs;
  expectedUid?: number;
  isPidAlive?: (pid: number) => boolean;
  lockMaxAgeMs?: number;
  logger?: Pick<Console, 'log' | 'warn'>;
};

/** `<real db dir>/scheduled-backups`. */
export const scheduledBackupDirectory = (databasePath: string): string =>
  path.join(fs.realpathSync(path.dirname(path.resolve(databasePath))), SCHEDULED_BACKUP_DIR_NAME);

const stampOf = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, '');
const parseStamp = (stamp: string): number =>
  Date.parse(stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/, '$1-$2-$3T$4:$5:$6'));

/** Backups in `directory` (regular files with the canonical name), oldest first. Never throws. */
export const listScheduledBackups = (directory: string): ScheduledBackupEntry[] => {
  let names: string[];
  try { names = fs.readdirSync(directory); } catch { return []; }
  const entries: ScheduledBackupEntry[] = [];
  for (const name of names) {
    const match = BACKUP_NAME.exec(name);
    if (!match) continue;
    try {
      const stat = fs.lstatSync(path.join(directory, name));
      const takenAtMs = parseStamp(match[1]);
      if (stat.isFile() && Number.isFinite(takenAtMs)) entries.push({ name, takenAtMs, bytes: stat.size });
    } catch { /* vanished between readdir and lstat */ }
  }
  return entries.sort((left, right) => left.takenAtMs - right.takenAtMs);
};

/**
 * The worker module next to this file: `.js` in dist-server, `.ts` under tsx.
 */
const workerUrl = (): URL => {
  const compiled = new URL('./sqlite-backup.worker.js', import.meta.url);
  return fs.existsSync(fileURLToPath(compiled)) ? compiled : new URL('./sqlite-backup.worker.ts', import.meta.url);
};

const LOADER_FLAGS = new Set(['--import', '--require', '-r', '--loader', '--experimental-loader']);

/** Only module-loader flags (e.g. `--import tsx`) pass to the worker; process-wide flags are rejected there. */
const workerExecArgv = (execArgv: string[]): string[] => {
  const kept: string[] = [];
  for (let index = 0; index < execArgv.length; index += 1) {
    const flag = execArgv[index];
    if (LOADER_FLAGS.has(flag) && index + 1 < execArgv.length) kept.push(flag, execArgv[(index += 1)]);
    else if (LOADER_FLAGS.has(flag.split('=')[0])) kept.push(flag);
  }
  return kept;
};

/** Runs one task in a fresh, heap-capped worker thread. Rejects with an Error carrying a code. */
export const runBackupWorkerTask = (task: BackupWorkerTask): Promise<unknown> => new Promise((resolve, reject) => {
  const worker = new Worker(workerUrl(), {
    workerData: task,
    execArgv: workerExecArgv(process.execArgv),
    resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
  });
  let settled = false;
  worker.once('message', (message: { ok: boolean; result?: unknown; error?: string }) => {
    settled = true;
    if (message.ok) resolve(message.result);
    else reject(new Error(`${ERROR_PREFIX}_worker_${message.error ?? 'failed'}`));
  });
  worker.once('error', () => { if (!settled) { settled = true; reject(new Error(`${ERROR_PREFIX}_worker_crashed`)); } });
  worker.once('exit', () => { if (!settled) { settled = true; reject(new Error(`${ERROR_PREFIX}_worker_exited`)); } });
});

const defaultPidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Takes the O_EXCL lock, replacing it when its owner is dead or it is older
 * than `maxAgeMs`. Returns the release function, or null when held.
 */
const acquireLock = (directory: string, nowMs: number, isPidAlive: (pid: number) => boolean,
  maxAgeMs: number): (() => void) | null => {
  const lockPath = path.join(directory, LOCK_NAME);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const descriptor = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAtMs: nowMs })); }
      finally { fs.closeSync(descriptor); }
      return () => { fs.rmSync(lockPath, { force: true }); };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let holder: { pid?: unknown; startedAtMs?: unknown } = {};
    try { holder = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { /* unreadable = stale */ }
    const live = Number.isInteger(holder.pid) && isPidAlive(holder.pid as number);
    const fresh = typeof holder.startedAtMs === 'number' && nowMs - holder.startedAtMs < maxAgeMs;
    if (live && fresh) return null;
    fs.rmSync(lockPath, { force: true });
  }
  return null;
};

/** Creates (0700) or validates the backup directory. */
const prepareDirectory = (databasePath: string, expectedUid: number): string => {
  const directory = scheduledBackupDirectory(databasePath);
  try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  assertSecureBackupDirectory(directory, path.dirname(directory), expectedUid, ERROR_PREFIX);
  return directory;
};

/** Copies a small sidecar to `target` through an O_EXCL 0600 temp file, fsync and rename. */
const copyPrivateFile = (source: string, target: string): void => {
  const temporary = `${target}.tmp`;
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, fs.readFileSync(source));
    fs.fsyncSync(descriptor);
    fs.renameSync(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  } finally {
    fs.closeSync(descriptor);
  }
};

/** Pairs the connector authority (required when present) and fence-lift journal (best-effort). */
const copyPairedFiles = (databasePath: string, finalPath: string, logger: Pick<Console, 'warn'>): string[] => {
  const written: string[] = [];
  const base = finalPath.replace(/\.sqlite$/, '');
  const [authoritySuffix, fenceSuffix] = PAIRED_SUFFIXES;
  if (fs.existsSync(`${databasePath}${authoritySuffix}`)) {
    copyPrivateFile(`${databasePath}${authoritySuffix}`, `${base}${authoritySuffix}`);
    written.push(`${base}${authoritySuffix}`);
  }
  try {
    if (fs.existsSync(`${databasePath}${fenceSuffix}`)) {
      copyPrivateFile(`${databasePath}${fenceSuffix}`, `${base}${fenceSuffix}`);
      written.push(`${base}${fenceSuffix}`);
    }
  } catch (error) {
    fs.rmSync(`${base}${fenceSuffix}.tmp`, { force: true });
    logger.warn('[db-backup] fence-lift journal not copied', { code: codeOf(error) });
  }
  return written;
};

/** Deletes the oldest backups (and their pairs) beyond retention; skips anything not ours. */
const pruneBackups = (directory: string, expectedUid: number): void => {
  const entries = listScheduledBackups(directory);
  for (const entry of entries.slice(0, Math.max(0, entries.length - SCHEDULED_BACKUP_RETENTION))) {
    const target = path.join(directory, entry.name);
    try { assertSecureBackupFile(target, directory, expectedUid, ERROR_PREFIX); } catch { continue; }
    fs.unlinkSync(target);
    for (const suffix of PAIRED_SUFFIXES) {
      const pair = target.replace(/\.sqlite$/, suffix);
      if (fs.lstatSync(pair, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(pair);
    }
  }
  fsyncPath(directory);
};

/** Short, non-sensitive failure code from an error message. */
export const codeOf = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  const known = /^(?:db_backup|database_snapshot)_([a-z0-9_]+)$/.exec(message);
  if (known) return known[1];
  const errno = (error as NodeJS.ErrnoException)?.code;
  return typeof errno === 'string' ? errno.toLowerCase() : 'backup_failed';
};

/**
 * Under the lock no other run is writing, so a canonical `.tmp` name left here is
 * an orphan of a killed run. Removes only those that pass the owner-file check.
 */
const sweepOrphanTemps = (directory: string, expectedUid: number, logger: Pick<Console, 'warn'>): void => {
  for (const name of fs.readdirSync(directory)) {
    if (!ORPHAN_TEMP_NAME.test(name)) continue;
    const target = path.join(directory, name);
    try {
      assertSecureBackupFile(target, directory, expectedUid, ERROR_PREFIX);
      fs.unlinkSync(target);
    } catch (error) {
      logger.warn('[db-backup] orphan temp file left in place', { code: codeOf(error) });
    }
  }
};

const removeQuietly = (targets: string[]): void => {
  for (const target of targets) {
    try { fs.rmSync(target, { force: true }); } catch { /* best effort */ }
  }
};

/** Copy, verify, pair, publish and prune; `created` collects files to remove on failure. */
const copyVerifyPublish = async (options: RunScheduledBackupOptions, directory: string, expectedUid: number,
  created: string[]): Promise<BackupOutcome> => {
  const runTask = options.runTask ?? runBackupWorkerTask;
  const logger = options.logger ?? console;
  const finalPath = path.join(directory, `db-${stampOf(options.nowMs)}.sqlite`);
  if (fs.existsSync(finalPath)) throw new Error(`${ERROR_PREFIX}_target_exists`);
  const temporary = `${finalPath}.tmp`;
  created.push(temporary);
  await runTask({ kind: 'copy', source: path.resolve(options.databasePath), target: temporary });
  assertSecureBackupFile(temporary, directory, expectedUid, ERROR_PREFIX);
  const verified = await runTask({ kind: 'verify', target: temporary }).catch(() => ({ ok: false }));
  if (!(verified as { ok?: boolean })?.ok) throw new Error(`${ERROR_PREFIX}_verify_failed`);
  created.push(...copyPairedFiles(options.databasePath, finalPath, logger));
  fs.renameSync(temporary, finalPath);
  created.push(finalPath);
  fsyncPath(directory);
  const bytes = fs.statSync(finalPath).size;
  try { pruneBackups(directory, expectedUid); } catch (error) {
    logger.warn('[db-backup] prune failed; new copy kept', { code: codeOf(error) });
  }
  return { status: 'ok', file: path.basename(finalPath), bytes };
};

/**
 * Takes one verified backup now. Never throws; a failure removes only the files
 * this attempt created and prunes nothing.
 */
export const runScheduledBackup = async (options: RunScheduledBackupOptions): Promise<BackupOutcome> => {
  const created: string[] = [];
  let release: (() => void) | null = null;
  try {
    const expectedUid = options.expectedUid ?? currentOwnerUid(ERROR_PREFIX);
    const directory = prepareDirectory(options.databasePath, expectedUid);
    release = acquireLock(directory, options.nowMs, options.isPidAlive ?? defaultPidAlive,
      options.lockMaxAgeMs ?? SCHEDULED_BACKUP_LOCK_MAX_AGE_MS);
    if (!release) return { status: 'skipped', code: 'locked' };
    sweepOrphanTemps(directory, expectedUid, options.logger ?? console);
    try {
      assertSnapshotStorage({ databasePath: options.databasePath, destination: directory,
        ...(options.statfs ? { statfs: options.statfs } : {}) });
    } catch (error) {
      const code = codeOf(error);
      return { status: code === 'insufficient_disk' ? 'insufficient_disk' : 'failed', code };
    }
    const outcome = await copyVerifyPublish(options, directory, expectedUid, created);
    created.length = 0;
    return outcome;
  } catch (error) {
    removeQuietly(created);
    return { status: 'failed', code: codeOf(error) };
  } finally {
    try { release?.(); } catch { /* lock left for the stale-lock takeover */ }
  }
};
