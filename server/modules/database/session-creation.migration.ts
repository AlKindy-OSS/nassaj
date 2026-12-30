import type { Database } from 'better-sqlite3';

/** T-2294: reservations only. No message, model-provided request id or credential is stored. */
export const CREATION_LEDGER_SQL = [
  `CREATE TABLE IF NOT EXISTS session_creation_ledger (
  user_id INTEGER NOT NULL,
  source_session_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  item_index INTEGER NOT NULL CHECK (item_index BETWEEN 0 AND 5),
  batch_hash TEXT NOT NULL CHECK (length(batch_hash) = 64),
  client_msg_id TEXT NOT NULL UNIQUE,
  session_id TEXT UNIQUE,
  accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0,1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','created','accepted','completed','failed')),
  code TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, source_session_id, request_hash, item_index)
)`,
  'CREATE INDEX IF NOT EXISTS idx_session_creation_rate ON session_creation_ledger(user_id, created_at)',
] as const;

/** Both startup paths install the same additive schema. Old versions ignore it. */
export function migrateSessionCreation(db: Database): void {
  for (const sql of CREATION_LEDGER_SQL) db.exec(sql);
}

/** Disposable fixtures only. A runtime downgrade must preserve reservations. */
export function rollbackSessionCreationForTests(db: Database): void {
  db.exec('DROP TABLE IF EXISTS session_creation_ledger');
}
