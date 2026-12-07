/**
 * ADR-238 §2 write side of session_internal_notifications. Every function here
 * runs inside the caller's transaction (send / markRead) and stores ids only.
 */
import { getConnection } from '@/modules/database/index.js';

/** A team-room mention (ADR-238). */
export const MENTION_NOTIFICATION_KIND = 'internal_mention';
/** A main-chat mention (ADR-239); the row references the started turn's ingress row. */
export const CHAT_MENTION_NOTIFICATION_KIND = 'chat_mention';
/** A person note in the main chat (ADR-243); the row references session_chat_notes only. */
export const CHAT_NOTE_NOTIFICATION_KIND = 'chat_note';
/** Sender→recipient caps over rolling windows (M9). */
const HOURLY_CAP = 20;
const DAILY_CAP = 50;
/** Retention (M9): read rows beyond this are pruned oldest first. */
const READ_RETENTION = 500;
/** Retention (M9): unread rows beyond this are pruned oldest first. */
const UNREAD_RETENTION = 2000;

/** True while `actor` is under both rolling caps toward `userId`, counted across every kind (ADR-239). */
function underSenderCaps(userId: number, actor: number): boolean {
  const row = getConnection().prepare(`SELECT count(*) day,
      COALESCE(sum(created_at >= datetime('now','-1 hour')),0) hour
    FROM session_internal_notifications
    WHERE user_id=? AND actor_user_id=? AND created_at >= datetime('now','-1 day')`)
    .get(userId, actor) as { day: number; hour: number };
  return row.hour < HOURLY_CAP && row.day < DAILY_CAP;
}

/**
 * Applies the retention rules to one recipient, in order: anything past 90
 * days; read rows oldest first while more than 500 rows remain; unread rows
 * oldest first beyond 2000.
 */
export function pruneNotifications(userId: number): void {
  const db = getConnection();
  db.prepare(`DELETE FROM session_internal_notifications WHERE user_id=?
    AND created_at < datetime('now','-90 days')`).run(userId);
  const total = (db.prepare('SELECT count(*) n FROM session_internal_notifications WHERE user_id=?')
    .get(userId) as { n: number }).n;
  if (total > READ_RETENTION) {
    db.prepare(`DELETE FROM session_internal_notifications WHERE id IN (SELECT id FROM session_internal_notifications
      WHERE user_id=? AND read_at IS NOT NULL ORDER BY id LIMIT ?)`).run(userId, total - READ_RETENTION);
  }
  const unread = (db.prepare('SELECT count(*) n FROM session_internal_notifications WHERE user_id=? AND read_at IS NULL')
    .get(userId) as { n: number }).n;
  if (unread > UNREAD_RETENTION) {
    db.prepare(`DELETE FROM session_internal_notifications WHERE id IN (SELECT id FROM session_internal_notifications
      WHERE user_id=? AND read_at IS NULL ORDER BY id LIMIT ?)`).run(userId, unread - UNREAD_RETENTION);
  }
}

/**
 * Writes one notification per resolved recipient that is under the sender caps,
 * then prunes each recipient just written. Returns who was notified and how
 * many were suppressed by a cap.
 */
export function recordMentionNotifications(
  sessionId: string,
  messageId: string,
  actor: number,
  recipients: number[],
): { notified: number[]; suppressed: number } {
  const insert = getConnection().prepare(`INSERT INTO session_internal_notifications(user_id,kind,room_session_id,
    message_id,actor_user_id) VALUES(?,?,?,?,?) ON CONFLICT(user_id,kind,message_id) DO NOTHING`);
  return recordEach(actor, recipients,
    userId => insert.run(userId, MENTION_NOTIFICATION_KIND, sessionId, messageId, actor).changes);
}

/**
 * ADR-239: one `chat_mention` row per recipient under the shared caps,
 * referencing the turn's ingress row only (no body, excerpt or session copy).
 * Runs inside the resolver's transaction.
 */
export function recordChatMentionNotifications(
  ingressId: number,
  actor: number,
  recipients: number[],
): { notified: number[]; suppressed: number } {
  const insert = getConnection().prepare(`INSERT INTO session_internal_notifications(user_id,kind,ingress_id,
    actor_user_id) VALUES(?,?,?,?) ON CONFLICT(user_id, ingress_id) WHERE ingress_id IS NOT NULL DO NOTHING`);
  return recordEach(actor, recipients,
    userId => insert.run(userId, CHAT_MENTION_NOTIFICATION_KIND, ingressId, actor).changes);
}

/**
 * ADR-243 §3: one `chat_note` row per recipient under the shared caps,
 * referencing the note only. Runs inside the note's transaction.
 */
export function recordNoteNotifications(
  noteId: number,
  actor: number,
  recipients: number[],
): { notified: number[]; suppressed: number } {
  const insert = getConnection().prepare(`INSERT INTO session_internal_notifications(user_id,kind,note_id,
    actor_user_id) VALUES(?,?,?,?) ON CONFLICT(user_id, note_id) WHERE note_id IS NOT NULL DO NOTHING`);
  return recordEach(actor, recipients,
    userId => insert.run(userId, CHAT_NOTE_NOTIFICATION_KIND, noteId, actor).changes);
}

/** Inserts for each recipient under the caps, then prunes each one written. */
function recordEach(actor: number, recipients: number[], insert: (userId: number) => number) {
  const notified: number[] = [];
  let suppressed = 0;
  for (const userId of recipients) {
    if (!underSenderCaps(userId, actor)) {
      suppressed += 1;
      continue;
    }
    if (insert(userId) > 0) notified.push(userId);
  }
  for (const userId of notified) pruneNotifications(userId);
  return { notified, suppressed };
}

/** Room cursor (§3): marks the caller's unread rows in the session up to `sequence`; returns the count. */
export function markSessionNotificationsRead(sessionId: string, userId: number, sequence: number): number {
  return getConnection().prepare(`UPDATE session_internal_notifications SET read_at=CURRENT_TIMESTAMP
    WHERE user_id=? AND room_session_id=? AND read_at IS NULL AND message_id IN (
      SELECT id FROM session_internal_messages WHERE session_id=? AND sequence<=?)`)
    .run(userId, sessionId, sessionId, sequence).changes;
}
