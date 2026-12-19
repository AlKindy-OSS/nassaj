/**
 * ADR-268 §5: opens a member's `opencode.db` for a reader outside the adapter seam. The
 * installed generation comes from the version this process last read (`--version` is never
 * run here); with none read yet the database's tables decide. Readers then name
 * `store.relations.*` instead of a table, so one query serves both generations, and a store
 * migrated by a newer OpenCode than the installed one is refused with a typed code.
 */
import { installedMajorHint } from './adapter/installed-version.js';
import {
  type OpenCodeStoreHandle,
  type OpenCodeStoreOpening,
  type OpenCodeStoreRelations,
  openOpenCodeStoreForMajor,
} from './adapter/store-generation.js';

export type { OpenCodeStoreHandle, OpenCodeStoreOpening, OpenCodeStoreRelations };
export { OPENCODE_STORE_AHEAD_CODE } from './adapter/store-generation.js';

/**
 * Opens `dbPath` read-only and picks its reader. Throws like `new Database` when the file is
 * missing or unreadable; the caller closes `store.db`.
 */
export function openOpenCodeStore(dbPath: string, installedMajor = installedMajorHint()): OpenCodeStoreOpening {
  return openOpenCodeStoreForMajor(dbPath, installedMajor);
}

/**
 * Runs `read` on the store at `dbPath` and closes it. Null when the store is refused; errors
 * (missing file, unreadable database, a failed query) are thrown to the caller.
 */
export function withOpenCodeStore<T>(dbPath: string, read: (store: OpenCodeStoreHandle) => T): T | null {
  const opened = openOpenCodeStore(dbPath);
  if (!opened.ok) return null;
  try {
    return read(opened.store);
  } finally {
    opened.store.db.close();
  }
}

/** The column names of a relation; empty when it does not exist (a gen-1 store from before the table). */
export function openCodeRelationColumns({ db }: Pick<OpenCodeStoreHandle, 'db'>, relation: string): string[] {
  try {
    return db.prepare(`SELECT * FROM ${relation} AS r LIMIT 0`).columns().map((column) => column.name);
  } catch {
    return [];
  }
}
