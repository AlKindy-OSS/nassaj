/**
 * ADR-239 §4/§6: the only reads and writes of message_coordination_ingress that
 * main-chat mention notifications need. Kept in the database layer so the team
 * chat module (ADR-187) never names the model ingress table itself.
 */
import { getConnection } from '@/modules/database/connection.js';

/** A started turn as the mention resolver sees it (text, author, origin, resolution state). */
export type ChatMentionTurn = {
  id: number; sessionId: string | null; userId: number; content: string; origin: string | null;
  resolvedAt: string | null; acceptedAt: string | null;
};

/**
 * Inbox SQL fragments over the alias `i` (ADR-239 §6): the turn of a
 * `chat_mention` row, its session and its full text (masked by the caller).
 */
export const CHAT_MENTION_INGRESS_SQL = Object.freeze({
  join: "LEFT JOIN message_coordination_ingress i ON n.kind='chat_mention' AND i.id=n.ingress_id",
  sessionId: 'i.session_id',
  body: 'i.canonical_content',
});

export const chatMentionIngressDb = {
  /** The turn with ingress row `id`, or undefined. */
  read(id: number): ChatMentionTurn | undefined {
    return getConnection().prepare(`SELECT id, session_id sessionId, user_id userId, canonical_content content,
        mention_origin origin, mention_resolved_at resolvedAt, accepted_at acceptedAt
      FROM message_coordination_ingress WHERE id=?`).get(id) as ChatMentionTurn | undefined;
  },
  /** Stamps the turn resolved; true only for the first caller (run inside the resolver's transaction). */
  stampResolved(id: number): boolean {
    return Boolean(getConnection().prepare(`UPDATE message_coordination_ingress SET mention_resolved_at=?
      WHERE id=? AND mention_resolved_at IS NULL RETURNING id`).get(new Date().toISOString(), id));
  },
  /**
   * Started interactive turns not yet resolved and accepted at or after
   * `cutoffIso` (an ISO string computed in JS: `accepted_at` is ISO with `T`,
   * so it compares lexically with another ISO string, never with datetime()).
   */
  unresolvedInteractiveIds(cutoffIso: string, limit: number): number[] {
    return (getConnection().prepare(`SELECT id FROM message_coordination_ingress
      WHERE mention_origin='interactive' AND mention_resolved_at IS NULL AND accepted_at IS NOT NULL
        AND accepted_at >= ? ORDER BY id LIMIT ?`).all(cutoffIso, limit) as Array<{ id: number }>).map(row => row.id);
  },
  /** Stamps every unresolved interactive turn accepted before `cutoffIso` resolved with nobody; returns how many. */
  abandonUnresolvedBefore(cutoffIso: string): number {
    return getConnection().prepare(`UPDATE message_coordination_ingress SET mention_resolved_at=?
      WHERE mention_origin='interactive' AND mention_resolved_at IS NULL AND accepted_at IS NOT NULL
        AND accepted_at < ?`).run(new Date().toISOString(), cutoffIso).changes;
  },
};
