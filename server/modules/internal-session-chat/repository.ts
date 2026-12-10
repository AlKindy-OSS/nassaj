/**
 * Read-only store for ADR-187 rooms. This module intentionally knows no provider APIs.
 * T-2166 (owner decision 2026-12-10): the room is retired for writing; stored
 * rooms, messages and mentions stay readable and the tables are kept.
 */
import { getConnection } from '@/modules/database/index.js';

import { canUseSession } from './access.js';

export type InternalRole = 'owner' | 'member' | 'viewer';
const ACTIVE_USER_SQL = `u.is_active = 1 AND u.status = 'active'`;

/**
 * SQL projection of a stored CURRENT_TIMESTAMP column as ISO-8601 UTC with `Z`
 * (`2026-12-05T09:30:00Z`), so every client parses it as UTC. Only for output:
 * comparisons and ordering keep using the raw column. NULL stays NULL.
 */
export const isoUtcSql = (column: string) => `strftime('%Y-%m-%dT%H:%M:%SZ', ${column})`;

/** Client-facing message shape: camelCase, author name resolved, no idempotency fingerprint; times are ISO UTC `Z`. */
export type InternalMessageDto = {
  id: string;
  sequence: number;
  authorUserId: number | null;
  authorName: string | null;
  body: string;
  clientMessageId: string;
  createdAt: string;
  editedAt: string | null;
};

/** The ONE projection every list and deep-link payload is built from. */
const MESSAGE_DTO_SQL = `SELECT x.id, x.sequence, x.author_user_id AS authorUserId, u.username AS authorName,
    x.body, x.client_message_id AS clientMessageId, ${isoUtcSql('x.created_at')} AS createdAt, ${isoUtcSql('x.edited_at')} AS editedAt
  FROM session_internal_messages x LEFT JOIN users u ON u.id = x.author_user_id`;

export const internalSessionChatDb = {
  /** The caller's room view (counts, cursor, active members), for a current reader only. */
  roomFor(sessionId: string, userId: number) {
    if (!this.activeMember(sessionId, userId)) return undefined;
    const db = getConnection();
    const room = db.prepare(`SELECT r.session_id sessionId,r.membership_state membershipState,r.version,
      m.role,m.last_read_sequence lastReadSequence,
      (SELECT count(*) FROM session_internal_messages x WHERE x.session_id=r.session_id
        AND x.sequence>m.last_read_sequence AND x.deleted_at IS NULL) unreadCount,
      (SELECT count(*) FROM session_internal_message_mentions z
        JOIN session_internal_messages x ON x.id=z.message_id
        WHERE z.mentioned_user_id=m.user_id AND x.session_id=r.session_id
          AND x.sequence>m.last_read_sequence AND x.deleted_at IS NULL) unreadMentionCount
      FROM session_internal_rooms r JOIN session_internal_room_members m ON m.session_id=r.session_id
      WHERE r.session_id=? AND m.user_id=? AND r.membership_state='active'`)
      .get(sessionId, userId) as Record<string, unknown> | undefined;
    if (!room) return undefined;
    room.members = db.prepare(`SELECT m.user_id userId,u.username,m.role,${isoUtcSql('m.added_at')} addedAt,
        m.last_read_sequence lastReadSequence
      FROM session_internal_room_members m JOIN users u ON u.id=m.user_id
      WHERE m.session_id=? AND ${ACTIVE_USER_SQL} ORDER BY m.role='owner' DESC,m.added_at`).all(sessionId);
    return room;
  },
  /** Role of an active room member who ALSO passes the platform session read gate. */
  activeMember(sessionId: string, userId: number): InternalRole | undefined {
    const row = getConnection().prepare(`SELECT m.role FROM session_internal_rooms r
      JOIN session_internal_room_members m ON m.session_id=r.session_id
      WHERE r.session_id=? AND m.user_id=? AND r.membership_state='active'`)
      .get(sessionId, userId) as { role: InternalRole } | undefined;
    return row && canUseSession(sessionId, userId, 'read') ? row.role : undefined;
  },
  /** Newest-first page of live messages below `before`, for a current reader only. */
  list(sessionId: string, userId: number, before: number | undefined, limit: number) {
    if (!this.activeMember(sessionId, userId)) return undefined;
    return getConnection().prepare(`${MESSAGE_DTO_SQL} WHERE x.session_id=? AND x.deleted_at IS NULL
        AND x.sequence < COALESCE(?,9223372036854775807) ORDER BY x.sequence DESC LIMIT ?`)
      .all(sessionId, before ?? null, limit) as InternalMessageDto[];
  },
  /** Deep-link lookup (§6): one live message of THIS session, for a current reader only. */
  findInRoom(sessionId: string, userId: number, messageId: string): InternalMessageDto | undefined {
    if (!this.activeMember(sessionId, userId)) return undefined;
    return getConnection().prepare(`${MESSAGE_DTO_SQL} WHERE x.id=? AND x.session_id=? AND x.deleted_at IS NULL`)
      .get(messageId, sessionId) as InternalMessageDto | undefined;
  },
};
