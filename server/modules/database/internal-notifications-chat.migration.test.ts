/**
 * ADR-239 §5 (M4, M5, M12, I1, I2, I7): the additive rebuild of
 * session_internal_notifications that lets a row reference a main-chat turn.
 * Readiness is derived from the actual shape, never from a reported success.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { assertDeletionDependencies, DELETION_DEPENDENCIES } from '@/modules/database/deletion-dependency-manifest.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { isInternalSessionChatSchemaBlocked } from '@/modules/database/internal-session-chat-flag.js';
import {
  CHAT_MENTION_REBUILD_STEPS, isChatMentionsSchemaReady, resetChatMentionsSchemaProbe, splitStatements,
} from '@/modules/database/internal-notifications-chat.migration.js';
import { migrateInternalSessionChat, migrateMessageCoordination } from '@/modules/database/migrations.js';
import { stopReconcileScheduler } from '@/modules/database/project-reconcile.service.js';
import {
  INTERNAL_NOTIFICATIONS_CHAT_SHAPE_SQL, INTERNAL_NOTIFICATIONS_INDEXES_SQL, INTERNAL_SESSION_CHAT_SCHEMA_SQL,
  SESSION_CHAT_NOTES_SQL,
} from '@/modules/database/schema.js';

const ON = { NASSAJ_INTERNAL_SESSION_CHAT_ENABLED: '1' } as NodeJS.ProcessEnv;
const serverRoot = fileURLToPath(new URL('../..', import.meta.url));

const columnsOf = (db: Database.Database, table: string) =>
  (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>).map(row => row.name);
const shapeOf = (db: Database.Database) =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE name='session_internal_notifications'").get() as { sql: string }).sql;
const n = (db: Database.Database, sql: string) => (db.prepare(sql).get() as { n: number }).n;

/** The ADR-238 shape with rows (ids 1..7, the top two deleted so the sequence is ahead of max(id)). */
function adr238Database(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY);`);
  migrateMessageCoordination(db);
  db.exec(`${INTERNAL_SESSION_CHAT_SCHEMA_SQL}
    INSERT INTO users(id) VALUES (1),(2);
    INSERT INTO sessions(session_id) VALUES ('s');
    INSERT INTO session_internal_rooms(session_id, created_by) VALUES ('s', 1);`);
  const message = db.prepare(`INSERT INTO session_internal_messages(id,session_id,sequence,author_user_id,body,
    client_message_id,request_fingerprint) VALUES(?,'s',?,1,'hi',?,'f')`);
  const notify = db.prepare(`INSERT INTO session_internal_notifications(user_id,kind,room_session_id,message_id,
    actor_user_id,read_at) VALUES(2,'internal_mention','s',?,1,?)`);
  for (let index = 1; index <= 7; index += 1) {
    message.run(`m${index}`, index, `c${index}`);
    notify.run(`m${index}`, index % 2 ? null : '2026-01-01 00:00:00');
  }
  db.exec('DELETE FROM session_internal_notifications WHERE id IN (6,7)');
  resetChatMentionsSchemaProbe();
  return db;
}

test('from the ADR-238 shape with rows: new shape, ids, read state and sequence kept, readiness true', () => {
  const db = adr238Database();
  try {
    const before = db.prepare('SELECT id,user_id,kind,room_session_id,message_id,actor_user_id,created_at,read_at FROM session_internal_notifications ORDER BY id').all();
    assert.equal(isChatMentionsSchemaReady(db), false);
    migrateInternalSessionChat(db, ON);
    assert.ok(columnsOf(db, 'session_internal_notifications').includes('ingress_id'));
    assert.deepEqual(db.prepare('SELECT id,user_id,kind,room_session_id,message_id,actor_user_id,created_at,read_at FROM session_internal_notifications ORDER BY id').all(), before);
    assert.equal(isChatMentionsSchemaReady(db), true);
    db.exec(`INSERT INTO message_coordination_ingress(session_id,client_msg_id,user_id,provider,canonical_content,
      content_hash,request_fingerprint,coordination_level,created_at) VALUES('s','k',1,'claude','@x','h','f','direct','t')`);
    const inserted = db.prepare(`INSERT INTO session_internal_notifications(user_id,kind,ingress_id,actor_user_id)
      VALUES(2,'chat_mention',1,1)`).run();
    assert.equal(inserted.lastInsertRowid, 8, 'I7: AUTOINCREMENT never reuses ids 6 and 7');
    assert.throws(() => db.prepare(`INSERT INTO session_internal_notifications(user_id,kind,ingress_id)
      VALUES(2,'other',1)`).run(), /CHECK/, 'I1: kinds are named by the CHECK');
    for (const index of ['idx_internal_notifications_user_id', 'idx_internal_notifications_unread',
      'idx_internal_notifications_message', 'idx_internal_notifications_sender_cap',
      'idx_internal_notifications_ingress_user', 'idx_internal_notifications_ingress']) {
      assert.equal(n(db, `SELECT count(*) n FROM sqlite_master WHERE type='index' AND name='${index}'`), 1, index);
    }
    db.exec('DELETE FROM message_coordination_ingress');
    assert.equal(n(db, "SELECT count(*) n FROM session_internal_notifications WHERE kind='chat_mention'"), 0, 'cascade');
  } finally { db.close(); }
});

test('rerun is a no-op and the ADR-238 release read and write paths still work on the new shape', () => {
  const db = adr238Database();
  try {
    migrateInternalSessionChat(db, ON);
    const shape = shapeOf(db);
    migrateInternalSessionChat(db, ON);
    assert.equal(shapeOf(db), shape);
    db.exec(`INSERT INTO message_coordination_ingress(session_id,client_msg_id,user_id,provider,canonical_content,
      content_hash,request_fingerprint,coordination_level,created_at) VALUES('s','k',1,'claude','@x','h','f','direct','t');
      INSERT INTO session_internal_notifications(user_id,kind,ingress_id,actor_user_id) VALUES(2,'chat_mention',1,1);`);
    // The ADR-238 release's own insert (named columns) and list join (inner join on messages).
    db.exec(`INSERT INTO session_internal_messages(id,session_id,sequence,author_user_id,body,client_message_id,
      request_fingerprint) VALUES('m9','s',9,1,'x','c9','f');
      INSERT INTO session_internal_notifications(user_id,kind,room_session_id,message_id,actor_user_id)
      VALUES(2,'internal_mention','s','m9',1) ON CONFLICT(user_id,kind,message_id) DO NOTHING;`);
    const listed = db.prepare(`SELECT n.id FROM session_internal_notifications n
      JOIN session_internal_messages x ON x.id=n.message_id AND x.session_id=n.room_session_id WHERE n.user_id=2`).all();
    assert.equal(listed.length, 6, 'old reads see room rows only');
  } finally { db.close(); }
});

test('orphan rows are dropped and counted; a dangling actor becomes NULL', () => {
  const db = adr238Database();
  const logs: unknown[][] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { logs.push(args); };
  try {
    db.pragma('foreign_keys = OFF');
    db.exec(`INSERT INTO session_internal_messages(id,session_id,sequence,author_user_id,body,client_message_id,
      request_fingerprint) VALUES('m8','s',8,1,'x','c8','f');
      INSERT INTO session_internal_notifications(user_id,kind,room_session_id,message_id,actor_user_id)
      VALUES (2,'internal_mention','s','gone',1), (99,'internal_mention','s','m1',1), (2,'internal_mention','s','m8',77)`);
    db.pragma('foreign_keys = ON');
    migrateInternalSessionChat(db, ON);
    assert.equal(n(db, 'SELECT count(*) n FROM session_internal_notifications'), 6);
    assert.equal(n(db, 'SELECT count(*) n FROM session_internal_notifications WHERE actor_user_id IS NULL'), 1);
    assert.ok(logs.some(args => /CHAT_MENTIONS_REBUILD_ORPHANS/.test(String(args[0])) && (args[1] as any)?.dropped === 2));
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  } finally { console.log = original; db.close(); }
});

test('an injected failure at every step keeps the ADR-238 shape, boot continuing and readiness false', () => {
  for (const step of CHAT_MENTION_REBUILD_STEPS) {
    const db = adr238Database();
    const original = console.error;
    console.error = () => undefined;
    try {
      const before = shapeOf(db);
      assert.doesNotThrow(() => migrateInternalSessionChat(db, ON, { onRebuildStep: (at) => {
        if (at === step) throw new Error(`injected at ${at}`);
      } }), step);
      assert.equal(shapeOf(db), before, step);
      assert.equal(n(db, 'SELECT count(*) n FROM session_internal_notifications'), 5, step);
      assert.equal(n(db, "SELECT count(*) n FROM sqlite_master WHERE name='session_internal_notifications__new'"), 0, step);
      assert.equal(isChatMentionsSchemaReady(db), false, step);
      assert.equal(isInternalSessionChatSchemaBlocked(), false, `${step}: room chat keeps working`);
    } finally { console.error = original; db.close(); }
  }
});

test('a failure that killed the outer transaction is rethrown, never treated as applied', () => {
  const db = adr238Database();
  const original = console.error;
  console.error = () => undefined;
  try {
    assert.throws(() => migrateInternalSessionChat(db, ON, { onRebuildStep: (at) => {
      if (at !== 'copy') return;
      db.exec('ROLLBACK');
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    } }), /disk is full/);
  } finally { console.error = original; db.close(); }
});

/** A full startup database (every migration, as at boot). */
async function withStartupDatabase(run: (db: Database.Database) => void) {
  const previous = { path: process.env.DATABASE_PATH, flag: process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED };
  const directory = await mkdtemp('/var/tmp/chat-mentions-migration-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '1';
  try {
    await initializeDatabase();
    stopReconcileScheduler();
    run(getConnection());
  } finally {
    closeConnection();
    if (previous.path === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous.path;
    if (previous.flag === undefined) delete process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED;
    else process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = previous.flag;
    await rm(directory, { recursive: true, force: true });
  }
}

test('fresh install: new shape, both ingress columns, readiness true, manifest satisfied', async () => {
  await withStartupDatabase((db) => {
    assert.ok(columnsOf(db, 'session_internal_notifications').includes('ingress_id'));
    for (const column of ['mention_origin', 'mention_resolved_at']) {
      assert.ok(columnsOf(db, 'message_coordination_ingress').includes(column), column);
    }
    assert.equal(isChatMentionsSchemaReady(db), true);
    assert.doesNotThrow(() => assertDeletionDependencies(db));
  });
});

test('M12: the declared children of message_coordination_ingress match the schema', async () => {
  await withStartupDatabase((db) => {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>)
      .map(row => row.name)
      .filter(name => (db.prepare('SELECT 1 FROM pragma_foreign_key_list(?) WHERE "table"=?')
        .get(name, 'message_coordination_ingress')));
    assert.deepEqual(tables, ['session_internal_notifications']);
  });
  // The rebuild guard proper is the next test (all of server/, not only this directory).
});

/** Every non-test source file under `dir`. */
function serverSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return serverSources(full);
    return /\.(ts|js|mjs|cjs)$/.test(entry.name) && !entry.name.includes('.test.') ? [full] : [];
  });
}

/**
 * A statement that replaces message_coordination_ingress (DROP, a `__new` copy
 * or a rename onto/off it). DROP COLUMN is not a rebuild and does not cascade.
 */
const INGRESS_REBUILD = /DROP\s+TABLE\s+(IF\s+EXISTS\s+)?["`]?message_coordination_ingress\b(?!__)|message_coordination_ingress__new|ALTER\s+TABLE\s+["`]?message_coordination_ingress["`]?\s+RENAME\s+TO/i;

test('M12/M-4: message_coordination_ingress is declared never rebuilt (a DROP would cascade into chat_mention rows)', () => {
  // Self-check: the pattern catches the shapes a rebuild would take.
  for (const sample of ['DROP TABLE message_coordination_ingress', 'drop table if exists message_coordination_ingress;',
    'CREATE TABLE message_coordination_ingress__new (', 'ALTER TABLE message_coordination_ingress RENAME TO x']) {
    assert.match(sample, INGRESS_REBUILD, sample);
  }
  assert.doesNotMatch('ALTER TABLE message_coordination_ingress DROP COLUMN turn_id', INGRESS_REBUILD);
  // Declaration (ADR-239 §5): nothing under server/ rebuilds the parent. A future rebuild must run with
  // PRAGMA foreign_keys = OFF and compare child counts before and after (migrateSourceUpdateDeferral
  // pattern), and must replace this assertion with that check.
  const offenders = serverSources(serverRoot).filter(file => INGRESS_REBUILD.test(readFileSync(file, 'utf8')))
    .map(file => path.relative(serverRoot, file));
  assert.deepEqual(offenders, []);
});

test('I2: a stray __new notification table is classified for deletion', () => {
  assert.ok(DELETION_DEPENDENCIES.some(row => row.table === 'session_internal_notifications__new'
    && row.column === 'room_session_id' && row.disposition === 'transactional_delete'));
});

test('B-1891: splitStatements pins the four reviewed constants and refuses text a naive split could cut', () => {
  assert.equal(splitStatements(INTERNAL_SESSION_CHAT_SCHEMA_SQL).length, 12);
  assert.equal(splitStatements(INTERNAL_NOTIFICATIONS_CHAT_SHAPE_SQL).length, 1);
  assert.equal(splitStatements(INTERNAL_NOTIFICATIONS_INDEXES_SQL).length, 8);
  assert.equal(splitStatements(SESSION_CHAT_NOTES_SQL).length, 2);
  for (const unsafe of [
    'CREATE TABLE a (x TEXT); -- note; here',
    'CREATE TABLE a (x TEXT); /* c; d */',
    "CREATE TABLE a (x TEXT DEFAULT 'a;b')",
    "CREATE TABLE a (x TEXT DEFAULT 'open)",
    'CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END',
  ]) assert.throws(() => splitStatements(unsafe), /not a plain statement list/, unsafe);
  assert.deepEqual(splitStatements("CREATE TABLE a (x TEXT CHECK (x IN ('p','q')));\nCREATE INDEX i ON a(x);"),
    ["CREATE TABLE a (x TEXT CHECK (x IN ('p','q')))", 'CREATE INDEX i ON a(x)']);
});
