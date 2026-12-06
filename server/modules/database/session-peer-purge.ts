/**
 * ADR-241 D3 / ADR-219 amendment — relay rows of hard-deleted sessions.
 *
 * For every `peer_messages`/`peer_holds` row whose `from_session_id` or
 * `to_session_id` is in the delete set:
 *  - neither party survives (the other id is in the set or has no `sessions` row):
 *    the row is deleted (holds first; no FK between them);
 *  - the other party is alive: non-terminal messages → `failed`, `held` holds →
 *    `cancelled`, both with `cause='session_deleted'` (this state change, not the hash,
 *    is what blocks a late approval — L3); then the text and every hash of it go:
 *    `body=''`, `summary=NULL`, `body_sha256=sha256('')`, `approval_text_hash=NULL`,
 *    hold `reject_reason=NULL`. Kept: ref token, chain, hop, byte size, charged cost.
 *  - `bodySha256` is removed from the `peer_relay_hold_approved` audit rows of every
 *    touched hold/message, selected by `holdId`/`messageId` (qa R2-M2), not sessionId.
 *
 * Runs inside the purge transaction, before the `sessions` rows are deleted.
 */
import type Database from 'better-sqlite3';

/** sha256 of the empty string: the hash of a blanked body (readers map it to `bodyPurged`). */
export const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const SESSION_DELETED_CAUSE = 'session_deleted';

export type PeerPurgeResult = {
  blanked: number;
  deleted: number;
  /** Rows kept with a surviving party, for the post-commit refresh frame (L6). */
  survivingMessageIds: string[];
  survivingHoldIds: string[];
};

const IDS = 'SELECT value FROM json_each(?)';
const TOUCHES = `(from_session_id IN (${IDS}) OR to_session_id IN (${IDS}))`;
const DEAD = `(from_session_id IN (${IDS}) OR NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = from_session_id))
  AND (to_session_id IN (${IDS}) OR NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = to_session_id))`;

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

/** `column` of every row of `table` naming an id of the set (non-null only). */
function touchedIds(db: Database.Database, table: 'peer_messages' | 'peer_holds', column: 'id' | 'message_id', idsJson: string): string[] {
  return (db.prepare(`SELECT ${column} AS ref FROM ${table} WHERE ${TOUCHES}`).all(idsJson, idsJson) as Array<{ ref: string | null }>)
    .map((row) => row.ref).filter((ref): ref is string => typeof ref === 'string');
}

function survivingIds(db: Database.Database, table: 'peer_messages' | 'peer_holds', idsJson: string): string[] {
  return (db.prepare(`SELECT id FROM ${table} WHERE ${TOUCHES} AND NOT (${DEAD})`)
    .all(idsJson, idsJson, idsJson, idsJson) as Array<{ id: string }>).map((row) => row.id);
}

/** R2-M2: drop the body hash from the approval audit of every touched hold/message. */
function scrubApprovalAudit(db: Database.Database, holdIds: string[], messageIds: string[]): void {
  if ((holdIds.length === 0 && messageIds.length === 0) || !tableExists(db, 'audit_log')) return;
  db.prepare(`UPDATE audit_log SET metadata = json_remove(metadata, '$.bodySha256')
    WHERE action = 'peer_relay_hold_approved' AND json_valid(metadata)
      AND json_type(metadata, '$.bodySha256') IS NOT NULL
      AND (json_extract(metadata, '$.holdId') IN (${IDS}) OR json_extract(metadata, '$.messageId') IN (${IDS}))`)
    .run(JSON.stringify(holdIds), JSON.stringify(messageIds));
}

function blankMessages(db: Database.Database, ids: string[], nowMs: number): number {
  if (ids.length === 0) return 0;
  return db.prepare(`UPDATE peer_messages SET
      cause = CASE WHEN state IN ('queued', 'delivering', 'deferred_quota') THEN ? ELSE cause END,
      state = CASE WHEN state IN ('queued', 'delivering', 'deferred_quota') THEN 'failed' ELSE state END,
      body = '', summary = NULL, body_sha256 = ?, approval_text_hash = NULL, updated_at = ?
    WHERE id IN (${IDS})`).run(SESSION_DELETED_CAUSE, EMPTY_BODY_SHA256, nowMs, JSON.stringify(ids)).changes;
}

function blankHolds(db: Database.Database, ids: string[], nowMs: number): number {
  if (ids.length === 0) return 0;
  return db.prepare(`UPDATE peer_holds SET
      cause = CASE WHEN state = 'held' THEN ? ELSE cause END,
      state = CASE WHEN state = 'held' THEN 'cancelled' ELSE state END,
      body = '', summary = NULL, body_sha256 = ?, reject_reason = NULL, updated_at = ?
    WHERE id IN (${IDS})`).run(SESSION_DELETED_CAUSE, EMPTY_BODY_SHA256, nowMs, JSON.stringify(ids)).changes;
}

/** Blanks or deletes `peer_messages`/`peer_holds` rows naming any id of the set. */
export function purgePeerRows(db: Database.Database, idsJson: string, nowMs: number = Date.now()): PeerPurgeResult {
  const hasMessages = tableExists(db, 'peer_messages');
  const hasHolds = tableExists(db, 'peer_holds');
  const empty: PeerPurgeResult = { blanked: 0, deleted: 0, survivingMessageIds: [], survivingHoldIds: [] };
  if (!hasMessages && !hasHolds) return empty;
  const holdIds = hasHolds ? touchedIds(db, 'peer_holds', 'id', idsJson) : [];
  const promotedMessageIds = hasHolds ? touchedIds(db, 'peer_holds', 'message_id', idsJson) : [];
  const messageIds = hasMessages ? touchedIds(db, 'peer_messages', 'id', idsJson) : [];
  scrubApprovalAudit(db, holdIds, [...messageIds, ...promotedMessageIds]);
  const survivingHoldIds = hasHolds ? survivingIds(db, 'peer_holds', idsJson) : [];
  const survivingMessageIds = hasMessages ? survivingIds(db, 'peer_messages', idsJson) : [];
  let deleted = 0;
  if (hasHolds) deleted += db.prepare(`DELETE FROM peer_holds WHERE ${TOUCHES} AND ${DEAD}`).run(idsJson, idsJson, idsJson, idsJson).changes;
  if (hasMessages) deleted += db.prepare(`DELETE FROM peer_messages WHERE ${TOUCHES} AND ${DEAD}`).run(idsJson, idsJson, idsJson, idsJson).changes;
  const blanked = blankMessages(db, survivingMessageIds, nowMs) + blankHolds(db, survivingHoldIds, nowMs);
  return { blanked, deleted, survivingMessageIds, survivingHoldIds };
}
