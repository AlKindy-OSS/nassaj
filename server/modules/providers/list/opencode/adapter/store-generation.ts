/**
 * ADR-268 §5: the one place that decides which reader serves a member's `opencode.db`, keyed
 * on the installed generation and the tables the database holds.
 *
 * | Installed | `session_v2` | Reader |
 * |---|---|---|
 * | 1 | no | gen 1 |
 * | 2 | no | gen 1 (crossed, no gen-2 turn yet: the legacy tables are current) |
 * | 2 | yes | gen 2 (migrated: the legacy tables are frozen and never read) |
 * | 1 | yes | none: `opencode_store_ahead_of_binary` (binary rolled back without the DB) |
 *
 * An unknown installed major (no binary, or a version not read yet) goes by the tables: the
 * newest store the database holds is the one its last writer kept current. A major above 2 has
 * no reader.
 */
import fs from 'node:fs';

import Database from 'better-sqlite3';

import { OPENCODE_GEN1_STORE_RELATIONS } from './gen1/store-relations.js';
import { OPENCODE_GEN2_STORE_RELATIONS } from './gen2/store-relations.js';

/** Typed refusal: the member's store was migrated by a newer OpenCode than the one installed. */
export const OPENCODE_STORE_AHEAD_CODE = 'opencode_store_ahead_of_binary';

/** Typed refusal: no reader exists for the installed major. */
export const OPENCODE_STORE_UNSUPPORTED_CODE = 'opencode_major_unsupported';

/** The table that marks a migrated (gen-2) store. */
const GEN2_MARKER_TABLE = 'session_v2';

/** How long a check waits for a locked store (the better-sqlite3 default). */
const DEFAULT_LOCK_WAIT_MS = 5_000;

/** The highest OpenCode major whose store this release reads. */
const NEWEST_STORE_MAJOR = 2;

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
  | { generation: null; relations: null; refusal: typeof OPENCODE_STORE_AHEAD_CODE | typeof OPENCODE_STORE_UNSUPPORTED_CODE };

const reader = (generation: 1 | 2): OpenCodeStoreGeneration => ({
  generation,
  relations: generation === 1 ? OPENCODE_GEN1_STORE_RELATIONS : OPENCODE_GEN2_STORE_RELATIONS,
  refusal: null,
});

const refused = (refusal: typeof OPENCODE_STORE_AHEAD_CODE | typeof OPENCODE_STORE_UNSUPPORTED_CODE): OpenCodeStoreGeneration =>
  ({ generation: null, relations: null, refusal });

/** ADR-268 §5 table: the reader for an installed major (null = unknown) and the DB's tables. */
export function resolveOpenCodeStoreGeneration(
  installedMajor: number | null,
  tables: ReadonlySet<string>,
): OpenCodeStoreGeneration {
  const migrated = tables.has(GEN2_MARKER_TABLE);
  if (installedMajor !== null && installedMajor > NEWEST_STORE_MAJOR) return refused(OPENCODE_STORE_UNSUPPORTED_CODE);
  if (installedMajor !== null && installedMajor < NEWEST_STORE_MAJOR && migrated) return refused(OPENCODE_STORE_AHEAD_CODE);
  return reader(migrated ? 2 : 1);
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
  | { ok: false; refusal: typeof OPENCODE_STORE_AHEAD_CODE | typeof OPENCODE_STORE_UNSUPPORTED_CODE };

/**
 * Opens `dbPath` read-only (never created) and picks its reader. Throws like `new Database`
 * when the file is missing or unreadable; a refusal closes the database before returning.
 */
export function openOpenCodeStoreForMajor(dbPath: string, installedMajor: number | null): OpenCodeStoreOpening {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const selected = resolveOpenCodeStoreGeneration(installedMajor, openCodeStoreTables(db));
    if (selected.refusal !== null) {
      db.close();
      return { ok: false, refusal: selected.refusal };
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
