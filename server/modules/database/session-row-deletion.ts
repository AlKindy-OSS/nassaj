/**
 * ADR-241 D1 — the single delete point for `sessions` rows.
 *
 * Every statement that deletes `sessions` rows lives here (CI guard:
 * session-row-deletion.guard.test.ts). User deletes and ADR-259 policy deletes
 * (`retention_policy`) purge the conversation's content
 * in the SAME transaction (D2), write a tombstone, delete the rows and record a
 * text-free audit entry (D7). Absence-based deletes (a transcript vanished, P3/P4)
 * delete the row at once and queue the content for the grace sweep (D9).
 *
 * Hard-delete readiness (D8) is evaluated at boot: an unclassified session column
 * switches hard delete off (503) instead of refusing to start; CI stays strict.
 */
import type Database from 'better-sqlite3';

import { checkpointWal, getConnection } from './connection.js';
import { findUnclassifiedDependencies } from './deletion-dependency-manifest.js';
import { recordStrictAuditOnConnection, type AuditAction } from './repositories/audit-log.js';
import { sessionTombstonesDb } from './repositories/session-tombstones.db.js';
import { findBusySessionIdsInTx, purgeSessionContent, type PurgeResult } from './session-content-purge.js';
import {
  ABSENCE_PURGE_GRACE_MS, deferPurges, dequeuePurges, enqueueAbsentSessions, listDuePurges, type QueuedPurge,
} from './session-purge-queue.js';
import { runSchemaGuardedTick } from './schema-catchup-registry.js';

export type DeletionReason = 'user_session' | 'user_project' | 'project_recover'
  | 'transcript_absent_prune' | 'transcript_unlinked' | 'fork_rollback' | 'retention_policy';

export type DeletionContext = {
  reason: DeletionReason;
  actorUserId: number | null;
  projectId: string | null;
  /** Outcome of the external removals, recorded in the audit (never a path or a title). */
  transcript?: string;
  opencode?: string;
  /** ADR-259 D3: the retention days a policy delete applied (audit metadata). */
  retentionDays?: number;
  request?: { ipAddress?: string | null; userAgent?: string | null };
};

export type SessionSelector = { ids: readonly string[] } | { projectPath: string } | { jsonlPath: string };

export type DeletionResult = {
  sessionIds: string[];
  queued: boolean;
  purge: PurgeResult | null;
};

type SessionRowRef = { session_id: string; provider: string | null; project_path: string | null; jsonl_path: string | null };

const USER_REASONS: ReadonlySet<DeletionReason> = new Set(['user_session', 'user_project', 'project_recover']);
const ABSENCE_REASONS: ReadonlySet<DeletionReason> = new Set(['transcript_absent_prune', 'transcript_unlinked']);
/** Reasons that tombstone the id, so no index pass can bring the conversation back. */
const TOMBSTONE_REASONS: ReadonlySet<DeletionReason> = new Set([...USER_REASONS, 'retention_policy']);
const IDS_SQL = 'SELECT value FROM json_each(?)';

// ---------------------------------------------------------------- readiness (D8)

export type HardDeleteReadiness = { ready: boolean; unclassified: string[]; evaluated: boolean };
let readiness: HardDeleteReadiness = { ready: false, unclassified: [], evaluated: false };
/** ADR-242 A1/S-1: foreign_keys did not read back ON after the admitted rebuild. */
let foreignKeysUnverified = false;

/** Switches hard delete off for this process (cascades cannot be trusted); surfaced in /health. */
export function markForeignKeysUnverified(): void {
  foreignKeysUnverified = true;
  readiness = { ...readiness, ready: false, unclassified: [...new Set([...readiness.unclassified, 'foreign_keys_off'])] };
}

/**
 * Evaluates hard-delete readiness on `db` (boot, and after a schema change in tests).
 * Never throws: an unclassified column is logged and switches hard delete off.
 */
export function evaluateHardDeleteReadiness(db: Database.Database = getConnection()): HardDeleteReadiness {
  let unclassified: string[];
  try {
    unclassified = findUnclassifiedDependencies(db);
  } catch (error) {
    unclassified = [`scan_failed:${error instanceof Error ? error.message : String(error)}`];
  }
  if (foreignKeysUnverified) unclassified = [...unclassified, 'foreign_keys_off'];
  readiness = { ready: unclassified.length === 0, unclassified, evaluated: true };
  if (!readiness.ready) {
    console.error('[ADR-241] DELETION_DEPENDENCY_UNCLASSIFIED: hard delete is switched off', { unclassified });
  }
  return readiness;
}

/** The current readiness, evaluated on first use when boot has not done it. */
export function getHardDeleteReadiness(): HardDeleteReadiness {
  return readiness.evaluated ? readiness : evaluateHardDeleteReadiness();
}

// ---------------------------------------------------------------- post-commit effects

export type SessionContentPurgedEvent = { sessionIds: string[]; purge: PurgeResult };
type PurgeListener = (event: SessionContentPurgedEvent) => void;
const listeners = new Set<PurgeListener>();
const pending: SessionContentPurgedEvent[] = [];

/** Subscribes to committed purges (peer refresh frames, L6). Returns the unsubscribe. */
export function onSessionContentPurged(listener: PurgeListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Runs the deferred effects of purges that committed inside a caller's transaction:
 * listener notification and a best-effort WAL truncate (D12). Never throws.
 */
export function flushSessionDeletionEffects(db: Database.Database = getConnection()): void {
  if (db.inTransaction || pending.length === 0) return;
  // An event whose rows are still present belongs to an outer transaction that rolled back.
  const events = pending.splice(0, pending.length).filter((event) => !anySessionPresent(db, event.sessionIds));
  if (events.length === 0) return;
  checkpointWal('TRUNCATE');
  for (const event of events) {
    for (const listener of listeners) {
      try { listener(event); } catch (error) {
        console.error('[ADR-241] purge listener failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}

function anySessionPresent(db: Database.Database, ids: readonly string[]): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sessions WHERE session_id IN (${IDS_SQL}) LIMIT 1`).get(JSON.stringify(ids)));
}

// ---------------------------------------------------------------- the delete point

function resolveRows(db: Database.Database, selector: SessionSelector): SessionRowRef[] {
  const columns = 'session_id, provider, project_path, jsonl_path';
  if ('ids' in selector) {
    return db.prepare(`SELECT ${columns} FROM sessions WHERE session_id IN (${IDS_SQL})`)
      .all(JSON.stringify([...new Set(selector.ids)])) as SessionRowRef[];
  }
  if ('projectPath' in selector) {
    return db.prepare(`SELECT ${columns} FROM sessions WHERE project_path = ?`).all(selector.projectPath) as SessionRowRef[];
  }
  return db.prepare(`SELECT ${columns} FROM sessions WHERE jsonl_path = ?`).all(selector.jsonlPath) as SessionRowRef[];
}

function removeRows(db: Database.Database, ids: readonly string[]): void {
  db.prepare(`DELETE FROM sessions WHERE session_id IN (${IDS_SQL})`).run(JSON.stringify(ids));
}

/** The audit action of a reason (D7). */
export function auditActionFor(reason: DeletionReason): AuditAction {
  if (USER_REASONS.has(reason)) return 'session_permanently_deleted';
  if (reason === 'retention_policy') return 'session_retention_expired';
  if (ABSENCE_REASONS.has(reason)) return 'session_content_purged_after_absence';
  return 'session_rolled_back';
}

/** Records one text-free audit entry per session inside the transaction (D7). */
export function auditSessionPurge(db: Database.Database, rows: readonly SessionRowRef[], purge: PurgeResult,
  context: DeletionContext): void {
  const action = auditActionFor(context.reason);
  for (const row of rows) {
    recordStrictAuditOnConnection(db, action, {
      userId: USER_REASONS.has(context.reason) ? context.actorUserId : null,
      ipAddress: context.request?.ipAddress ?? null,
      userAgent: context.request?.userAgent ?? null,
      metadata: {
        reason: context.reason, sessionId: row.session_id, provider: row.provider, projectId: context.projectId,
        batchSize: rows.length, counts: purge.counts, peerRowsBlanked: purge.peer.blanked,
        peerRowsDeleted: purge.peer.deleted, transcript: context.transcript ?? null, opencode: context.opencode ?? null,
        ...(context.retentionDays === undefined ? {} : { retentionDays: context.retentionDays }),
      },
    });
  }
}

/** Ids of `rows` that any member stars, read inside the caller's transaction. */
function starredInTx(db: Database.Database, rows: readonly SessionRowRef[]): SessionRowRef[] {
  const ids = rows.map((row) => row.session_id);
  const starred = new Set((db.prepare(`SELECT DISTINCT session_id FROM starred_sessions WHERE session_id IN (${IDS_SQL})`)
    .all(JSON.stringify(ids)) as Array<{ session_id: string }>).map((row) => row.session_id));
  return rows.filter((row) => starred.has(row.session_id));
}

/**
 * ADR-259 F8/R9 and D9: a star found at row-delete time is recorded, never silent. A policy
 * delete whose transcript is already gone still deletes the row (`starred_during_delete`);
 * an absence delete of a starred row is the detector of a failed engine pin.
 */
function auditStarredRows(db: Database.Database, rows: readonly SessionRowRef[], context: DeletionContext): void {
  const action: AuditAction | null = context.reason === 'retention_policy' ? 'starred_during_delete'
    : context.reason === 'transcript_unlinked' ? 'starred_session_transcript_lost' : null;
  if (!action) return;
  for (const row of starredInTx(db, rows)) {
    recordStrictAuditOnConnection(db, action, {
      metadata: { reason: context.reason, sessionId: row.session_id, provider: row.provider },
    });
  }
}

function deleteWithPurge(db: Database.Database, rows: SessionRowRef[], context: DeletionContext): DeletionResult {
  const ids = rows.map((row) => row.session_id);
  auditStarredRows(db, rows, context);
  const purge = purgeSessionContent(db, ids);
  if (TOMBSTONE_REASONS.has(context.reason)) {
    sessionTombstonesDb.recordTombstones(rows.map((row) => ({
      sessionId: row.session_id, provider: row.provider ?? 'unknown', projectPath: row.project_path,
      sourcePath: row.jsonl_path, deletedBy: context.actorUserId,
    })));
  }
  removeRows(db, ids);
  auditSessionPurge(db, rows, purge, context);
  pending.push({ sessionIds: ids, purge });
  return { sessionIds: ids, queued: false, purge };
}

/**
 * Deletes the `sessions` rows matched by `selector` — the ONLY delete path for them.
 *
 * User and rollback reasons purge content, tombstone (user reasons) and audit in one
 * transaction; absence reasons delete the rows and queue their content for the grace
 * sweep. Composes inside a caller's transaction (savepoint); post-commit effects then
 * run at {@link flushSessionDeletionEffects}.
 */
export function deleteSessionRows(selector: SessionSelector, context: DeletionContext): DeletionResult {
  const db = getConnection();
  const run = db.transaction((): DeletionResult => {
    const rows = resolveRows(db, selector);
    if (rows.length === 0) return { sessionIds: [], queued: false, purge: null };
    if (ABSENCE_REASONS.has(context.reason)) {
      const ids = rows.map((row) => row.session_id);
      auditStarredRows(db, rows, context);
      removeRows(db, ids);
      enqueueAbsentSessions(db, ids, context.reason, Date.now());
      return { sessionIds: ids, queued: true, purge: null };
    }
    return deleteWithPurge(db, rows, context);
  });
  const result = run();
  flushSessionDeletionEffects(db);
  return result;
}

// ---------------------------------------------------------------- the grace sweep (D9)

export type PurgeSweepResult = { purged: number; reconnected: number; waiting: boolean };

/**
 * Purges the queued ids still absent at delete time; dequeues the ones that came back.
 * A queued id that is still running (unfinished turn, active or stuck lease) stays
 * queued, re-stamped behind the others, so it can never stall the batch (qa 2).
 */
function sweepBatch(db: Database.Database, due: readonly QueuedPurge[], nowMs: number): PurgeSweepResult {
  const ids = due.map((entry) => entry.sessionId);
  const present = new Set((db.prepare(`SELECT session_id FROM sessions WHERE session_id IN (${IDS_SQL})`)
    .all(JSON.stringify(ids)) as Array<{ session_id: string }>).map((row) => row.session_id));
  const busy = new Set(findBusySessionIdsInTx(db, JSON.stringify(ids.filter((id) => !present.has(id)))));
  dequeuePurges(db, ids.filter((id) => !busy.has(id)));
  if (busy.size > 0) deferPurges(db, [...busy], nowMs - ABSENCE_PURGE_GRACE_MS + PURGE_SWEEP_INTERVAL_MS);
  const absent = due.filter((entry) => !present.has(entry.sessionId) && !busy.has(entry.sessionId));
  if (absent.length === 0) return { purged: 0, reconnected: present.size, waiting: false };
  const purge = purgeSessionContent(db, absent.map((entry) => entry.sessionId));
  for (const reason of ['transcript_absent_prune', 'transcript_unlinked'] as const) {
    const rows = absent.filter((entry) => entry.reason === reason)
      .map((entry) => ({ session_id: entry.sessionId, provider: null, project_path: null, jsonl_path: null }));
    if (rows.length > 0) auditSessionPurge(db, rows, purge, { reason, actorUserId: null, projectId: null });
  }
  pending.push({ sessionIds: absent.map((entry) => entry.sessionId), purge });
  return { purged: absent.length, reconnected: present.size, waiting: false };
}

/**
 * The scheduled sweep: purges queued absence deletes whose grace ended at `nowMs`.
 * Waits (purges nothing) while hard delete is not ready. Never throws.
 */
export function runSessionPurgeSweep(nowMs: number = Date.now(), limit = 500): PurgeSweepResult {
  if (!getHardDeleteReadiness().ready) return { purged: 0, reconnected: 0, waiting: true };
  const db = getConnection();
  try {
    const due = listDuePurges(db, nowMs, limit);
    if (due.length === 0) return { purged: 0, reconnected: 0, waiting: false };
    const result = db.transaction(() => sweepBatch(db, due, nowMs))();
    flushSessionDeletionEffects(db);
    return result;
  } catch (error) {
    console.error('[ADR-241] purge sweep failed', { error: error instanceof Error ? error.message : String(error) });
    return { purged: 0, reconnected: 0, waiting: true };
  }
}

// ---------------------------------------------------------------- sweep schedule

/** How often the grace sweep looks for due entries. */
export const PURGE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let sweepTimer: NodeJS.Timeout | null = null;

/** Starts the hourly grace sweep (first pass a minute after boot). Idempotent. */
export function startSessionPurgeSweepScheduler(): void {
  if (sweepTimer) return;
  // ADR-242 C-2: a degraded schema group skips the pass (one log line), never crashes boot or the process.
  const first = setTimeout(() => runSchemaGuardedTick('session-purge-sweep', runSessionPurgeSweep), 60_000);
  first.unref();
  sweepTimer = setInterval(() => runSchemaGuardedTick('session-purge-sweep', runSessionPurgeSweep),
    PURGE_SWEEP_INTERVAL_MS);
  sweepTimer.unref();
}

/** Stops the sweep (tests, shutdown). */
export function stopSessionPurgeSweepScheduler(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}
