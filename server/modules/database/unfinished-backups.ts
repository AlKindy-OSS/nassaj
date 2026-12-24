/**
 * Leftovers of a pre-migration snapshot that was killed before it was verified (T-2260).
 *
 * A snapshot is written as `<name>.sqlite.partial` and takes its final name only once verified, so
 * only `.partial` files are ever deleted here. Releases before that wrote `<name>.sqlite` directly.
 * Such a file cannot be told from a verified copy for certain: a later writer can leave the same
 * journal beside a good one. It is therefore only left uncounted, never deleted.
 */
import fs from 'node:fs';
import path from 'node:path';

import { assertSecureBackupFile } from '@/modules/database/sqlite-backup-core.js';

export const PARTIAL_BACKUP_SUFFIX = '.partial';
const JOURNAL_SUFFIX = '-journal';
const PARTIAL_NAME = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-(\d+)-\d+-[0-9a-f]{16}-pre-[a-z-]+\.sqlite\.partial$/;
/** SQLite file format §3: the database size in pages before the write, big-endian. */
const JOURNAL_INITIAL_PAGES_OFFSET = 16;

/** True when the journal says its write started on an empty file, as VACUUM INTO does. */
const journalBeganEmpty = (journal: string): boolean => {
  const header = Buffer.alloc(JOURNAL_INITIAL_PAGES_OFFSET + 4);
  const descriptor = fs.openSync(journal, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    return fs.readSync(descriptor, header, 0, header.length, 0) === header.length
      && header.readUInt32BE(JOURNAL_INITIAL_PAGES_OFFSET) === 0;
  } finally {
    fs.closeSync(descriptor);
  }
};

/**
 * True when an old-style `.sqlite` copy looks unfinished: it must not take one of the kept places.
 * A hint for counting only, never a reason to delete. False when it cannot be read.
 */
export const looksUnfinished = (file: string): boolean => {
  try {
    if (fs.lstatSync(file).size === 0) return true;
    const journal = `${file}${JOURNAL_SUFFIX}`;
    return fs.lstatSync(journal, { throwIfNoEntry: false }) !== undefined && journalBeganEmpty(journal);
  } catch {
    return false;
  }
};

/** True while the process that named this snapshot may still be writing it. */
const writerMayBeAlive = (file: string): boolean => {
  const [, day, hour, minute, second, milli, writer] = PARTIAL_NAME.exec(path.basename(file)) ?? [];
  const pid = Number(writer);
  if (pid === process.pid) {
    // A container restarts with the same pid: only a snapshot named since this start is ours.
    return Date.parse(`${day}T${hour}:${minute}:${second}.${milli}Z`) >= Date.now() - process.uptime() * 1000;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code !== 'ESRCH';
  }
};

/** Our own regular, single-link, owner-only files; anything else is left for a person to look at. */
const isOurFile = (file: string, directory: string, expectedUid: number): boolean => {
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return true;
    assertSecureBackupFile(file, directory, expectedUid, 'unfinished_backup');
    return true;
  } catch {
    return false;
  }
};

/** Deletes the `.partial` snapshots in `directory` whose writer is gone, each with its journal. */
export const removeUnfinishedBackups = (directory: string, expectedUid: number): void => {
  const names = new Set(fs.readdirSync(directory)
    .map((name) => (name.endsWith(JOURNAL_SUFFIX) ? name.slice(0, -JOURNAL_SUFFIX.length) : name))
    .filter((name) => PARTIAL_NAME.test(name)));
  for (const name of names) {
    const file = path.join(directory, name);
    const parts = [file, `${file}${JOURNAL_SUFFIX}`];
    if (!parts.every((part) => isOurFile(part, directory, expectedUid)) || writerMayBeAlive(file)) continue;
    for (const part of parts) fs.rmSync(part, { force: true });
    console.warn('Removed an unfinished pre-migration snapshot', { file });
  }
};
