/**
 * Starred (favorite/pinned) sessions repository.
 *
 * Persists a per-user star flag for a session so a user can mark conversations
 * they want to return to. Star is PER USER: the composite primary key
 * (user_id, session_id) means the same session can be starred by one user and
 * not another. All queries are parameterized; per-user reads and writes are scoped
 * by user_id. The only cross-user reads answer "starred by anyone?" for retention
 * (B-2032) and never reveal who starred.
 */

import { getConnection } from '@/modules/database/connection.js';
import { visibleHistoryPredicateSql } from '@/modules/database/repositories/hidden-history.sql.js';

export type StarredSessionRow = {
  sessionId: string;
  projectName: string | null;
  createdAt: string;
};

type StarredSessionDbRow = {
  session_id: string;
  project_name: string | null;
  created_at: string;
};

/** Hard response bound: stars are a convenience list, never an unbounded export. */
export const MAX_ACCESSIBLE_STARRED_SESSIONS = 500;

export const starredSessionsDb = {
  /**
   * Returns the user's starred sessions, newest star first. Each row carries the
   * sessionId and the projectName recorded when the star was created.
   */
  listStarredSessions(userId: number): StarredSessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT session_id, project_name, created_at
         FROM starred_sessions
         WHERE user_id = ?
         ORDER BY created_at DESC, session_id ASC`
      )
      .all(userId) as StarredSessionDbRow[];

    return rows.map((row) => ({
      sessionId: row.session_id,
      projectName: row.project_name,
      createdAt: row.created_at,
    }));
  },

  /**
   * Returns only stars whose target session is readable by this user.
   *
   * This is the set-based equivalent of the shared session `read` gate:
   * the session row must exist and either its project is active, or the user
   * has consent-bearing spawn/message attribution to the session. Keeping the
   * entire filter in one query avoids an authorization-query pair per star.
   * The deterministic order and hard cap bound response memory/latency without
   * widening the route contract with pagination that no client consumes.
   * Stars on conversations of removed harnesses are hidden, not deleted (ADR-229).
   */
  listAccessibleStarredSessions(userId: number): StarredSessionRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT ss.session_id, ss.project_name, ss.created_at
         FROM starred_sessions ss
         INNER JOIN sessions s ON s.session_id = ss.session_id
         WHERE ss.user_id = ?
           AND ${visibleHistoryPredicateSql('s.provider')}
           AND (
             EXISTS (
               SELECT 1
               FROM projects p
               WHERE p.project_path = s.project_path
                 AND p.isArchived = 0
             )
             OR EXISTS (
               SELECT 1
               FROM session_participants sp
               WHERE sp.session_id = s.session_id
                 AND sp.user_id = ?
                 AND sp.attribution = 'spawn'
             )
             OR EXISTS (
               SELECT 1
               FROM message_authors ma
               WHERE ma.session_id = s.session_id
                 AND ma.user_id = ?
             )
           )
         ORDER BY ss.created_at DESC, ss.session_id ASC
         LIMIT ?`
      )
      .all(userId, userId, userId, MAX_ACCESSIBLE_STARRED_SESSIONS) as StarredSessionDbRow[];

    return rows.map((row) => ({
      sessionId: row.session_id,
      projectName: row.project_name,
      createdAt: row.created_at,
    }));
  },

  /** True when the given session is starred by this user. */
  isStarred(userId: number, sessionId: string): boolean {
    const db = getConnection();
    const row = db
      .prepare(
        'SELECT 1 FROM starred_sessions WHERE user_id = ? AND session_id = ? LIMIT 1'
      )
      .get(userId, sessionId);
    return Boolean(row);
  },

  /**
   * True when ANY user has starred the session (B-2032). Retention never deletes a
   * conversation a member marked to keep; this answers only "kept", never "by whom".
   */
  isStarredByAnyUser(sessionId: string): boolean {
    const db = getConnection();
    const row = db
      .prepare('SELECT 1 FROM starred_sessions WHERE session_id = ? LIMIT 1')
      .get(sessionId);
    return Boolean(row);
  },

  /**
   * ADR-259 D8: true when a member OTHER than `userId` stars the session, so that
   * member's unstar exposes nothing to retention. Answers "kept", never "by whom".
   */
  isStarredByOtherUser(sessionId: string, userId: number): boolean {
    const db = getConnection();
    const row = db
      .prepare('SELECT 1 FROM starred_sessions WHERE session_id = ? AND user_id <> ? LIMIT 1')
      .get(sessionId, userId);
    return Boolean(row);
  },

  /**
   * ADR-259 D8 (F6): the existing conversations only `userId` stars, with the stored
   * dates retention judges them by. Removing that member cascades these stars away;
   * the caller counts the ones already past the retention period.
   */
  listSessionsStarredOnlyBy(userId: number): Array<{ session_id: string; updated_at: string | null; created_at: string | null; closed_at: string | null }> {
    const db = getConnection();
    return db
      .prepare(
        `SELECT s.session_id, s.updated_at, s.created_at,
                CASE WHEN c.session_id IS NOT NULL THEN COALESCE(c.closed_at, '') END AS closed_at
         FROM starred_sessions ss
         INNER JOIN sessions s ON s.session_id = ss.session_id
         LEFT JOIN closed_sessions c ON c.session_id = s.session_id
         WHERE ss.user_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM starred_sessions other
             WHERE other.session_id = ss.session_id AND other.user_id <> ss.user_id
           )`
      )
      .all(userId) as Array<{ session_id: string; updated_at: string | null; created_at: string | null; closed_at: string | null }>;
  },

  /**
   * Batched form of `isStarredByAnyUser` for a page of sessions, in one query.
   * An empty input yields an empty Set without touching the DB.
   */
  getSessionIdsStarredByAnyUser(sessionIds: string[]): Set<string> {
    if (sessionIds.length === 0) {
      return new Set<string>();
    }
    const db = getConnection();
    const placeholders = sessionIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT DISTINCT session_id FROM starred_sessions
         WHERE session_id IN (${placeholders})`
      )
      .all(...sessionIds) as { session_id: string }[];
    return new Set(rows.map((row) => row.session_id));
  },

  /**
   * Returns the subset of the given session ids that this user has starred, as a
   * Set, in a single query (avoids N+1 when flagging a page of sessions). An
   * empty input yields an empty Set without touching the DB.
   */
  getStarredSessionIds(userId: number, sessionIds: string[]): Set<string> {
    const starred = new Set<string>();
    if (sessionIds.length === 0) {
      return starred;
    }

    const db = getConnection();
    const placeholders = sessionIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT session_id FROM starred_sessions
         WHERE user_id = ? AND session_id IN (${placeholders})`
      )
      .all(userId, ...sessionIds) as { session_id: string }[];

    for (const row of rows) {
      starred.add(row.session_id);
    }
    return starred;
  },

  /**
   * Stars a session for a user. Idempotent: re-starring keeps the original
   * created_at and refreshes the stored project_name. Returns true (the session
   * is starred after the call).
   */
  star(userId: number, sessionId: string, projectName: string | null): boolean {
    const db = getConnection();
    db.prepare(
      `INSERT INTO starred_sessions (user_id, session_id, project_name)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id, session_id) DO UPDATE SET
         project_name = excluded.project_name`
    ).run(userId, sessionId, projectName);
    return true;
  },

  /**
   * Removes a user's star from a session. Idempotent: a no-op when not starred.
   * Returns false (the session is not starred after the call).
   */
  unstar(userId: number, sessionId: string): boolean {
    const db = getConnection();
    db.prepare('DELETE FROM starred_sessions WHERE user_id = ? AND session_id = ?').run(
      userId,
      sessionId
    );
    return false;
  },

  /**
   * Sets the star state explicitly. Returns the resulting starred state.
   */
  setStarred(
    userId: number,
    sessionId: string,
    starred: boolean,
    projectName: string | null
  ): boolean {
    return starred
      ? starredSessionsDb.star(userId, sessionId, projectName)
      : starredSessionsDb.unstar(userId, sessionId);
  },
};
