import type { Database } from 'better-sqlite3';

import { addColumnSql, type ColumnSpec } from './schema-statements.js';

/** ADR-163 table (ADR-242 group 9); one statement. */
export const LOCAL_MODEL_SERVERS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS local_model_servers (
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    runtime TEXT NOT NULL,
    models_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`;
export const LOCAL_MODEL_SERVERS_OWNER_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_local_model_servers_owner ON local_model_servers(owner_id)';
/** ADR-227 / T-2098: the IP literal where the owner's last connection test passed (NULL = never). */
export const LOCAL_MODEL_SERVERS_VERIFIED_ADDRESS_COLUMN: ColumnSpec = Object.freeze({
  table: 'local_model_servers', column: 'verified_address', definition: 'TEXT',
});

/** Additive ADR-163 schema; called only by the approved startup migration path. */
export function migrateLocalModelServers(db: Database): void {
  // One exec, byte-identical to the pre-ADR-242 text; the admitted catch-up runs the two separately.
  db.exec(`${LOCAL_MODEL_SERVERS_TABLE_SQL}; ${LOCAL_MODEL_SERVERS_OWNER_INDEX_SQL};`);
  const columns = db.prepare('PRAGMA table_info(local_model_servers)').all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === LOCAL_MODEL_SERVERS_VERIFIED_ADDRESS_COLUMN.column)) {
    db.exec(addColumnSql(LOCAL_MODEL_SERVERS_VERIFIED_ADDRESS_COLUMN));
  }
}

/** Explicit rollback; never invoked automatically or against live data. */
export function rollbackLocalModelServers(db: Database): void {
  db.exec('DROP TABLE IF EXISTS local_model_servers');
}
