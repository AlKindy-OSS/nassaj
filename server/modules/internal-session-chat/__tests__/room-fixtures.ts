/**
 * Test-only seeding for the retired team room (T-2166). The room is read-only in
 * the product, so tests store rooms, grants, messages, mentions and
 * `internal_mention` notifications directly in the ADR-187/238 tables, the way
 * rows written before the retirement look in an existing install.
 */
import crypto from 'node:crypto';

import { getConnection } from '@/modules/database/index.js';

type Role = 'owner' | 'member' | 'viewer';
/** Stored idempotency fingerprint of every seeded message; it must never reach a client. */
export const FINGERPRINT = 'seeded-request-fingerprint';

/** An active room on `sessionId` owned by `ownerId`, plus the given grants. */
export function seedRoom(sessionId: string, ownerId: number, grants: Array<[number, Role]> = []): void {
  const db = getConnection();
  db.prepare('INSERT INTO session_internal_rooms(session_id,created_by) VALUES(?,?)').run(sessionId, ownerId);
  const grant = db.prepare(`INSERT INTO session_internal_room_members(session_id,user_id,role,added_by)
    VALUES(?,?,?,?) ON CONFLICT(session_id,user_id) DO UPDATE SET role=excluded.role`);
  grant.run(sessionId, ownerId, 'owner', ownerId);
  for (const [userId, role] of grants) grant.run(sessionId, userId, role, ownerId);
}

/** Options for one stored message: who it mentions and who got a notification row. */
export type StoredMessageOptions = { mentions?: number[]; notify?: number[] };

/**
 * Stores one message at the room's next sequence with its mention rows and an
 * `internal_mention` notification for each id in `notify` (default: `mentions`).
 */
export function storeRoomMessage(
  sessionId: string,
  authorId: number,
  body: string,
  { mentions = [], notify = mentions }: StoredMessageOptions = {},
): { id: string; sequence: number } {
  const db = getConnection();
  return db.transaction(() => {
    const { sequence } = db.prepare(`UPDATE session_internal_rooms SET next_sequence=next_sequence+1,
      version=version+1 WHERE session_id=? RETURNING next_sequence-1 sequence`).get(sessionId) as { sequence: number };
    const id = crypto.randomUUID();
    db.prepare(`INSERT INTO session_internal_messages(id,session_id,sequence,author_user_id,body,client_message_id,
      request_fingerprint) VALUES(?,?,?,?,?,?,?)`).run(id, sessionId, sequence, authorId, body, `seed-${id}`, FINGERPRINT);
    const mention = db.prepare('INSERT INTO session_internal_message_mentions(message_id,mentioned_user_id) VALUES(?,?)');
    for (const userId of mentions) mention.run(id, userId);
    const notification = db.prepare(`INSERT INTO session_internal_notifications(user_id,kind,room_session_id,message_id,
      actor_user_id) VALUES(?,'internal_mention',?,?,?)`);
    for (const userId of notify) notification.run(userId, sessionId, id, authorId);
    return { id, sequence };
  })();
}
