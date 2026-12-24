/**
 * A member's `opencode.db` with the columns the relay reads and the message shapes OpenCode
 * 1.19.6 writes (measured with the real binary, ADR-280), in the store that member's turns use.
 */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { getConnection, sessionsDb } from '@/modules/database/index.js';

export type StoredPart = Record<string, unknown>;
let sequence = 0;
let clock = 0;

/** Strictly rising milliseconds, as message times in one store are. */
const nextTime = () => { clock = Math.max(clock + 1, Date.now()); return clock; };

/** The opencode.db under a member's isolated tree, or the server's old shared one (null). */
export function openCodeDbPath(home: string, userId: number | null): string {
  const root = userId === null ? home : path.join(home, '.nassaj-users', String(userId));
  return path.join(root, '.local', 'share', 'opencode', 'opencode.db');
}

function withDb<T>(file: string, work: (db: Database.Database) => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);`);
    return work(db);
  } finally {
    db.close();
  }
}

/** One stored message and its parts. */
export function storeMessage(file: string, sessionId: string, info: StoredPart, parts: StoredPart[]): void {
  withDb(file, (db) => {
    const id = `msg_${String(++sequence).padStart(8, '0')}`;
    const at = nextTime();
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(id, sessionId, at, at, JSON.stringify(info));
    parts.forEach((part, i) => db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
      .run(`prt_${id}_${i}`, id, sessionId, at, at, JSON.stringify(part)));
  });
}

export const text = (value: string, extra: StoredPart = {}): StoredPart => ({ type: 'text', text: value, ...extra });
export const storeUser = (file: string, sessionId: string, value: string, extra: StoredPart = {}) =>
  storeMessage(file, sessionId, { role: 'user' }, [text(value, extra)]);
export const storeAnswer = (file: string, sessionId: string, value: string | null, info: StoredPart = { finish: 'stop' }) =>
  storeMessage(file, sessionId, { role: 'assistant', ...info }, value === null ? [] : [text(value)]);

export const storedTexts = (file: string): string[] => withDb(file, (db) =>
  (db.prepare('SELECT data FROM part').all() as Array<{ data: string }>).map((row) => String(JSON.parse(row.data).text)));

/** An OpenCode conversation of `owner` in `file`, as nassaj lists it (no transcript path). */
export function addOpenCodeSession(file: string, input: { sessionId: string; owner: number; project: string; attribution?: string }): void {
  withDb(file, (db) => db.prepare('INSERT INTO session (id) VALUES (?)').run(input.sessionId));
  storeUser(file, input.sessionId, 'an old question');
  storeAnswer(file, input.sessionId, 'an old answer');
  sessionsDb.createSession(input.sessionId, 'opencode', input.project, input.sessionId);
  getConnection().prepare(`INSERT INTO session_participants (session_id, user_id, role, attribution)
    VALUES (?, ?, 'owner', ?)`).run(input.sessionId, input.owner, input.attribution ?? 'spawn');
}
