import type { Database } from 'better-sqlite3';

/**
 * ADR-281 (T-2275): a member's reminders. Times are epoch ms.
 *
 * `origin_project` is the project id of the chat that asked, with no foreign key and a name the
 * ADR-241 deletion scan does not inspect (as `note_session`): a deleted project leaves the
 * reminder, and a rolled-back release never meets an unclassified column. No session id is kept.
 *
 * One statement per exec: the admitted boot path runs this too, where the exact text is a
 * reviewed startup effect (`__tests__/startup-sql-trace-contract.mjs`).
 */
export const REMINDERS_TABLE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  origin_project TEXT,
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  due_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  fired_at INTEGER,
  toasted_at INTEGER,
  push_checked_at INTEGER,
  read_at INTEGER
)`;

export const REMINDERS_DUE_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(due_at) WHERE fired_at IS NULL';

/** Creates the reminders table and its due index (additive, idempotent). */
export function migrateReminders(db: Database): void {
  db.exec(REMINDERS_TABLE_SCHEMA_SQL);
  db.exec(REMINDERS_DUE_INDEX_SQL);
}
