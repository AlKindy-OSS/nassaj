/**
 * ADR-268 S4 test support: builds `opencode.db` files from the store captured by
 * `capture-store-fixture.ts` (real OpenCode 1.19.6 then 2.6.4 on the same database).
 *  - `writeMigratedStore`: the database as gen 2 left it (`session_v2` present; the legacy
 *    tables frozen at the crossing).
 *  - `writeLegacyStore`: the same database without the gen-2 tables, i.e. what gen 1 wrote.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DUMP = path.join(HERE, '..', '__fixtures__', 'opencode-2.6.4', 'store-migrated.sql');

/** Session ids in the captured store. */
export const STORE_FIXTURE = Object.freeze({
  /** Written by gen 1 (bash call, task subagent, a second turn), resumed once on gen 2. */
  migrated: 'ses_fixture0000000000000000009',
  migratedChild: 'ses_fixture0000000000000000008',
  /** Written by gen 2 (shell call, subagent), resumed once. */
  fresh: 'ses_fixture0000000000000000007',
  freshChild: 'ses_fixture0000000000000000006',
  /** The directory every captured session ran in. */
  directory: '/scratch/work',
});

function writeStore(dbPath: string, dropGen2: boolean): string {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.rmSync(dbPath, { force: true });
  const db = new Database(dbPath);
  try {
    db.pragma('foreign_keys = OFF');
    db.exec(fs.readFileSync(DUMP, 'utf8'));
    if (dropGen2) db.exec('DROP TABLE session_part; DROP TABLE session_message; DROP TABLE session_v2;');
  } finally {
    db.close();
  }
  return dbPath;
}

/** The captured database as gen 2 left it. */
export const writeMigratedStore = (dbPath: string): string => writeStore(dbPath, false);

/** The captured database without the gen-2 tables (gen 1's own rows). */
export const writeLegacyStore = (dbPath: string): string => writeStore(dbPath, true);
