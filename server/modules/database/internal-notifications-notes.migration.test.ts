/**
 * ADR-243 §2 (H3, N3): the third notification shape. From the ADR-238 and the
 * ADR-239 shapes, `chat_mention` and `internal_mention` rows, their ids and
 * every `read_at` survive; a failed rebuild keeps the previous shape.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  CHAT_MENTION_REBUILD_STEPS, isChatMentionsSchemaReady, isNoteNotifySchemaReady, resetChatMentionsSchemaProbe,
} from '@/modules/database/internal-notifications-chat.migration.js';
import { migrateInternalSessionChat, migrateMessageCoordination } from '@/modules/database/migrations.js';
import { INTERNAL_SESSION_CHAT_SCHEMA_SQL } from '@/modules/database/schema.js';

const ON = { NASSAJ_INTERNAL_SESSION_CHAT_ENABLED: '1' } as NodeJS.ProcessEnv;

/** The ADR-239 release shape, verbatim (the rebuild source this ADR adds). */
const ADR239_SHAPE = `CREATE TABLE session_internal_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  room_session_id TEXT REFERENCES session_internal_rooms(session_id) ON DELETE CASCADE,
  message_id TEXT REFERENCES session_internal_messages(id) ON DELETE CASCADE,
  ingress_id INTEGER REFERENCES message_coordination_ingress(id) ON DELETE CASCADE,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  read_at TEXT,
  UNIQUE(user_id, kind, message_id),
  CHECK ((kind='internal_mention' AND message_id IS NOT NULL AND room_session_id IS NOT NULL AND ingress_id IS NULL)
      OR (kind='chat_mention' AND message_id IS NULL AND room_session_id IS NULL AND ingress_id IS NOT NULL))
)`;

const n = (db: Database.Database, sql: string) => (db.prepare(sql).get() as { n: number }).n;
const columnsOf = (db: Database.Database) =>
  (db.prepare("SELECT name FROM pragma_table_info('session_internal_notifications')").all() as Array<{ name: string }>)
    .map(row => row.name);
const shapeOf = (db: Database.Database) =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE name='session_internal_notifications'").get() as { sql: string }).sql;
const snapshot = (db: Database.Database) => db.prepare(`SELECT id,user_id,kind,room_session_id,message_id,ingress_id,
  actor_user_id,created_at,read_at FROM session_internal_notifications ORDER BY id`).all();

function base(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY);`);
  migrateMessageCoordination(db);
  db.exec(`${INTERNAL_SESSION_CHAT_SCHEMA_SQL}
    INSERT INTO users(id) VALUES (1),(2),(3);
    INSERT INTO sessions(session_id) VALUES ('s');
    INSERT INTO session_internal_rooms(session_id, created_by) VALUES ('s', 1);
    INSERT INTO session_internal_messages(id,session_id,sequence,author_user_id,body,client_message_id,
      request_fingerprint) VALUES ('m1','s',1,1,'hi','c1','f'),('m2','s',2,1,'hi','c2','f');`);
  return db;
}

/** ADR-239 shape with 2 room rows and 3 chat rows (mixed read state), sequence ahead of max(id). */
function adr239Database(): Database.Database {
  const db = base();
  db.exec('DROP TABLE session_internal_notifications');
  db.exec(ADR239_SHAPE);
  const ingress = db.prepare(`INSERT INTO message_coordination_ingress(session_id,client_msg_id,user_id,provider,
    canonical_content,content_hash,request_fingerprint,coordination_level,created_at)
    VALUES('s',?,1,'claude','@x hi','h','f','direct','t')`);
  for (const key of ['k1', 'k2', 'k3']) ingress.run(key);
  db.exec(`INSERT INTO session_internal_notifications(user_id,kind,room_session_id,message_id,actor_user_id,read_at)
      VALUES (2,'internal_mention','s','m1',1,NULL),(3,'internal_mention','s','m2',1,'2026-11-01 10:00:00');
    INSERT INTO session_internal_notifications(user_id,kind,ingress_id,actor_user_id,read_at)
      VALUES (2,'chat_mention',1,1,'2026-11-02 10:00:00'),(3,'chat_mention',2,1,NULL),(2,'chat_mention',3,1,NULL);
    INSERT INTO session_internal_notifications(user_id,kind,ingress_id,actor_user_id) VALUES (3,'chat_mention',3,1);
    DELETE FROM session_internal_notifications WHERE id=6;`);
  resetChatMentionsSchemaProbe();
  return db;
}

const counts = (db: Database.Database) => ({
  chat: n(db, "SELECT count(*) n FROM session_internal_notifications WHERE kind='chat_mention'"),
  room: n(db, "SELECT count(*) n FROM session_internal_notifications WHERE kind='internal_mention'"),
  read: n(db, 'SELECT count(*) n FROM session_internal_notifications WHERE read_at IS NOT NULL'),
});

test('ADR-239 shape → third shape: chat_mention and internal_mention rows, ids and read_at preserved', () => {
  const db = adr239Database();
  try {
    const before = snapshot(db);
    assert.deepEqual(counts(db), { chat: 3, room: 2, read: 2 });
    assert.equal(isNoteNotifySchemaReady(db), false);
    migrateInternalSessionChat(db, ON);
    assert.ok(columnsOf(db).includes('note_id'));
    assert.deepEqual(snapshot(db), before, 'every row, id and read_at kept');
    assert.equal(isNoteNotifySchemaReady(db), true);
    assert.equal(isChatMentionsSchemaReady(db), true);
    db.exec(`INSERT INTO session_chat_notes(note_session,author_user_id,body,client_msg_id) VALUES('s',1,'@x hi','c')`);
    const row = db.prepare(`INSERT INTO session_internal_notifications(user_id,kind,note_id,actor_user_id)
      VALUES(2,'chat_note',1,1)`).run();
    assert.equal(row.lastInsertRowid, 7, 'AUTOINCREMENT carried over (id 6 never reused)');
    assert.throws(() => db.prepare(`INSERT INTO session_internal_notifications(user_id,kind,note_id)
      VALUES(3,'chat_mention',1)`).run(), /CHECK/);
    assert.throws(() => db.prepare(`INSERT INTO session_internal_notifications(user_id,kind)
      VALUES(3,'chat_note')`).run(), /CHECK/);
    db.exec('DELETE FROM session_chat_notes');
    assert.equal(n(db, "SELECT count(*) n FROM session_internal_notifications WHERE kind='chat_note'"), 0, 'cascade');
  } finally { db.close(); }
});

test('ADR-238 shape → third shape keeps room rows; rerun is a no-op', () => {
  const db = base();
  try {
    db.exec(`INSERT INTO session_internal_notifications(user_id,kind,room_session_id,message_id,actor_user_id,read_at)
      VALUES (2,'internal_mention','s','m1',1,'2026-11-01 10:00:00'),(3,'internal_mention','s','m2',1,NULL)`);
    resetChatMentionsSchemaProbe();
    migrateInternalSessionChat(db, ON);
    assert.deepEqual(counts(db), { chat: 0, room: 2, read: 1 });
    assert.ok(columnsOf(db).includes('note_id'));
    const shape = shapeOf(db);
    migrateInternalSessionChat(db, ON);
    assert.equal(shapeOf(db), shape);
    assert.deepEqual(counts(db), { chat: 0, room: 2, read: 1 });
  } finally { db.close(); }
});

test('N3: the notes table exists before the rebuild, even with the team chat off', () => {
  const db = adr239Database();
  try {
    migrateInternalSessionChat(db, { NASSAJ_INTERNAL_SESSION_CHAT_ENABLED: '0' } as NodeJS.ProcessEnv);
    assert.equal(n(db, "SELECT count(*) n FROM sqlite_master WHERE name='session_chat_notes'"), 1);
    assert.equal(columnsOf(db).includes('note_id'), false, 'flag off: no rebuild');
  } finally { db.close(); }
});

test('an injected failure at every step keeps the ADR-239 shape and every mention row', () => {
  for (const step of CHAT_MENTION_REBUILD_STEPS) {
    const db = adr239Database();
    const original = console.error;
    console.error = () => undefined;
    try {
      const before = snapshot(db);
      const shape = shapeOf(db);
      migrateInternalSessionChat(db, ON, { onRebuildStep: (at) => { if (at === step) throw new Error(at); } });
      assert.equal(shapeOf(db), shape, step);
      assert.deepEqual(snapshot(db), before, step);
      assert.equal(isNoteNotifySchemaReady(db), false, step);
      assert.equal(isChatMentionsSchemaReady(db), true, `${step}: chat mentions keep working`);
      assert.equal(n(db, "SELECT count(*) n FROM sqlite_master WHERE name='session_chat_notes'"), 1, `${step}: notes ok`);
    } finally { console.error = original; db.close(); }
  }
});

test('rollback: the ADR-239 release reads neither list nor count chat_note rows', () => {
  const db = adr239Database();
  try {
    migrateInternalSessionChat(db, ON);
    db.exec(`INSERT INTO session_chat_notes(note_session,author_user_id,body,client_msg_id) VALUES('s',1,'@x hi','c');
      INSERT INTO session_internal_notifications(user_id,kind,note_id,actor_user_id) VALUES(2,'chat_note',1,1);`);
    // The ADR-239 release's visibility predicate (notifications.ts WITH_CHAT, kinds named explicitly).
    const old = n(db, `SELECT count(*) n FROM session_internal_notifications n
      LEFT JOIN session_internal_messages x ON n.kind='internal_mention' AND x.id=n.message_id
      LEFT JOIN message_coordination_ingress i ON n.kind='chat_mention' AND i.id=n.ingress_id
      WHERE n.user_id=2 AND n.read_at IS NULL AND ((n.kind='internal_mention' AND x.id IS NOT NULL)
        OR (n.kind='chat_mention' AND i.session_id IS NOT NULL))`);
    assert.equal(old, 2, 'only the two pre-existing unread rows of user 2');
  } finally { db.close(); }
});
