/**
 * Store backup through the SQLite online backup API (ADR-268 §6, ADR-275 §3 step 10; the
 * OpenCode 2 crossing).
 *
 * The crossing snapshot is the pre-migration state of every member's store and must open on its
 * own after a restore, so SQLite itself writes each database: one self-contained, consistent file
 * with the WAL content folded in, even while another process writes. The database in use is opened
 * read-only and copied in one step; a write that comes later stays in the live store and stops
 * nothing. (Opening a WAL database may leave empty `-wal`/`-shm` files beside it; they are
 * harmless.) The set's `-wal`/`-shm` are recorded absent, so a restore moves any live sidecar
 * aside instead of pairing it with the restored file. Other files of a set (the member's
 * `auth.json`) are plain copies.
 *
 * The record has the shape `restoreStores` reads (store-backup.ts): restore, journal and boot
 * reconcile are shared with the snapshots of older versions.
 */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { copyFileHashed, fsyncPath, hashFile, sha256Text } from './durable-fs.js';
import { snapshotError } from './errors.js';
import type { StoreBackupRecord, StoreSet, StoreSetMember } from './manifest.js';
import { assertNoStoreHolders } from './open-handles.js';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from './paths.js';
import { CODEX_STORE, OPENCODE_STORE, storeCheckPaths, type StoreCoverage } from './store-backup.js';

/** Store kinds whose sets are SQLite databases (the rest are copied). */
const SQLITE_STORE_IDS: ReadonlySet<string> = new Set([CODEX_STORE.id, OPENCODE_STORE.id]);
/** better-sqlite3 copies 100 pages per turn by default; its page count is a signed 32-bit integer. */
const ALL_PAGES = 0x7fffffff;
/** A locked rollback-journal database makes no progress: give up instead of retrying for ever. */
const LOCK_WAIT_MS = 1_000;
const MAX_STEPS = 5;

/** Writes the in-use database `file` to `dest` with the SQLite online backup API. */
async function sqliteBackup(file: string, dest: string): Promise<{ sha256: string; size: number }> {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: LOCK_WAIT_MS });
  let steps = 0;
  const progress = (): number => {
    steps += 1;
    if (steps > MAX_STEPS) throw snapshotError('STORE_IN_USE');
    return ALL_PAGES;
  };
  try {
    // A database locked from the start "finishes" with zero pages and no file: never a backup.
    if ((await db.backup(dest, { progress })).totalPages === 0) throw snapshotError('STORE_IN_USE');
  } finally {
    db.close();
  }
  fs.chmodSync(dest, PRIVATE_FILE_MODE);
  fsyncPath(dest);
  return hashFile(dest);
}

/**
 * SQLite's WAL carries uncheckpointed writes. Opening a reader can create an empty WAL
 * and rebuild shared memory, neither of which changes the durable content.
 */
export function sqliteSourceIdentity(file: string): string {
  const main = fs.lstatSync(file, { bigint: true });
  const wal = fs.lstatSync(file + '-wal', { bigint: true, throwIfNoEntry: false });
  if (!main.isFile() || (wal && !wal.isFile())) throw snapshotError('SNAPSHOT_UNSAFE_ENTRY');
  const identity = (s: fs.BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  return sha256Text([identity(main), wal && wal.size > 0n ? identity(wal) : ''].join('|'));
}

/** One database set: the main file through the backup API, sidecars recorded absent. */
async function backupDatabaseSet(set: StoreSet, dest: string): Promise<StoreSetMember[]> {
  const backupRel = path.join('stores', set.id, set.base);
  const live = path.join(set.dir, set.base);
  const copy = path.join(dest, backupRel);
  // A file SQLite created but never wrote has no page to back up.
  const res = fs.statSync(live).size === 0 ? copyFileHashed(live, copy) : await sqliteBackup(live, copy);
  return set.members.map((m) => (m.suffix === ''
    ? { ...m, present: true, size: res.size, sha256: res.sha256, backupRel }
    : { ...m, present: false, size: 0, sha256: null, backupRel: null }));
}

/** Any other set: every present member copied with its digest. */
function copySet(set: StoreSet, dest: string): StoreSetMember[] {
  return set.members.map((m) => {
    if (!m.present) return { ...m };
    const backupRel = path.join('stores', set.id, set.base + m.suffix);
    const res = copyFileHashed(path.join(set.dir, set.base + m.suffix), path.join(dest, backupRel));
    return { ...m, size: res.size, sha256: res.sha256, backupRel };
  });
}

/**
 * Backs up every set of `cov` into `<dest>/stores/<setId>/` unless a process is seen holding a
 * store; databases go through the SQLite backup API.
 */
export async function backupStoresWithSqliteApi(
  cov: StoreCoverage,
  dest: string,
  assertNoHolders: (paths: string[]) => void = assertNoStoreHolders,
): Promise<StoreBackupRecord> {
  assertNoHolders(storeCheckPaths(cov));
  const sets: StoreSet[] = [];
  let totalBytes = 0;
  for (const set of cov.sets) {
    ensurePrivateDir(path.join(dest, 'stores', set.id));
    const sourceIdentity = set.storeId === OPENCODE_STORE.id ? sqliteSourceIdentity(path.join(set.dir, set.base)) : undefined;
    const members = SQLITE_STORE_IDS.has(set.storeId) ? await backupDatabaseSet(set, dest) : copySet(set, dest);
    fsyncPath(path.join(dest, 'stores', set.id));
    totalBytes += members.reduce((sum, m) => sum + (m.present ? m.size : 0), 0);
    sets.push({ ...set, members, ...(sourceIdentity ? { sourceIdentity } : {}) });
  }
  return { coverage: cov.coverage, sets, preFingerprint: '', postFingerprint: null, totalBytes };
}
