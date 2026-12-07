/**
 * ADR-238 §1: server-authoritative mention detection. The stored body alone
 * decides who is mentioned; a client-supplied id list is never consulted.
 */
import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/index.js';

/** An `@` at the start or after a non letter/digit/underscore (so `mail@host` is not a mention). */
export const MENTION_TOKEN_PATTERN = /(?<![\p{L}\p{N}_])@([^\s@]+)/gu;
/**
 * Most distinct `@` tokens read from one body (B-1873: tokens, not candidate
 * names, so `@sara,` costs one slot although it yields two names), and most
 * recipients per message.
 */
export const MAX_MENTIONS = 50;
const TRAILING_PUNCTUATION = /[^\p{L}\p{N}_]+$/u;
const ACTIVE_USER_SQL = `u.is_active = 1 AND u.status = 'active'`;

/**
 * Distinct candidate names in order of appearance, read from the first
 * MAX_MENTIONS distinct tokens (so at most 2 × MAX_MENTIONS names). Each token
 * yields the name as written and, when different, the name with trailing
 * punctuation stripped (`@sara,` → `sara,` and `sara`). Names keep their case:
 * folding happens in SQL only (see matchRoomMembers).
 */
export function mentionCandidates(body: string): string[] {
  const tokens = new Set<string>();
  const names = new Set<string>();
  for (const match of body.matchAll(MENTION_TOKEN_PATTERN)) {
    const written = match[1];
    if (!tokens.has(written) && tokens.size >= MAX_MENTIONS) break;
    tokens.add(written);
    for (const name of [written, written.replace(TRAILING_PUNCTUATION, '')]) {
      if (name) names.add(name);
    }
  }
  return [...names];
}

/** Per-connection result of the idx_users_username_lower probe (once per process and database). */
const lowerIndexProbe = new WeakMap<Database, boolean>();

function hasUsernameLowerIndex(db: Database): boolean {
  let present = lowerIndexProbe.get(db);
  if (present === undefined) {
    present = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='index'
      AND name='idx_users_username_lower'`).get());
    lowerIndexProbe.set(db, present);
  }
  return present;
}

/** Forgets the index probe; for tests that add or drop the index on a live connection. */
export function resetUsernameIndexProbe(): void {
  const db = getConnection();
  lowerIndexProbe.delete(db);
}

/**
 * Room members of `sessionId` whose active account name matches a candidate:
 * case-insensitive when idx_users_username_lower guarantees uniqueness, exact
 * otherwise. The author is dropped and ids are deduped.
 *
 * B-1873: the fold is SQLite's lower() on BOTH sides (column and parameter),
 * the same function the unique index is built on. lower() folds ASCII only, so
 * `@SARA` finds `sara` while non-ASCII letters (`@Élise`, Arabic has no case)
 * match exactly. Never fold a side in JS (toLowerCase is Unicode-wide): the two
 * folds would disagree and could match a name the index does not keep unique.
 */
function matchRoomMembers(sessionId: string, authorId: number, names: string[]): number[] {
  const db = getConnection();
  const rows = db.prepare(`SELECT u.id FROM session_internal_room_members m JOIN users u ON u.id=m.user_id
    WHERE m.session_id=? AND ${ACTIVE_USER_SQL} AND ${usernameMatchSql(db, names)}`)
    .all(sessionId, ...names) as Array<{ id: number }>;
  return [...new Set(rows.map(row => row.id))].filter(id => id !== authorId);
}

/** `u.username` against `names`: lower() on both sides when the lower index exists, else exact (B-1873). */
function usernameMatchSql(db: Database, names: string[]): string {
  return hasUsernameLowerIndex(db)
    ? `lower(u.username) IN (${names.map(() => 'lower(?)').join(',')})`
    : `u.username IN (${names.map(() => '?').join(',')})`;
}

/**
 * ADR-239 §4 step 3: active accounts (any, not only room members) whose name
 * matches a candidate, with the same fold as matchRoomMembers; the author is
 * dropped and ids are deduped. The caller applies the session read gate.
 */
export function matchActiveUsers(authorId: number, names: string[]): number[] {
  if (names.length === 0) return [];
  const db = getConnection();
  const rows = db.prepare(`SELECT u.id FROM users u WHERE ${ACTIVE_USER_SQL} AND ${usernameMatchSql(db, names)}`)
    .all(...names) as Array<{ id: number }>;
  return [...new Set(rows.map(row => row.id))].filter(id => id !== authorId);
}

/**
 * ADR-243 §1 (N4): the active account named `name`, with the same lower() fold
 * as matchRoomMembers/matchActiveUsers (usernameMatchSql), or null.
 */
export function findActiveUserByName(name: string): { id: number; username: string } | null {
  const db = getConnection();
  const row = db.prepare(`SELECT u.id, u.username FROM users u WHERE ${ACTIVE_USER_SQL}
    AND ${usernameMatchSql(db, [name])} ORDER BY u.id LIMIT 1`).get(name) as { id: number; username: string } | undefined;
  return row ?? null;
}

/** SQLite lower(): folds ASCII A–Z only (never toLowerCase, which is Unicode-wide; B-1873). */
const sqliteLower = (value: string): string => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
const NAME_CHUNK = 500;

/**
 * ADR-243 qa M2: batch form of findActiveUserByName — one IN query per 500
 * distinct names, same fold (usernameMatchSql). Returns a lookup by name as
 * written; the key fold mirrors the SQL side exactly (SQLite lower() or exact).
 */
export function findActiveUsersByNames(names: readonly string[]): (name: string) => { id: number; username: string } | null {
  const db = getConnection();
  const folded = hasUsernameLowerIndex(db);
  const key = (value: string) => (folded ? sqliteLower(value) : value);
  const byKey = new Map<string, { id: number; username: string }>();
  const distinct = [...new Set(names)];
  for (let start = 0; start < distinct.length; start += NAME_CHUNK) {
    const chunk = distinct.slice(start, start + NAME_CHUNK);
    const rows = db.prepare(`SELECT u.id, u.username FROM users u WHERE ${ACTIVE_USER_SQL}
      AND ${usernameMatchSql(db, chunk)} ORDER BY u.id DESC`).all(...chunk) as Array<{ id: number; username: string }>;
    for (const row of rows) byKey.set(key(row.username), row);
  }
  return name => byKey.get(key(name)) ?? null;
}

/**
 * The mentioned user ids for a body sent by `authorId` in `sessionId`: tokens
 * first (no query when there are none), one IN query on the room members, then
 * `canRead` (the room + platform read gate) only on those matches.
 */
export function resolveMentions(
  sessionId: string,
  authorId: number,
  body: string,
  canRead: (userId: number) => boolean,
): number[] {
  const names = mentionCandidates(body);
  if (names.length === 0) return [];
  // A token's written and stripped names may match two members; keep the cap.
  return matchRoomMembers(sessionId, authorId, names).filter(canRead).slice(0, MAX_MENTIONS);
}
