#!/usr/bin/env node
/**
 * ADR-241 D13 (B-1880) — one-time cleanup of conversation content left behind by
 * session deletes that happened before ADR-241 (rows whose session id has no
 * `sessions` row).
 *
 *   node scripts/purge-orphan-session-content.mjs --db <file> [--grace-days 7] [--json]
 *        [--include-untimed t1,t2]                          # dry run (default): counts only
 *   node scripts/purge-orphan-session-content.mjs --db <file> --apply --backup-verified <file>
 *
 * Dry run opens the database READ-ONLY and changes no byte of the DB or WAL.
 * Ids in the live grace queue, and ids with an unfinished turn or active lease, are held back.
 * --apply (a production data change: separate owner permission) needs an explicit
 * --db, a verified backup and a fully classified schema; it runs batches of 500 ids,
 * one transaction each, one `session_orphans_purged` audit per run, then truncates the
 * WAL and VACUUMs. Connection: foreign_keys=ON, secure_delete=ON.
 *
 * Grace is per table with its own timestamp format; a table without a usable timestamp
 * is listed and skipped unless named in --include-untimed. Stub safety: an orphan id
 * whose ingress rows share a turn_id or client_msg_id with a LIVE session's turns is a
 * leftover of adoptRuntimeSessionId and is reported as `stub_leftover`, never purged.
 * Ledgers (usage, permission decisions, audit, tombstones) are never touched.
 */
import fs from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

/** Cleanup targets: table, session column, timestamp column, timestamp format. */
export const ORPHAN_TABLES = Object.freeze([
  ['closed_sessions', 'session_id', 'closed_at', 'sqlite'],
  ['message_authors', 'session_id', 'created_at', 'iso'],
  ['message_coordination_ingress', 'session_id', 'created_at', 'iso'],
  ['pending_server_actions', 'session_id', 'requested_at', 'sqlite'],
  ['peer_agent_origin_hops', 'session_id', 'created_at', 'epoch_ms'],
  ['peer_session_cost_totals', 'session_id', 'updated_at', 'epoch_ms'],
  ['provider_run_failures', 'session_id', 'failed_at', 'sqlite'],
  ['response_turn_metrics', 'session_id', 'created_at', 'iso'],
  ['response_turn_metrics_v2', 'session_id', null, null],
  // B-213: liveness rows of a session that no longer exists (deletion manifest: transactional_delete).
  ['run_liveness', 'session_id', 'recorded_at', 'epoch_ms'],
  ['scheduled_messages', 'session_id', 'created_at', 'sqlite'],
  ['session_actor_model_observations_v2', 'session_id', null, null],
  ['session_actors_meta_v2', 'session_id', 'parsed_at_ms', 'epoch_ms'],
  ['session_actors_v2', 'session_id', null, null],
  ['session_agents_cache', 'session_id', null, null],
  ['session_agents_cache__new', 'session_id', null, null],
  ['session_agents_meta', 'session_id', 'parsed_at', 'sqlite'],
  ['session_agents_meta__new', 'session_id', null, null],
  // ADR-273: which credential each writer's turns in the chat run on (ids only).
  ['session_credential_pins', 'session_id', 'pinned_at', 'sqlite'],
  // ADR-249: excerpt audit rows (ids and counts) naming a session on either side.
  ['session_excerpt_audit', 'requester_session_id', 'created_at', 'iso'],
  ['session_excerpt_audit', 'source_session_id', 'created_at', 'iso'],
  // ADR-239 I2: a stray rebuild copy left by an interrupted process; the live purge
  // deletes it by room_session_id (deletion manifest), so the script does too.
  ['session_internal_notifications__new', 'room_session_id', 'created_at', 'sqlite'],
  ['session_outcome_reads', 'session_id', 'seen_at', 'sqlite'],
  ['session_participants', 'session_id', 'last_seen', 'sqlite'],
  ['session_permission_modes', 'session_id', 'updated_at', 'epoch_ms'],
  ['session_run_outcomes', 'session_id', 'outcome_at', 'sqlite'],
  ['session_shares', 'session_id', 'created_at', 'iso'],
  ['session_workspace_modes', 'session_id', 'classified_at', 'sqlite'],
  ['starred_sessions', 'session_id', 'created_at', 'sqlite'],
  ['turn_supervisor_hosted_context', 'session_id', 'created_at', 'iso'],
  ['turn_supervisor_hosted_results', 'session_id', 'created_at', 'iso'],
  ['turn_supervisor_turns', 'session_id', 'created_at', 'iso'],
]);

/** Session columns the script knows and deliberately leaves alone (ledgers, roots, cascades, ids). */
export const KNOWN_UNTOUCHED = Object.freeze([
  'agent_review_agent_bindings', 'agent_review_current', 'agent_review_events', 'agent_review_ingestion_heads',
  'agent_review_quarantine_incidents', 'agent_review_receipts', 'agent_review_results', 'agent_review_states',
  'connector_owner_auth_sessions', 'connector_owner_operation_nonces', 'conversation_usage_snapshots',
  'deletion_source_manifest_members', 'device_account_slots', 'peer_holds', 'peer_messages', 'permission_launch_decisions',
  'session_artifact_cleanup_outbox', 'session_creation_ledger', 'session_delete_batch_members', 'session_delete_intents', 'session_generation_bindings',
  'session_internal_messages', 'session_internal_notifications', 'session_internal_room_members', 'session_internal_rooms',
  'session_purge_queue', 'session_tombstones', 'sessions', 'sessions__new', 'usage_duration_events', 'usage_request_events',
  'usage_request_occurrences', 'usage_root_authority_v3', 'usage_source_links', 'usage_statistics_lineage',
  'usage_statistics_runs', 'usage_v3_canonical_runs', 'usage_v3_preflight_authorities', 'usage_v3_preflight_receipts',
]);

const BATCH = 500;
const DAY_MS = 86_400_000;

/** Timestamp parsers, one per stored format; NaN when the value does not fit the format. */
export const PARSERS = Object.freeze({
  iso: (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : Number.NaN),
  sqlite: (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)
    ? Date.parse(`${value.replace(' ', 'T')}Z`) : Number.NaN),
  epoch_ms: (value) => (typeof value === 'number' && Number.isFinite(value) && value > 1e11 ? value : Number.NaN),
});

function parseArgs(argv) {
  const args = { apply: false, json: false, graceDays: 7, includeUntimed: new Set(), db: null, backup: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--apply') args.apply = true;
    else if (flag === '--dry-run') args.apply = false;
    else if (flag === '--json') args.json = true;
    else if (flag === '--db') args.db = argv[++i];
    else if (flag === '--backup-verified') args.backup = argv[++i];
    else if (flag === '--grace-days') args.graceDays = Number(argv[++i]);
    else if (flag === '--include-untimed') for (const t of String(argv[++i]).split(',')) args.includeUntimed.add(t.trim());
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!args.db) throw new Error('--db <file> is required (no default database)');
  if (!Number.isFinite(args.graceDays) || args.graceDays < 0) throw new Error('--grace-days must be >= 0');
  return args;
}

const tableExists = (db, table) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
const columnExists = (db, table, column) => Boolean(db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column));

/** Session columns of the schema the script does not know: --apply refuses (the readiness gate). */
export function unknownSessionColumns(db) {
  const known = new Set([...ORPHAN_TABLES.map(([table]) => table), ...KNOWN_UNTOUCHED]);
  const rows = db.prepare(`SELECT m.name AS t, p.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) p
    WHERE m.type='table' AND (p.name LIKE '%session_id' OR p.name = 'queued_session_ref')`).all();
  return rows.filter((row) => (row.c.endsWith('session_id') || row.c === 'queued_session_ref') && !known.has(row.t))
    .map((row) => `${row.t}.${row.c}`);
}

/** Ids of orphans whose ingress rows share a turn or client message id with a live session's turns. */
function stubLeftovers(db) {
  if (!tableExists(db, 'message_coordination_ingress') || !tableExists(db, 'turn_supervisor_turns')) return new Set();
  const turnColumn = columnExists(db, 'message_coordination_ingress', 'turn_id') ? 'i.turn_id' : 'NULL';
  const rows = db.prepare(`SELECT DISTINCT i.session_id AS id FROM message_coordination_ingress i
    JOIN turn_supervisor_turns t ON (t.turn_id = ${turnColumn} OR t.client_msg_id = i.client_msg_id)
    JOIN sessions live ON live.session_id = t.session_id
    WHERE i.session_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = i.session_id)`).all();
  return new Set(rows.map((row) => row.id));
}

/** Ids still in the live grace queue (ADR-241 D9): the sweep owns them, the script waits. */
function queuedIds(db) {
  if (!tableExists(db, 'session_purge_queue')) return new Set();
  return new Set(db.prepare('SELECT queued_session_ref AS id FROM session_purge_queue').all().map((row) => row.id));
}

/** Orphan ids with an unfinished turn or an active lease: never purged while they may run. */
function busyOrphanIds(db) {
  if (!tableExists(db, 'turn_supervisor_turns')) return new Set();
  const lease = tableExists(db, 'turn_resource_leases')
    ? "OR EXISTS (SELECT 1 FROM turn_resource_leases l WHERE l.turn_id = t.turn_id AND l.status = 'active')" : '';
  return new Set(db.prepare(`SELECT DISTINCT t.session_id AS id FROM turn_supervisor_turns t
    WHERE t.session_id IS NOT NULL AND (t.state <> 'terminal' ${lease})`).all().map((row) => row.id));
}

/** True when an orphan id must be left alone (stub leftover, queued or busy). */
const heldBack = (context, sid) => context.stubs.has(sid) || context.queued.has(sid) || context.busy.has(sid);

/** Orphan rows of one table, split into eligible / young / stub / untimed. */
function classifyTable(db, [table, column, tsColumn, format], context) {
  const usableTs = tsColumn && columnExists(db, table, tsColumn) ? tsColumn : null;
  const rows = db.prepare(`SELECT rowid AS rid, "${column}" AS sid, ${usableTs ? `"${usableTs}"` : 'NULL'} AS ts FROM "${table}" t
    WHERE "${column}" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = t."${column}")`).all();
  const result = { table, column, orphanRows: rows.length, eligible: 0, young: 0, stubLeftover: 0, heldBack: 0, untimed: !usableTs,
    rowids: [], sessionIds: new Set() };
  for (const row of rows) {
    if (context.stubs.has(row.sid)) { result.stubLeftover += 1; continue; }
    if (heldBack(context, row.sid)) { result.heldBack += 1; continue; }
    const take = () => { result.eligible += 1; result.rowids.push(row.rid); result.sessionIds.add(row.sid); };
    if (!usableTs) { if (context.includeUntimed.has(table)) take(); continue; }
    const at = PARSERS[format](row.ts);
    if (Number.isFinite(at) && at < context.cutoffMs) take(); else result.young += 1;
  }
  return result;
}

/** NULL-session ingress rows linked to an orphan or to nothing, older than the grace. */
function classifyNullIngress(db, context) {
  if (!tableExists(db, 'message_coordination_ingress') || !columnExists(db, 'message_coordination_ingress', 'turn_id')) {
    return { total: 0, eligible: 0, rowids: [] };
  }
  const rows = db.prepare(`SELECT i.rowid AS rid, i.created_at AS ts FROM message_coordination_ingress i
    WHERE i.session_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM turn_supervisor_turns t JOIN sessions s ON s.session_id = t.session_id
      WHERE t.turn_id = i.turn_id OR t.client_msg_id = i.client_msg_id)`).all();
  const eligible = rows.filter((row) => PARSERS.iso(row.ts) < context.cutoffMs);
  const total = db.prepare('SELECT COUNT(*) AS n FROM message_coordination_ingress WHERE session_id IS NULL').get().n;
  return { total, eligible: eligible.length, rowids: eligible.map((row) => row.rid) };
}

/** Relay rows naming an orphan id, older than the grace: blank (a party alive) or delete (none). */
function classifyPeer(db, context) {
  const out = { blank: 0, delete: 0, byTable: {}, auditRefs: [] };
  for (const table of ['peer_messages', 'peer_holds']) {
    if (!tableExists(db, table)) continue;
    const alive = (col) => `EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = ${col})`;
    const extra = table === 'peer_holds' ? ', message_id AS messageId' : ', NULL AS messageId';
    const rows = db.prepare(`SELECT id, from_session_id AS fromId, to_session_id AS toId, created_at${extra},
      ${alive('from_session_id')} AS fromAlive, ${alive('to_session_id')} AS toAlive
      FROM ${table} WHERE NOT ${alive('from_session_id')} OR NOT ${alive('to_session_id')}`).all();
    const held = (row) => (!row.fromAlive && heldBack(context, row.fromId)) || (!row.toAlive && heldBack(context, row.toId));
    const old = rows.filter((row) => PARSERS.epoch_ms(row.created_at) < context.cutoffMs && !held(row));
    out.auditRefs.push(...old.map((row) => row.id), ...old.map((row) => row.messageId).filter(Boolean));
    const blank = old.filter((row) => row.fromAlive || row.toAlive).map((row) => row.id);
    const remove = old.filter((row) => !row.fromAlive && !row.toAlive).map((row) => row.id);
    out.byTable[table] = { blank, remove };
    out.blank += blank.length;
    out.delete += remove.length;
  }
  return out;
}

/** Plan key: the table name, or `table.column` for a table cleaned by two session columns (ADR-249). */
function planKey([table, column]) {
  return ORPHAN_TABLES.filter(([other]) => other === table).length > 1 ? `${table}.${column}` : table;
}

/** The full plan: what --apply would do. Read-only. */
export function planCleanup(db, options) {
  const context = { cutoffMs: options.nowMs - options.graceDays * DAY_MS, includeUntimed: options.includeUntimed,
    stubs: stubLeftovers(db), queued: queuedIds(db), busy: busyOrphanIds(db) };
  const tables = {};
  for (const spec of ORPHAN_TABLES) if (tableExists(db, spec[0])) tables[planKey(spec)] = classifyTable(db, spec, context);
  const purgedIds = new Set(Object.values(tables).flatMap((result) => [...result.sessionIds]));
  return { tables, stubLeftovers: [...context.stubs].sort(), queued: context.queued.size, busy: context.busy.size,
    purgedIds: [...purgedIds], nullSessionIngress: classifyNullIngress(db, context),
    peer: classifyPeer(db, context), unknownColumns: unknownSessionColumns(db) };
}

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ALIVE = (col) => `EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = ${col})`;

/** Relay rows like the live path (ADR-241 D3), each re-checked at execution time. */
function applyPeer(db, peer, nowMs) {
  for (const [table, { blank, remove }] of Object.entries(peer.byTable)) {
    const ids = (list) => JSON.stringify(list);
    // ADR-241-DYNAMIC-OK: table is one of the two fixed relay tables above.
    db.prepare(`DELETE FROM "${table}" WHERE id IN (SELECT value FROM json_each(?))
      AND NOT ${ALIVE('from_session_id')} AND NOT ${ALIVE('to_session_id')}`).run(ids(remove));
    const state = table === 'peer_messages'
      ? `cause = CASE WHEN state IN ('queued','delivering','deferred_quota') THEN 'session_deleted' ELSE cause END,
         state = CASE WHEN state IN ('queued','delivering','deferred_quota') THEN 'failed' ELSE state END, approval_text_hash = NULL`
      : `cause = CASE WHEN state = 'held' THEN 'session_deleted' ELSE cause END,
         state = CASE WHEN state = 'held' THEN 'cancelled' ELSE state END, reject_reason = NULL`;
    db.prepare(`UPDATE ${table} SET ${state}, body = '', summary = NULL, body_sha256 = ?, updated_at = ?
      WHERE id IN (SELECT value FROM json_each(?)) AND (NOT ${ALIVE('from_session_id')} OR NOT ${ALIVE('to_session_id')})`)
      .run(EMPTY_SHA, nowMs, ids([...blank, ...remove]));
  }
}

/** Text hashes leave the audit metadata of purged ids and touched relay rows (ADR-241 D5, R2-M2). */
function scrubAudit(db, plan) {
  if (!tableExists(db, 'audit_log')) return;
  db.prepare(`UPDATE audit_log SET metadata = json_remove(metadata, '$.textSha256', '$.bodySha256')
    WHERE json_valid(metadata) AND (json_extract(metadata, '$.sessionId') IN (SELECT value FROM json_each(?))
      OR (action = 'peer_relay_hold_approved' AND (json_extract(metadata, '$.holdId') IN (SELECT value FROM json_each(?))
        OR json_extract(metadata, '$.messageId') IN (SELECT value FROM json_each(?)))))`)
    .run(JSON.stringify(plan.purgedIds), JSON.stringify(plan.peer.auditRefs), JSON.stringify(plan.peer.auditRefs));
}

/** Deletes one table's planned rows, re-checking at execution that each is still an idle, unqueued orphan. */
function applyTable(db, table, result) {
  const column = result.column;
  const queue = tableExists(db, 'session_purge_queue')
    ? `AND NOT EXISTS (SELECT 1 FROM session_purge_queue q WHERE q.queued_session_ref = t."${column}")` : '';
  const turns = tableExists(db, 'turn_supervisor_turns')
    ? `AND NOT EXISTS (SELECT 1 FROM turn_supervisor_turns u WHERE u.session_id = t."${column}" AND u.state <> 'terminal')` : '';
  let deleted = 0;
  for (let i = 0; i < result.rowids.length; i += BATCH) {
    const batch = JSON.stringify(result.rowids.slice(i, i + BATCH));
    // ADR-241-DYNAMIC-OK: table and column come only from the fixed ORPHAN_TABLES list.
    const sql = `DELETE FROM "${table}" AS t WHERE rowid IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = t."${column}") ${queue} ${turns}`;
    deleted += db.transaction(() => db.prepare(sql).run(batch).changes)();
  }
  return deleted;
}

/** Runs the plan; every statement re-checks its condition at execution time. Returns per-table counts. */
export function applyPlan(db, plan, operator, nowMs = Date.now()) {
  const counts = {};
  for (const [key, result] of Object.entries(plan.tables)) counts[key] = applyTable(db, result.table, result);
  db.transaction(() => {
    db.prepare(`DELETE FROM message_coordination_ingress WHERE rowid IN (SELECT value FROM json_each(?)) AND session_id IS NULL`)
      .run(JSON.stringify(plan.nullSessionIngress.rowids));
    applyPeer(db, plan.peer, nowMs);
    scrubAudit(db, plan);
    db.prepare("INSERT INTO audit_log (user_id, action, metadata) VALUES (NULL, 'session_orphans_purged', ?)")
      .run(JSON.stringify({ operator, counts, nullSessionIngress: plan.nullSessionIngress.eligible,
        peerBlanked: plan.peer.blank, peerDeleted: plan.peer.delete, stubLeftovers: plan.stubLeftovers.length,
        queued: plan.queued, busy: plan.busy }));
  })();
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM');
  return counts;
}

function summarize(plan, mode) {
  const tables = Object.fromEntries(Object.entries(plan.tables)
    .map(([key, { rowids, sessionIds, column, table, ...rest }]) => [key, rest]));
  const { rowids, ...nullIngress } = plan.nullSessionIngress;
  return { mode, tables, stubLeftovers: plan.stubLeftovers, queued: plan.queued, busy: plan.busy, nullSessionIngress: nullIngress,
    peer: { blank: plan.peer.blank, delete: plan.peer.delete }, unknownColumns: plan.unknownColumns };
}

function verifyBackup(file) {
  if (!file || !fs.existsSync(file) || fs.statSync(file).size === 0) throw new Error('--backup-verified <file> must name an existing backup');
  const backup = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (backup.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('the backup fails quick_check');
  } finally { backup.close(); }
}

/** Entry point; returns the exit code. */
export function main(argv) {
  const args = parseArgs(argv);
  if (args.apply) verifyBackup(args.backup);
  const db = new Database(args.db, { readonly: !args.apply, fileMustExist: true });
  try {
    db.pragma('foreign_keys = ON');
    db.pragma('secure_delete = ON');
    const plan = planCleanup(db, { nowMs: Date.now(), graceDays: args.graceDays, includeUntimed: args.includeUntimed });
    if (args.apply && plan.unknownColumns.length > 0) throw new Error(`not ready: unclassified columns ${plan.unknownColumns.join(', ')}`);
    if (args.apply) applyPlan(db, plan, process.env.USER ?? 'operator');
    const summary = summarize(plan, args.apply ? 'apply' : 'dry-run');
    process.stdout.write(args.json ? `${JSON.stringify(summary)}\n` : `${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } finally {
    db.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`purge-orphan-session-content: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
