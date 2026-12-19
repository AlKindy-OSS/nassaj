/**
 * Store backup through the SQLite online backup API (ADR-268 §6, the OpenCode 2 crossing).
 *
 * The ordinary update copies a database with its `-wal` and `-shm` as one set. The crossing
 * snapshot is the pre-migration state of every member's store and must open on its own after
 * a restore, so each database is written by SQLite itself (`backup`): one self-contained file
 * with the WAL content folded in. SQLite never opens the live file: even a read-only open of a
 * WAL database creates `-wal`/`-shm` beside it (measured), so the set is first copied into a
 * private staging dir and the backup reads that copy. The set's `-wal`/`-shm` are recorded
 * absent, so a restore moves any live sidecar aside instead of pairing it with the restored file. Other
 * files of a set (the member's `auth.json`) are plain verified copies.
 *
 * The record has the shape `restoreStores` reads (store-backup.ts): restore, journal and boot
 * reconcile are shared with every other harness. `preFingerprint` is the LIVE fingerprint,
 * re-read after the backup: a store written meanwhile is STORE_IN_USE.
 */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { copyFileHashed, fsyncPath, hashFile } from './durable-fs.js';
import { snapshotError } from './errors.js';
import type { StoreBackupRecord, StoreSet, StoreSetMember } from './manifest.js';
import { assertNoStoreHolders } from './open-handles.js';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from './paths.js';
import { storeCheckPaths, storesFingerprint, type StoreCoverage } from './store-backup.js';

/** Store kinds whose sets are SQLite databases (the rest are copied). */
const SQLITE_STORE_IDS: ReadonlySet<string> = new Set(['codex', 'opencode']);

/** Writes the staged copy of `set` to `dest` with the SQLite online backup API. */
async function sqliteBackup(set: StoreSet, staging: string, dest: string): Promise<{ sha256: string; size: number }> {
  ensurePrivateDir(staging);
  for (const m of set.members.filter((x) => x.present)) {
    copyFileHashed(path.join(set.dir, set.base + m.suffix), path.join(staging, set.base + m.suffix));
  }
  const db = new Database(path.join(staging, set.base), { fileMustExist: true });
  try {
    await db.backup(dest);
  } finally {
    db.close();
    fs.rmSync(staging, { recursive: true, force: true });
  }
  fs.chmodSync(dest, PRIVATE_FILE_MODE);
  fsyncPath(dest);
  return hashFile(dest);
}

/** One database set: the main file through the backup API, sidecars recorded absent. */
async function backupDatabaseSet(set: StoreSet, dest: string): Promise<StoreSetMember[]> {
  const backupRel = path.join('stores', set.id, set.base);
  const staging = path.join(dest, 'stores', `${set.id}.staging`);
  const res = await sqliteBackup(set, staging, path.join(dest, backupRel));
  return set.members.map((m) => (m.suffix === ''
    ? { ...m, present: true, size: res.size, sha256: res.sha256, backupRel }
    : { ...m, present: false, size: 0, sha256: null, backupRel: null }));
}

/** Any other set: every present member copied and verified. */
function copySet(set: StoreSet, dest: string): StoreSetMember[] {
  return set.members.map((m) => {
    if (!m.present) return { ...m };
    const src = path.join(set.dir, set.base + m.suffix);
    const backupRel = path.join('stores', set.id, set.base + m.suffix);
    const res = copyFileHashed(src, path.join(dest, backupRel));
    if (fs.lstatSync(src).size !== res.size) throw snapshotError('STORE_IN_USE');
    return { ...m, size: res.size, sha256: res.sha256, backupRel };
  });
}

/**
 * Backs up every set of `cov` into `<dest>/stores/<setId>/` after proving no process holds a
 * store; databases go through the SQLite backup API.
 */
export async function backupStoresWithSqliteApi(
  cov: StoreCoverage,
  dest: string,
  assertNoHolders: (paths: string[]) => void = assertNoStoreHolders,
): Promise<StoreBackupRecord> {
  assertNoHolders(storeCheckPaths(cov));
  const live = storesFingerprint(cov.coverage);
  const sets: StoreSet[] = [];
  let totalBytes = 0;
  for (const set of cov.sets) {
    ensurePrivateDir(path.join(dest, 'stores', set.id));
    const members = SQLITE_STORE_IDS.has(set.storeId) ? await backupDatabaseSet(set, dest) : copySet(set, dest);
    fsyncPath(path.join(dest, 'stores', set.id));
    totalBytes += members.reduce((sum, m) => sum + (m.present ? m.size : 0), 0);
    sets.push({ ...set, members });
  }
  if (storesFingerprint(cov.coverage) !== live) throw snapshotError('STORE_IN_USE');
  return { coverage: cov.coverage, sets, preFingerprint: live, postFingerprint: null, totalBytes };
}
