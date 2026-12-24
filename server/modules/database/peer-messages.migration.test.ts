/**
 * ADR-219 S1 — the relay migration is additive, idempotent and reversible, and
 * every statement is a single statement (the admitted boot path's contract).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  migratePeerMessages, PEER_MESSAGES_MIGRATION_SQL, PEER_MESSAGES_RUN_USER_COLUMN_SQL, rollbackPeerMessages, SESSION_PERMISSION_MODES_PARKED_AT_COLUMN_SQL,
} from './peer-messages.migration.js';

const tables = (db: Database.Database): string[] => (db.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'peer_%' ORDER BY name").all() as Array<{ name: string }>)
  .map((row) => row.name);

test('creates the four tables and four indexes, twice without error, and rolls back cleanly', () => {
  const db = new Database(':memory:');
  migratePeerMessages(db);
  migratePeerMessages(db);
  assert.deepEqual(tables(db), ['peer_agent_origin_hops', 'peer_messages', 'peer_session_cost_totals']);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'session_permission_modes'").get());
  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_peer_%'").all() as unknown[]).length;
  assert.equal(indexes, 4);
  assert.throws(() => db.prepare(`INSERT INTO peer_messages (id, ref_token, chain_id, from_user_id, from_session_id,
    from_mode, to_session_id, body, body_sha256, body_bytes, hop, state, created_at, updated_at)
    VALUES ('a', 'r', 'c', 1, 's', 'bypass', 't', 'b', 'h', 1, 0, 'queued', 1, 1)`).run(), /CHECK/u, 'hop ≥ 1');
  rollbackPeerMessages(db);
  assert.deepEqual(tables(db), []);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'session_permission_modes'").get(), undefined);
  db.close();
});

test('every statement is one statement (no `;`), as the reviewed startup trace requires', () => {
  for (const sql of PEER_MESSAGES_MIGRATION_SQL) assert.equal(sql.includes(';'), false, sql.slice(0, 60));
});

test('T-2276: a database with queued rows gains the payer column once; its rows keep everything and no payer', () => {
  const db = new Database(':memory:');
  for (const sql of PEER_MESSAGES_MIGRATION_SQL) db.exec(sql); // a node of the last release
  const insert = `INSERT INTO peer_messages (id, ref_token, chain_id, from_user_id, from_session_id, from_mode, to_user_id,
    to_session_id, body, body_sha256, body_bytes, hop, state, created_at, updated_at)
    VALUES (?, ?, 'c', 2, 's', 'bypass', 1, 't', 'b', 'h', 1, 1, ?, 1, 1)`;
  db.prepare(insert).run('waiting', 'r1', 'queued');
  db.prepare(insert).run('mid-delivery', 'r2', 'delivering');
  const before = db.prepare('SELECT * FROM peer_messages ORDER BY id').all() as object[];
  migratePeerMessages(db);
  migratePeerMessages(db);
  assert.deepEqual(db.prepare('SELECT * FROM peer_messages ORDER BY id').all(), before.map((row) => ({ ...row, run_user_id: null })));
  // An older build after a rollback writes its rows as it always did.
  assert.equal(db.prepare(insert).run('from-old-build', 'r3', 'queued').changes, 1);
  assert.equal(PEER_MESSAGES_RUN_USER_COLUMN_SQL.includes(';'), false);
  db.close();
});

test('T-2208: the mode record gains the park marker once; an old table without it is upgraded in place', () => {
  const db = new Database(':memory:');
  db.exec(PEER_MESSAGES_MIGRATION_SQL.at(-1) as string); // an S1 node: the table without the column
  db.prepare("INSERT INTO session_permission_modes VALUES ('s', 1, 'default', 1)").run();
  migratePeerMessages(db);
  migratePeerMessages(db);
  const columns = (db.prepare('PRAGMA table_info(session_permission_modes)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.equal(columns.filter((c) => c === 'peer_parked_at').length, 1);
  assert.equal((db.prepare("SELECT peer_parked_at AS p FROM session_permission_modes WHERE session_id = 's'").get() as { p: unknown }).p, null);
  assert.equal(SESSION_PERMISSION_MODES_PARKED_AT_COLUMN_SQL.includes(';'), false);
  db.close();
});
