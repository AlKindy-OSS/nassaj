import type { Database } from 'better-sqlite3';

/**
 * B-213 Stage 1: the durable run liveness ledger.
 *
 * A provider CLI is a child of the server and survives a forced server exit (PM2
 * `treekill: false`). The in-memory run maps die with the server, so the successor
 * reported such a reply as idle while the orphaned CLI kept writing it. One row per
 * live pid-backed run, written when the session process monitor resolves the CLI pid
 * and deleted when the run is unregistered, lets the successor see it.
 *
 * Key (review H2): the session plus the CLI's exact kernel identity (boot id, pid,
 * start ticks), so a delete removes only the run it names and a reused pid never
 * matches. The server identity (pid + start ticks on the same boot) tells "my run"
 * from "a predecessor's run". `starter_user_id` is the internal users.id of the turn's
 * starter (review M1), used for the stop right. No content, no prompt, no path.
 *
 * One statement per exec: the admitted boot path runs this too, where the exact text is
 * a reviewed startup effect (`__tests__/startup-sql-trace-contract.mjs`). No index: the
 * primary key serves the per-session lookups and the table holds only live runs.
 */
export const RUN_LIVENESS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS run_liveness (
  session_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  cli_pid INTEGER NOT NULL,
  cli_start_ticks TEXT NOT NULL,
  run_tag TEXT,
  starter_user_id INTEGER,
  server_pid INTEGER NOT NULL,
  server_start_ticks TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, boot_id, cli_pid, cli_start_ticks)
)`;

/** Creates `run_liveness` (additive, idempotent, no backfill). */
export function migrateRunLiveness(db: Database): void {
  db.exec(RUN_LIVENESS_TABLE_SQL);
}

/** Explicit rollback; never invoked automatically. Older binaries ignore the table anyway. */
export function rollbackRunLiveness(db: Database): void {
  db.exec('DROP TABLE IF EXISTS run_liveness');
}
