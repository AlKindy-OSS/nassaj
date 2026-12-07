/**
 * ADR-243 §2–§3: storage of person notes. A note is a row of session_chat_notes
 * only; nothing here touches a provider, a turn or the history payload.
 */
import {
  getConnection, hasSessionChatNotesTable, isChatPersonNotesFlagOn, isNoteNotifySchemaReady,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-243 §5: bodies pass the display mask like history.
import { maskSessionText } from '@/services/display-secret-mask.js';

import { personMentionTokens } from '../../../shared/mention-code.js';
import { leadingPersonHandles } from '../../../shared/person-note-address.js';

import { canUseSession, isMentionNotificationsReady } from './access.js';
import { MAX_MENTIONS, findActiveUsersByNames, matchActiveUsers, mentionCandidates } from './mentions.js';
import { recordNoteNotifications } from './notification-store.js';
import { isoUtcSql } from './repository.js';

export type NoteDto = {
  id: number;
  sessionId: string;
  author: { userId: number; username: string | null } | null;
  addressees: Array<{ userId: number; username: string }>;
  body: string;
  clientMsgId: string;
  createdAt: string;
};

type NoteRow = {
  id: number; sessionId: string; authorUserId: number | null; authorName: string | null; body: string;
  clientMsgId: string; createdAt: string;
};

const SELECT_NOTE = `SELECT c.id, c.note_session sessionId, c.author_user_id authorUserId, u.username authorName,
  c.body, c.client_msg_id clientMsgId, ${isoUtcSql('c.created_at')} createdAt
  FROM session_chat_notes c LEFT JOIN users u ON u.id=c.author_user_id`;

/** ADR-243 H1 `notesReady`: the flag is on and the notes table exists. */
export function isPersonNotesReady(): boolean {
  try {
    return isChatPersonNotesFlagOn() && hasSessionChatNotesTable();
  } catch {
    return false;
  }
}

/** ADR-243 H1 `noteNotifyReady`: notifications served and the table in the third shape. */
export function isNoteNotifyReady(): boolean {
  return isMentionNotificationsReady() && isNoteNotifySchemaReady();
}

type UserLookup = ReturnType<typeof findActiveUsersByNames>;

/** Leading addressees as resolved now (names may change; the body is the record). */
function addresseesOf(body: string, authorId: number | null, lookup: UserLookup): NoteDto['addressees'] {
  const result: NoteDto['addressees'] = [];
  for (const handle of leadingPersonHandles(body).handles) {
    const user = lookup(handle);
    if (user && user.id !== authorId && !result.some(a => a.userId === user.id)) {
      result.push({ userId: user.id, username: user.username });
    }
  }
  return result;
}

/** One page of rows to DTOs: every leading handle of the page is resolved in one IN query (qa M2). */
function toDtos(rows: NoteRow[]): NoteDto[] {
  const lookup = findActiveUsersByNames(rows.flatMap(row => leadingPersonHandles(row.body).handles));
  return rows.map(row => ({
    id: row.id,
    sessionId: row.sessionId,
    author: row.authorUserId === null ? null : { userId: row.authorUserId, username: row.authorName },
    addressees: addresseesOf(row.body, row.authorUserId, lookup),
    body: maskSessionText(row.body, row.sessionId),
    clientMsgId: row.clientMsgId,
    createdAt: row.createdAt,
  }));
}
const toDto = (row: NoteRow): NoteDto => toDtos([row])[0];

/** Leading addressees plus other `@` tokens outside code that name readers of the session. */
function recipientsOf(sessionId: string, authorId: number, body: string, leading: number[]): number[] {
  const tokens = [...new Set(personMentionTokens(body))].slice(0, MAX_MENTIONS);
  const names = mentionCandidates(tokens.map(token => `@${token}`).join(' '));
  const others = matchActiveUsers(authorId, names).filter(userId => canUseSession(sessionId, userId, 'read'));
  return [...new Set([...leading, ...others])].slice(0, MAX_MENTIONS);
}

export type CreateNoteResult =
  | { kind: 'created'; note: NoteDto; notified: number[]; suppressed: number; mentioned: number }
  | { kind: 'duplicate'; note: NoteDto }
  | { kind: 'conflict' };

/** Inserts the note and its notifications in one immediate transaction. */
export function createNote(sessionId: string, authorId: number, body: string, clientMsgId: string,
  leading: number[]): CreateNoteResult {
  const db = getConnection();
  return db.transaction((): CreateNoteResult => {
    const existing = db.prepare(`${SELECT_NOTE} WHERE c.author_user_id=? AND c.client_msg_id=?`)
      .get(authorId, clientMsgId) as NoteRow | undefined;
    if (existing) return existing.sessionId === sessionId ? { kind: 'duplicate', note: toDto(existing) } : { kind: 'conflict' };
    const id = Number(db.prepare(`INSERT INTO session_chat_notes(note_session,author_user_id,body,client_msg_id)
      VALUES(?,?,?,?)`).run(sessionId, authorId, body, clientMsgId).lastInsertRowid);
    const recipients = recipientsOf(sessionId, authorId, body, leading);
    const result = isNoteNotifyReady() && recipients.length > 0
      ? recordNoteNotifications(id, authorId, recipients) : { notified: [], suppressed: 0 };
    const row = db.prepare(`${SELECT_NOTE} WHERE c.id=?`).get(id) as NoteRow;
    return { kind: 'created', note: toDto(row), ...result, mentioned: recipients.length };
  }).immediate();
}

export type NotePage = { items: NoteDto[]; hasMore: boolean };

/** `after` → oldest first above it; else the newest `limit` below `before`; always ascending. */
export function listNotes(sessionId: string, page: { after?: number; before?: number; limit: number }): NotePage {
  const db = getConnection();
  const take = page.limit + 1;
  const rows = page.after !== undefined
    ? db.prepare(`${SELECT_NOTE} WHERE c.note_session=? AND c.id>? ORDER BY c.id ASC LIMIT ?`)
      .all(sessionId, page.after, take) as NoteRow[]
    : (db.prepare(`${SELECT_NOTE} WHERE c.note_session=? AND c.id<? ORDER BY c.id DESC LIMIT ?`)
      .all(sessionId, page.before ?? Number.MAX_SAFE_INTEGER, take) as NoteRow[]).reverse();
  const hasMore = rows.length > page.limit;
  const items = page.after !== undefined ? rows.slice(0, page.limit) : rows.slice(rows.length - Math.min(rows.length, page.limit));
  return { items: toDtos(items), hasMore };
}
