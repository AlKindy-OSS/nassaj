/**
 * ADR-238 §3 read side of the notification inbox. Every list, count and read
 * applies one visibility rule: the row's message belongs to the row's session,
 * is not deleted, is younger than 90 days, and the caller is still an active
 * room member who passes the platform read gate (checked once per session per
 * request). Content (excerpt, title) is derived only after that check passes.
 * ADR-239 §6: a `chat_mention` row is visible while its turn has a session and
 * the caller can read that session; its excerpt is masked before the cut.
 */
import {
  CHAT_MENTION_INGRESS_SQL, getConnection, isChatPersonNotesFlagOn, isNoteNotifySchemaReady,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-239 M11: the history read's masking, applied before the cut.
import { maskSessionText } from '@/services/display-secret-mask.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-238/ADR-210: the one masked display-title pipeline (same as the sidebar).
import { displaySessionTitle } from '@/services/session-title-text.js';

import { canUseSession, isMainChatMentionsReady } from './access.js';
import {
  CHAT_MENTION_NOTIFICATION_KIND, CHAT_NOTE_NOTIFICATION_KIND, MENTION_NOTIFICATION_KIND, pruneNotifications,
} from './notification-store.js';
import { internalSessionChatDb, isoUtcSql } from './repository.js';

export type NotificationItem = {
  id: number;
  kind: string;
  sessionId: string;
  /** Null for a `chat_mention` row (ADR-239): the main chat has no message id here. */
  messageId: string | null;
  sequence: number | null;
  /** The person note of a `chat_note` row (ADR-243); null for other kinds. */
  noteId: number | null;
  sessionTitle: string | null;
  actor: { userId: number; username: string | null } | null;
  excerpt: string;
  createdAt: string;
  readAt: string | null;
};
export type NotificationPage = { items: NotificationItem[]; nextCursor: number | null };

type Row = {
  id: number; kind: string; sessionId: string; messageId: string | null; sequence: number | null;
  noteId: number | null; actorUserId: number | null; actorName: string | null; body: string; customName: string | null;
  createdAt: string; readAt: string | null;
};

const CHUNK = 100;
const EXCERPT_GRAPHEMES = 140;
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const RECENT = "n.created_at >= datetime('now','-90 days')";

/**
 * SQL half of `visibleTo` (binds: user id). Room rows join their live message;
 * chat rows (ADR-239, only while main-chat mentions are ready) join their turn.
 * `sessionId`, `body`, `messageId` and `sequence` are selected per kind.
 */
type Visible = { from: string; where: string; session: string; body: string; noteId: string };
const ROOM_ONLY: Visible = {
  from: `FROM session_internal_notifications n
  JOIN session_internal_messages x ON x.id=n.message_id AND x.session_id=n.room_session_id`,
  where: `n.user_id=? AND n.kind='${MENTION_NOTIFICATION_KIND}' AND x.deleted_at IS NULL AND ${RECENT}`,
  session: 'n.room_session_id',
  body: 'x.body',
  noteId: 'NULL',
};
const WITH_CHAT: Visible = {
  from: `FROM session_internal_notifications n
  LEFT JOIN session_internal_messages x ON n.kind='${MENTION_NOTIFICATION_KIND}' AND x.id=n.message_id
    AND x.session_id=n.room_session_id
  ${CHAT_MENTION_INGRESS_SQL.join}`,
  where: `n.user_id=? AND ${RECENT} AND ((n.kind='${MENTION_NOTIFICATION_KIND}' AND x.id IS NOT NULL
    AND x.deleted_at IS NULL) OR (n.kind='${CHAT_MENTION_NOTIFICATION_KIND}' AND ${CHAT_MENTION_INGRESS_SQL.sessionId} IS NOT NULL))`,
  session: `COALESCE(n.room_session_id, ${CHAT_MENTION_INGRESS_SQL.sessionId})`,
  body: `COALESCE(x.body, ${CHAT_MENTION_INGRESS_SQL.body})`,
  noteId: 'NULL',
};

/** ADR-243 §5: `chat_note` rows, visible while their note exists (the read gate follows in code). */
const ROOM_ROW = `(n.kind='${MENTION_NOTIFICATION_KIND}' AND x.id IS NOT NULL AND x.deleted_at IS NULL)`;
const CHAT_ROW = `(n.kind='${CHAT_MENTION_NOTIFICATION_KIND}' AND ${CHAT_MENTION_INGRESS_SQL.sessionId} IS NOT NULL)`;
const NOTE_ROW = `(n.kind='${CHAT_NOTE_NOTIFICATION_KIND}' AND nt.id IS NOT NULL)`;
const ROOM_JOIN = `FROM session_internal_notifications n
  LEFT JOIN session_internal_messages x ON n.kind='${MENTION_NOTIFICATION_KIND}' AND x.id=n.message_id
    AND x.session_id=n.room_session_id`;
const NOTE_JOIN = `LEFT JOIN session_chat_notes nt ON n.kind='${CHAT_NOTE_NOTIFICATION_KIND}' AND nt.id=n.note_id`;
const ROOM_WITH_NOTES: Visible = {
  from: `${ROOM_JOIN}\n  ${NOTE_JOIN}`,
  where: `n.user_id=? AND ${RECENT} AND (${ROOM_ROW} OR ${NOTE_ROW})`,
  session: 'COALESCE(n.room_session_id, nt.note_session)',
  body: 'COALESCE(x.body, nt.body)',
  noteId: 'n.note_id',
};
const WITH_NOTES: Visible = {
  from: `${ROOM_JOIN}\n  ${CHAT_MENTION_INGRESS_SQL.join}\n  ${NOTE_JOIN}`,
  where: `n.user_id=? AND ${RECENT} AND (${ROOM_ROW} OR ${CHAT_ROW} OR ${NOTE_ROW})`,
  session: `COALESCE(n.room_session_id, ${CHAT_MENTION_INGRESS_SQL.sessionId}, nt.note_session)`,
  body: `COALESCE(x.body, ${CHAT_MENTION_INGRESS_SQL.body}, nt.body)`,
  noteId: 'n.note_id',
};
const notesVisible = (): boolean => isChatPersonNotesFlagOn() && isNoteNotifySchemaReady();
const visible = (): Visible => {
  const chat = isMainChatMentionsReady();
  if (notesVisible()) return chat ? WITH_NOTES : ROOM_WITH_NOTES;
  return chat ? WITH_CHAT : ROOM_ONLY;
};

/**
 * Predicate half of `visibleTo`, memoised per kind and session for one request:
 * a room row needs an active room member, a chat row the session read gate.
 */
function readerOf(userId: number): (kind: string, sessionId: string) => boolean {
  const verdicts = new Map<string, boolean>();
  return (kind, sessionId) => {
    const key = `${kind}\u0000${sessionId}`;
    let allowed = verdicts.get(key);
    if (allowed === undefined) {
      allowed = kind === CHAT_MENTION_NOTIFICATION_KIND || kind === CHAT_NOTE_NOTIFICATION_KIND
        ? canUseSession(sessionId, userId, 'read')
        : Boolean(internalSessionChatDb.activeMember(sessionId, userId));
      verdicts.set(key, allowed);
    }
    return allowed;
  };
}

/** Panel excerpt: bidi controls removed, whitespace collapsed, cut at 140 graphemes with `…`. */
export function notificationExcerpt(body: string): string {
  const text = body.replace(BIDI_CONTROLS, '').replace(/\s+/g, ' ').trim();
  const parts = [...graphemes.segment(text)];
  if (parts.length <= EXCERPT_GRAPHEMES) return text;
  return `${parts.slice(0, EXCERPT_GRAPHEMES).map(part => part.segment).join('')}…`;
}

/** A chat row's full turn text is masked (M11) before the excerpt cut, so no secret prefix survives. */
const excerptOf = (row: Row): string => notificationExcerpt(row.kind !== MENTION_NOTIFICATION_KIND
  ? maskSessionText(row.body, row.sessionId)
  : row.body);

const toItem = (row: Row): NotificationItem => ({
  id: row.id,
  kind: row.kind,
  sessionId: row.sessionId,
  messageId: row.messageId,
  sequence: row.sequence,
  noteId: row.noteId ?? null,
  sessionTitle: displaySessionTitle(row.customName) || null,
  actor: row.actorUserId === null ? null : { userId: row.actorUserId, username: row.actorName },
  excerpt: excerptOf(row),
  createdAt: row.createdAt,
  readAt: row.readAt,
});

export const internalNotificationsDb = {
  /** Newest first from `id < before`, in chunks of 100, until `limit` visible rows or the rows run out. */
  list(userId: number, before: number | undefined, limit: number): NotificationPage {
    const canRead = readerOf(userId);
    const v = visible();
    const chunk = getConnection().prepare(`SELECT n.id, n.kind, ${v.session} sessionId, x.id messageId, x.sequence,
        ${v.noteId} noteId,
        n.actor_user_id actorUserId, a.username actorName, ${v.body} body, s.custom_name customName,
        ${isoUtcSql('n.created_at')} createdAt, ${isoUtcSql('n.read_at')} readAt
      ${v.from} LEFT JOIN users a ON a.id=n.actor_user_id LEFT JOIN sessions s ON s.session_id=${v.session}
      WHERE ${v.where} AND n.id < ? ORDER BY n.id DESC LIMIT ${CHUNK}`);
    const items: NotificationItem[] = [];
    let cursor = before ?? Number.MAX_SAFE_INTEGER;
    for (;;) {
      const rows = chunk.all(userId, cursor) as Row[];
      for (const row of rows) {
        if (!canRead(row.kind, row.sessionId)) continue;
        items.push(toItem(row));
        if (items.length === limit) return { items, nextCursor: row.id };
      }
      if (rows.length < CHUNK) return { items, nextCursor: null };
      cursor = rows[rows.length - 1].id;
    }
  },
  /** Unread visible rows: one GROUP BY kind and session query, then the predicate once per group. */
  unreadCount(userId: number): number {
    const canRead = readerOf(userId);
    const v = visible();
    const groups = getConnection().prepare(`SELECT n.kind, ${v.session} sessionId, count(*) n ${v.from}
      WHERE ${v.where} AND n.read_at IS NULL GROUP BY n.kind, ${v.session}`).all(userId) as
      Array<{ kind: string; sessionId: string; n: number }>;
    return groups.reduce((sum, group) => sum + (canRead(group.kind, group.sessionId) ? group.n : 0), 0);
  },
  /** Marks one visible row read (idempotent); false for any row the caller cannot see. */
  markRead(userId: number, id: number): boolean {
    const db = getConnection();
    const v = visible();
    const row = db.prepare(`SELECT n.kind, ${v.session} sessionId ${v.from} WHERE ${v.where} AND n.id=?`)
      .get(userId, id) as { kind: string; sessionId: string } | undefined;
    if (!row || !readerOf(userId)(row.kind, row.sessionId)) return false;
    db.prepare('UPDATE session_internal_notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE id=? AND user_id=?')
      .run(id, userId);
    return true;
  },
  /** Marks every unread row of the caller read, visible or not. */
  markAllRead(userId: number): void {
    getConnection().prepare(`UPDATE session_internal_notifications SET read_at=CURRENT_TIMESTAMP
      WHERE user_id=? AND read_at IS NULL`).run(userId);
  },
  /** Retention for one user (normally run inside each notification write for its recipients). */
  prune(userId: number): void {
    pruneNotifications(userId);
  },
};
