/**
 * ADR-241 D2 — `purgeSessionContent`: removes what a deleted conversation left in
 * side tables, inside the caller's transaction, before the `sessions` rows go.
 *
 * One table list, derived from the deletion manifest: every `transactional_delete`
 * entry keyed by a `*session_id` column gets exactly one set-based DELETE, ids passed
 * as one JSON array (`json_each`) so 1 or 2000 sessions use the same statement. Table
 * and column identifiers come only from the frozen manifest, never from input.
 *
 * Order (FKs ON, delete-blocking triggers respected): peer rows (D3), turn chain,
 * ingress (incl. NULL-session rows linked by turn_id — qa R2-M1), remaining sidecars,
 * scrubs and hash removal (D5). Project files and attachments are never touched.
 */
import type Database from 'better-sqlite3';

import { DELETION_DEPENDENCIES, assertDeletionDependencies } from './deletion-dependency-manifest.js';
import { purgePeerRows, type PeerPurgeResult } from './session-peer-purge.js';

export type PurgeCounts = Record<string, number>;
export type PurgeResult = { counts: PurgeCounts; peer: PeerPurgeResult };

/** Thrown when a session of the set still runs (unfinished turn or active resource lease). */
export class SessionPurgeBusyError extends Error {
  readonly code = 'SESSION_BUSY';
  constructor() {
    super('A session in the delete set is still running');
    this.name = 'SessionPurgeBusyError';
  }
}

/** Handled by dedicated steps (or by their owner), so excluded from the generic sidecar loop. */
const SPECIAL_TABLES = new Set([
  'sessions', 'sessions__new', 'turn_supervisor_turns', 'message_coordination_ingress',
  // Written by the T-1634 guard itself; never deleted here (ADR-241 D6).
  'session_delete_intents',
  // The purge queue row leaves when its own sweep purges (D9).
  'session_purge_queue',
]);

/** `[table, column]` for every manifest `transactional_delete` keyed by a session id column. */
export const PURGE_DELETE_TARGETS: ReadonlyArray<readonly [string, string]> = Object.freeze(
  DELETION_DEPENDENCIES
    .filter((dep) => dep.disposition === 'transactional_delete' && /session_id$/.test(dep.column) && !SPECIAL_TABLES.has(dep.table))
    .map((dep) => Object.freeze([dep.table, dep.column] as const)),
);

/** Text columns of retained ledgers that are blanked (D5); the row itself stays. */
export const PURGE_SCRUB_TARGETS: ReadonlyArray<readonly [string, string, string]> = Object.freeze([
  Object.freeze(['conversation_usage_snapshots', 'session_id', 'error_message'] as const),
]);

const IDS_SQL = 'SELECT value FROM json_each(?)';

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function columnExists(db: Database.Database, table: string, column: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column));
}

/**
 * Ids of the set that are still running: an unfinished turn or an active resource lease
 * on one of their turns. The same rule as the HTTP pre-flight, re-checked inside the
 * transaction (the second fence) and by the grace sweep.
 */
export function findBusySessionIdsInTx(db: Database.Database, idsJson: string): string[] {
  if (!tableExists(db, 'turn_supervisor_turns')) return [];
  const leases = tableExists(db, 'turn_resource_leases')
    ? "OR EXISTS (SELECT 1 FROM turn_resource_leases l WHERE l.turn_id = t.turn_id AND l.status = 'active')" : '';
  return (db.prepare(`SELECT DISTINCT t.session_id AS id FROM turn_supervisor_turns t
    WHERE t.session_id IN (${IDS_SQL}) AND (t.state <> 'terminal' ${leases})`).all(idsJson) as Array<{ id: string }>)
    .map((row) => row.id);
}

/** Deletes the turn chain: leases, NULL-session ingress linked by turn_id, then the turns (runs/hosted cascade). */
function purgeTurnChain(db: Database.Database, idsJson: string, counts: PurgeCounts): void {
  if (!tableExists(db, 'turn_supervisor_turns')) return;
  const turns = `SELECT turn_id FROM turn_supervisor_turns WHERE session_id IN (${IDS_SQL})`;
  if (tableExists(db, 'turn_resource_leases')) {
    counts.turn_resource_leases = db.prepare(`DELETE FROM turn_resource_leases WHERE turn_id IN (${turns})`).run(idsJson).changes;
  }
  if (columnExists(db, 'message_coordination_ingress', 'turn_id')) {
    counts.message_coordination_ingress_null_session = db.prepare(
      `DELETE FROM message_coordination_ingress WHERE session_id IS NULL AND turn_id IN (${turns})`,
    ).run(idsJson).changes;
  }
  counts.turn_supervisor_turns = db.prepare(`DELETE FROM turn_supervisor_turns WHERE session_id IN (${IDS_SQL})`).run(idsJson).changes;
}

function purgeSidecars(db: Database.Database, idsJson: string, counts: PurgeCounts): void {
  if (tableExists(db, 'message_coordination_ingress')) {
    counts.message_coordination_ingress = db.prepare(
      `DELETE FROM message_coordination_ingress WHERE session_id IN (${IDS_SQL})`,
    ).run(idsJson).changes;
  }
  for (const [table, column] of PURGE_DELETE_TARGETS) {
    if (!tableExists(db, table)) continue;
    // ADR-241-DYNAMIC-OK: identifiers come only from the frozen DELETION_DEPENDENCIES manifest.
    const sql = `DELETE FROM "${table}" WHERE "${column}" IN (${IDS_SQL})`;
    const changes = db.prepare(sql).run(idsJson).changes;
    if (changes > 0) counts[table] = (counts[table] ?? 0) + changes;
  }
}

/** Blanks ledger text and removes text hashes from audit metadata of the set (D5). */
function scrubRetained(db: Database.Database, idsJson: string, counts: PurgeCounts): void {
  for (const [table, keyColumn, textColumn] of PURGE_SCRUB_TARGETS) {
    if (!tableExists(db, table) || !columnExists(db, table, textColumn)) continue;
    const sql = `UPDATE "${table}" SET "${textColumn}" = NULL WHERE "${keyColumn}" IN (${IDS_SQL}) AND "${textColumn}" IS NOT NULL`;
    counts[`${table}.${textColumn}`] = db.prepare(sql).run(idsJson).changes;
  }
  if (!tableExists(db, 'audit_log')) return;
  counts['audit_log.hashes'] = db.prepare(
    `UPDATE audit_log SET metadata = json_remove(metadata, '$.textSha256', '$.bodySha256')
     WHERE json_valid(metadata) AND json_extract(metadata, '$.sessionId') IN (${IDS_SQL})
       AND (json_type(metadata, '$.textSha256') IS NOT NULL OR json_type(metadata, '$.bodySha256') IS NOT NULL)`,
  ).run(idsJson).changes;
}

/**
 * Purges every content row of `sessionIds` inside the caller's open transaction and
 * returns per-table counts. The caller deletes the `sessions` rows afterwards.
 * Throws `PURGE_TRANSACTION_REQUIRED` outside a transaction, `DELETION_DEPENDENCY_UNCLASSIFIED`
 * when the schema holds an unclassified session column (the second fence after the
 * pre-flight), and {@link SessionPurgeBusyError} when a turn still holds an active lease.
 */
export function purgeSessionContent(db: Database.Database, sessionIds: readonly string[]): PurgeResult {
  if (!db.inTransaction) throw new Error('PURGE_TRANSACTION_REQUIRED');
  assertDeletionDependencies(db);
  // Busy before anything is touched, so the relay rows are not blanked for a running session.
  if (findBusySessionIdsInTx(db, JSON.stringify([...new Set(sessionIds)])).length > 0) throw new SessionPurgeBusyError();
  const counts: PurgeCounts = {};
  const idsJson = JSON.stringify([...new Set(sessionIds)]);
  const peer = purgePeerRows(db, idsJson);
  purgeTurnChain(db, idsJson, counts);
  purgeSidecars(db, idsJson, counts);
  scrubRetained(db, idsJson, counts);
  return { counts: Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0)), peer };
}
