/** ADR-269: select a read-only view from the on-disk schema alone. */
import fs from 'node:fs';

import Database from 'better-sqlite3';

import { OPENCODE_GEN1_STORE_RELATIONS } from './gen1/store-relations.js';
import { OPENCODE_GEN2_STORE_RELATIONS } from './gen2/store-relations.js';

/** Typed refusal: the member's store was migrated by a newer OpenCode than the one installed. */
export const OPENCODE_STORE_AHEAD_CODE = 'opencode_store_ahead_of_binary';

/** The table that marks a migrated (gen-2) store. */
const GEN2_MARKER_TABLE = 'session_v2';

/** How long a check waits for a locked store (the better-sqlite3 default). */
const DEFAULT_LOCK_WAIT_MS = 5_000;

/**
 * SQL relations in the gen-1 row shapes. Readers write `FROM ${relations.sessions} AS s`;
 * every column they select exists in both generations.
 *  - `sessions`: the legacy `session` columns (id, parent_id, project_id, directory, title,
 *    model, agent, tokens_*, time_created, time_updated, time_archived …).
 *  - `messages`: id, session_id, time_created, time_updated, data (JSON with `role`, and on
 *    assistant rows `modelID`, `providerID`, `tokens`, `cost`, `error`, `summary`).
 *  - `parts`: id, message_id, session_id, time_created, time_updated, data (JSON part).
 */
export interface OpenCodeStoreRelations {
  readonly sessions: string;
  readonly messages: string;
  readonly parts: string;
}

/** Which reader serves a database, or why none does. */
export type OpenCodeStoreGeneration =
  | { generation: 1 | 2; relations: OpenCodeStoreRelations; refusal: null }
  | { generation: null; relations: null; refusal: typeof OPENCODE_STORE_AHEAD_CODE };

const reader = (generation: 1 | 2): OpenCodeStoreGeneration => ({
  generation,
  relations: generation === 1 ? OPENCODE_GEN1_STORE_RELATIONS : OPENCODE_GEN2_STORE_RELATIONS,
  refusal: null,
});

const refused = (refusal: typeof OPENCODE_STORE_AHEAD_CODE): OpenCodeStoreGeneration =>
  ({ generation: null, relations: null, refusal });

/* Keep the second argument of the public open call for existing callers; it has no admission role. */
/** Select the newest known schema. Never fall back to a frozen table after migration. */
export function resolveOpenCodeStoreGeneration(
  _installedMajor: number | null, tables: ReadonlySet<string>,
): OpenCodeStoreGeneration {
  if ([...tables].some(name => /^session_v(?!2$)\d+$/u.test(name))) return refused(OPENCODE_STORE_AHEAD_CODE);
  if (tables.has(GEN2_MARKER_TABLE)) {
    return tables.has('session_message') && tables.has('session_part') ? reader(2) : refused(OPENCODE_STORE_AHEAD_CODE);
  }
  if (tables.has('session_part')) return refused(OPENCODE_STORE_AHEAD_CODE);
  return !tables.size || tables.has('session') || tables.has('message') ? reader(1) : refused(OPENCODE_STORE_AHEAD_CODE);
}

/** Validate the column references without reading any member content. */
function readable(db: Database.Database, generation: 1 | 2): boolean {
  try {
    if (generation === 1) return true;
    db.prepare('SELECT id, parent_id, directory, title, time_created, time_updated FROM session_v2 LIMIT 0');
    db.prepare('SELECT id, session_id, time_created, time_updated, type, data FROM session_message LIMIT 0');
    db.prepare('SELECT ordinal, message_id, session_id, time_created, time_updated, data FROM session_part LIMIT 0');
    return true;
  } catch { return false; }
}

/* The schema for read-only historical extraction may be partial. Migration needs the full legacy relations. */
/** Verify a legacy store before treating any backup as permission to migrate it. */
export function isWritableLegacyStore(db: Database.Database): boolean {
  try {
    db.prepare('SELECT id, parent_id, directory, title, time_created, time_updated FROM session LIMIT 0');
    db.prepare('SELECT id, session_id, time_created, time_updated, data FROM message LIMIT 0');
    db.prepare('SELECT id, message_id, session_id, time_created, time_updated, data FROM part LIMIT 0');
    return true;
  } catch { return false; }
}

/** The tables of an open database. */
export function openCodeStoreTables(db: Database.Database): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

/** An open, read-only store and the relations that read it. The caller closes `db`. */
export type OpenCodeStoreHandle = { db: Database.Database; generation: 1 | 2; relations: OpenCodeStoreRelations };

/** The outcome of opening a store: open, or refused with the typed code (the DB is closed). */
export type OpenCodeStoreOpening =
  | { ok: true; store: OpenCodeStoreHandle }
  | { ok: false; refusal: typeof OPENCODE_STORE_AHEAD_CODE };

/**
 * Opens `dbPath` read-only (never created) and picks its reader. Throws like `new Database`
 * when the file is missing or unreadable; a refusal closes the database before returning.
 */
export function openOpenCodeStoreForMajor(dbPath: string, installedMajor: number | null, timeout = DEFAULT_LOCK_WAIT_MS): OpenCodeStoreOpening {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout });
  try {
    const selected = resolveOpenCodeStoreGeneration(installedMajor, openCodeStoreTables(db));
    if (selected.refusal !== null || !readable(db, selected.generation)) {
      db.close();
      return { ok: false, refusal: OPENCODE_STORE_AHEAD_CODE };
    }
    return { ok: true, store: { db, generation: selected.generation, relations: selected.relations } };
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * True when the database at `dbPath` holds the gen-2 marker (OpenCode 2 migrated it); false
 * when the file is absent. Opened read-only, so the check never migrates or creates a store.
 * An unreadable file answers `onUnreadable` (callers pick the safe side), which may judge the
 * error itself or throw. `lockWaitMs` bounds the synchronous wait for a locked store.
 */
export function isOpenCodeStoreMigrated(
  dbPath: string, onUnreadable: boolean | ((error: unknown) => boolean), lockWaitMs = DEFAULT_LOCK_WAIT_MS,
): boolean {
  if (!fs.existsSync(dbPath)) return false;
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: lockWaitMs });
    try {
      return openCodeStoreTables(db).has(GEN2_MARKER_TABLE);
    } finally {
      db.close();
    }
  } catch (error) {
    return typeof onUnreadable === 'function' ? onUnreadable(error) : onUnreadable;
  }
}
