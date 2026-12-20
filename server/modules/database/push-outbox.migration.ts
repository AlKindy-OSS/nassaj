import type { Database } from 'better-sqlite3';

/**
 * T-2202: the durable web-push outbox and the per-device event level.
 *
 * `push_subscriptions.event_level` chooses what one device receives: 'all'
 * (the default, so every existing device keeps today's behaviour), 'important'
 * (failures, approvals and warnings) or 'none'.
 *
 * `push_outbox` holds one row per (notification, device) from the moment the
 * notification is decided until the push service accepts it, so a restart or
 * drain between the two does not lose it. Rows are bounded: deleted on
 * delivery, after the last attempt, or past `expires_at`. The FK cascade drops
 * a device's rows when the device is removed (unsubscribe, 410/404, user
 * deletion through push_subscriptions). No session/project id column: the
 * payload is opaque to the ADR-241 deletion manifest and short-lived.
 *
 * One statement per exec: the admitted boot path runs this too, where the exact
 * text is a reviewed startup effect (`__tests__/startup-sql-trace-contract.mjs`).
 */
export const PUSH_SUBSCRIPTIONS_TABLE_INFO_SQL = 'PRAGMA table_info(push_subscriptions)';

export const PUSH_SUBSCRIPTIONS_EVENT_LEVEL_SQL = `ALTER TABLE push_subscriptions ADD COLUMN event_level TEXT NOT NULL DEFAULT 'all' CHECK (event_level IN ('all', 'important', 'none'))`;

export const PUSH_OUTBOX_TABLE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS push_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
)`;

export const PUSH_OUTBOX_DUE_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_push_outbox_next_attempt_at ON push_outbox(next_attempt_at)';

export const PUSH_OUTBOX_ENDPOINT_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_push_outbox_endpoint ON push_outbox(endpoint)';

/** Adds the event level column and the outbox (additive, idempotent, no backfill). */
export function migratePushOutbox(db: Database): void {
  const columns = db.prepare(PUSH_SUBSCRIPTIONS_TABLE_INFO_SQL).all() as { name: string }[];
  if (!columns.some((column) => column.name === 'event_level')) db.exec(PUSH_SUBSCRIPTIONS_EVENT_LEVEL_SQL);
  db.exec(PUSH_OUTBOX_TABLE_SCHEMA_SQL);
  db.exec(PUSH_OUTBOX_DUE_INDEX_SQL);
  db.exec(PUSH_OUTBOX_ENDPOINT_INDEX_SQL);
}
