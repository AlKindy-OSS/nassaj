/**
 * ADR-241 schema additions — the only ones: the absence grace queue (D9) and four
 * `session_id` lookup indexes the purge needs (L1). All additive and rollback-safe:
 * an older release ignores extra indexes and never scans `queued_session_ref`.
 *
 * One statement per exec (reviewed startup SQL, `__tests__/startup-sql-trace-contract.mjs`).
 */
import type Database from 'better-sqlite3';

import { SESSION_PURGE_QUEUE_TABLE_SQL } from './session-purge-queue.js';

/** `[table, CREATE INDEX]` — created only when the table exists. */
export const SESSION_PURGE_INDEX_SQL: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['pending_server_actions', 'CREATE INDEX IF NOT EXISTS idx_pending_server_actions_session ON pending_server_actions(session_id)'],
  ['peer_holds', 'CREATE INDEX IF NOT EXISTS idx_peer_holds_from_session ON peer_holds(from_session_id)'],
  ['starred_sessions', 'CREATE INDEX IF NOT EXISTS idx_starred_sessions_session ON starred_sessions(session_id)'],
  ['session_outcome_reads', 'CREATE INDEX IF NOT EXISTS idx_session_outcome_reads_session ON session_outcome_reads(session_id)'],
] as const);

/** Idempotent; runs on both boot paths after the relay tables exist. */
export function migrateSessionContentPurge(db: Database.Database): void {
  db.exec(SESSION_PURGE_QUEUE_TABLE_SQL);
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  for (const [table, sql] of SESSION_PURGE_INDEX_SQL) {
    if (exists.get(table)) db.exec(sql);
  }
}
