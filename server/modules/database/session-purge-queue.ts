/**
 * ADR-241 D9 — the grace queue for absence-based deletes (P3 synchronizer prune,
 * P4 watcher unlink). The `sessions` row goes at once; the conversation's content
 * is purged by the sweep after {@link ABSENCE_PURGE_GRACE_MS}, unless the session is
 * re-indexed meanwhile (the transcript came back), which removes it from the queue.
 *
 * The queue holds ids only. Its column is named `queued_session_ref` so a rolled-back
 * release (which scans only `session_id`-named columns) never sees it as unclassified.
 */
import type Database from 'better-sqlite3';

/** Owner decision Q1 (default): purge vanished transcripts' content 24 h later, not at once. */
export const ABSENCE_PURGE_GRACE_MS = 24 * 60 * 60 * 1000;

export const SESSION_PURGE_QUEUE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS session_purge_queue (
  queued_session_ref TEXT PRIMARY KEY NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('transcript_absent_prune', 'transcript_unlinked')),
  queued_at_ms INTEGER NOT NULL CHECK (queued_at_ms >= 0)
)`;

export type AbsenceReason = 'transcript_absent_prune' | 'transcript_unlinked';
export type QueuedPurge = { sessionId: string; reason: AbsenceReason };

function queueExists(db: Database.Database): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_purge_queue'").get());
}

/** Queues `ids` (keeps the earliest queue time of an id already queued). Inside the caller's transaction. */
export function enqueueAbsentSessions(db: Database.Database, ids: readonly string[], reason: string, nowMs: number): void {
  if (!queueExists(db)) db.exec(SESSION_PURGE_QUEUE_TABLE_SQL);
  const insert = db.prepare('INSERT OR IGNORE INTO session_purge_queue (queued_session_ref, reason, queued_at_ms) VALUES (?, ?, ?)');
  for (const id of ids) insert.run(id, reason, nowMs);
}

/** Removes a re-indexed session from the queue; its metadata reconnects. Never throws. */
export function unqueueSessionPurge(db: Database.Database, sessionId: string): void {
  try {
    if (queueExists(db)) db.prepare('DELETE FROM session_purge_queue WHERE queued_session_ref = ?').run(sessionId);
  } catch (error) {
    console.error('[ADR-241] un-queue failed', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Queue entries whose grace ended at `nowMs`, oldest first. */
export function listDuePurges(db: Database.Database, nowMs: number, limit: number): QueuedPurge[] {
  if (!queueExists(db)) return [];
  return (db.prepare(`SELECT queued_session_ref AS sessionId, reason FROM session_purge_queue
    WHERE queued_at_ms <= ? ORDER BY queued_at_ms, queued_session_ref LIMIT ?`)
    .all(nowMs - ABSENCE_PURGE_GRACE_MS, limit)) as QueuedPurge[];
}

/** Drops queue rows once their purge ran (or the session came back). */
export function dequeuePurges(db: Database.Database, ids: readonly string[]): void {
  db.prepare('DELETE FROM session_purge_queue WHERE queued_session_ref IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
}

/** Re-stamps busy entries so they come due again later, behind the others (no head-of-queue stall). */
export function deferPurges(db: Database.Database, ids: readonly string[], queuedAtMs: number): void {
  db.prepare('UPDATE session_purge_queue SET queued_at_ms = ? WHERE queued_session_ref IN (SELECT value FROM json_each(?))')
    .run(Math.max(0, queuedAtMs), JSON.stringify(ids));
}
