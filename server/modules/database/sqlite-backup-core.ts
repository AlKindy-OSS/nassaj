/**
 * Shared, side-effect-free helpers for owner-only SQLite snapshot files.
 *
 * Used by the pre-migration snapshot (migrations.ts) and by the scheduled
 * backup (ADR-266). Nothing here touches `process.umask`, so every helper is
 * safe inside a worker thread, where `process.umask()` throws.
 *
 * Every assertion raises `<prefix>_<reason>` so each caller keeps its own
 * stable error vocabulary (e.g. `migration_backup_directory_insecure`).
 */
import fs from 'node:fs';
import path from 'node:path';

import BetterSqlite3 from 'better-sqlite3';

/** fsync a file or directory by path. */
export const fsyncPath = (target: string): void => {
  const descriptor = fs.openSync(target, 'r');
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
};

/** True when `PRAGMA integrity_check` on a read-only open of `target` says ok. */
export const verifySqliteIntegrity = (target: string): boolean => {
  const snapshot = new BetterSqlite3(target, { readonly: true, fileMustExist: true });
  try {
    return String(snapshot.pragma('integrity_check', { simple: true })) === 'ok';
  } finally {
    snapshot.close();
  }
};

/** Throws `<prefix>_path_outside_root` unless `target` lies inside `root`. */
export const assertContainedPath = (root: string, target: string, prefix: string): void => {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${prefix}_path_outside_root`);
  }
};

/**
 * Throws unless `directory` is a real (non-symlink) 0700 directory owned by
 * `expectedUid`, resolved inside `parent`.
 */
export const assertSecureBackupDirectory = (
  directory: string, parent: string, expectedUid: number, prefix: string,
): void => {
  const stat = fs.lstatSync(directory);
  if (
    stat.isSymbolicLink()
    || !stat.isDirectory()
    || stat.uid !== expectedUid
    || (stat.mode & 0o777) !== 0o700
    || stat.nlink < 2
  ) {
    throw new Error(`${prefix}_directory_insecure`);
  }
  const resolved = fs.realpathSync(directory);
  assertContainedPath(parent, resolved, prefix);
  if (resolved !== directory) throw new Error(`${prefix}_directory_changed`);
};

/**
 * Throws unless `target` is a single-link, non-symlink 0600 regular file owned
 * by `expectedUid`, resolved inside `directory`.
 */
export const assertSecureBackupFile = (
  target: string, directory: string, expectedUid: number, prefix: string,
): void => {
  const stat = fs.lstatSync(target);
  if (
    stat.isSymbolicLink()
    || !stat.isFile()
    || stat.uid !== expectedUid
    || stat.nlink !== 1
    || (stat.mode & 0o777) !== 0o600
  ) {
    throw new Error(`${prefix}_file_insecure`);
  }
  const resolved = fs.realpathSync(target);
  assertContainedPath(directory, resolved, prefix);
  if (resolved !== target) throw new Error(`${prefix}_file_changed`);
};

/** The effective uid of this process, or a thrown `<prefix>_owner_unavailable`. */
export const currentOwnerUid = (prefix: string): number => {
  const uid = process.geteuid?.() ?? process.getuid?.();
  if (typeof uid !== 'number' || !Number.isInteger(uid)) throw new Error(`${prefix}_owner_unavailable`);
  return uid;
};
