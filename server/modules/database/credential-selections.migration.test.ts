/**
 * T-2159 — the explicit grant selection migration on an EXISTING
 * database. Members who never chose keep exactly the grant they run on today:
 * it becomes their explicit selection, so a later revoke cannot silently move
 * them onto another grantor. Both boot paths (runMigrations and the admitted
 * catch-up, B-1892) run the same function. Runner: node:test.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import { catchUpCredentialGrants } from './admitted-schema-catchup.js';
import { migrateProviderCredentialSelections } from './migrations.js';
import { PROVIDER_CREDENTIAL_GRANTS_TABLE_SCHEMA_SQL } from './schema.js';

/** A pre-feature database: users + grants, no selection table. */
function legacyDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, is_active INTEGER DEFAULT 1,
    status TEXT DEFAULT 'active')`);
  db.exec(PROVIDER_CREDENTIAL_GRANTS_TABLE_SCHEMA_SQL);
  for (const id of [1, 2, 3, 4, 5, 6, 7]) db.prepare('INSERT INTO users (id, username) VALUES (?, ?)').run(id, `u${id}`);
  db.prepare("UPDATE users SET status = 'disabled' WHERE id = 7").run();
  const grant = db.prepare(`INSERT INTO provider_credential_grants
    (owner_user_id, grantee_user_id, provider, created_at, declined_at) VALUES (?, ?, ?, ?, ?)`);
  // 3: grants from 1 (older) and 2, none declined → runs on 1 today.
  grant.run(1, 3, 'claude', '2026-01-01 00:00:00', null);
  grant.run(2, 3, 'claude', '2026-02-01 00:00:00', null);
  // 4: 1 declined, 2 accepted → runs on 2 today.
  grant.run(1, 4, 'claude', '2026-01-01 00:00:00', '2026-03-01 00:00:00');
  grant.run(2, 4, 'claude', '2026-02-01 00:00:00', null);
  // 5: everything declined → runs on own today.
  grant.run(1, 5, 'codex', '2026-01-01 00:00:00', '2026-03-01 00:00:00');
  // 6: oldest grantor disabled, younger active → runs on 2 today.
  grant.run(7, 6, 'claude', '2026-01-01 00:00:00', null);
  grant.run(2, 6, 'claude', '2026-02-01 00:00:00', null);
  return db;
}

const selections = (db: Database.Database) => db.prepare(
  `SELECT grantee_user_id AS grantee, provider, owner_user_id AS owner FROM provider_credential_selections
    ORDER BY grantee_user_id, provider`,
).all();

const EXPECTED = [
  { grantee: 3, provider: 'claude', owner: 1 },
  { grantee: 4, provider: 'claude', owner: 2 },
  { grantee: 5, provider: 'codex', owner: null },
  { grantee: 6, provider: 'claude', owner: 2 },
];

test('runMigrations path: each member\'s current effective grant becomes explicit', () => {
  const db = legacyDb();
  try {
    migrateProviderCredentialSelections(db);
    assert.deepEqual(selections(db), EXPECTED);
  } finally { db.close(); }
});

test('a later explicit choice is never overwritten at the next boot; a pair with no choice is filled', () => {
  const db = legacyDb();
  try {
    migrateProviderCredentialSelections(db);
    db.prepare('UPDATE provider_credential_selections SET owner_user_id = 2 WHERE grantee_user_id = 3').run();
    db.prepare('DELETE FROM provider_credential_grants WHERE grantee_user_id = 5').run();
    db.prepare("INSERT INTO provider_credential_grants (owner_user_id, grantee_user_id, provider) VALUES (1, 6, 'codex')").run();
    migrateProviderCredentialSelections(db);
    assert.deepEqual(selections(db), [
      { grantee: 3, provider: 'claude', owner: 2 },
      { grantee: 4, provider: 'claude', owner: 2 },
      { grantee: 5, provider: 'codex', owner: null },
      { grantee: 6, provider: 'claude', owner: 2 },
      { grantee: 6, provider: 'codex', owner: 1 },
    ]);
  } finally { db.close(); }
});

test('qa M2: a backfill that failed is retried at the next boot, never left empty for good', () => {
  const db = new Database(':memory:');
  try {
    // No users.status column: the backfill query fails after the table exists.
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, is_active INTEGER DEFAULT 1)');
    db.exec(PROVIDER_CREDENTIAL_GRANTS_TABLE_SCHEMA_SQL);
    db.exec("INSERT INTO users (id, username) VALUES (1, 'a'), (2, 'b')");
    db.exec("INSERT INTO provider_credential_grants (owner_user_id, grantee_user_id, provider) VALUES (1, 2, 'claude')");
    assert.throws(() => migrateProviderCredentialSelections(db));
    db.exec("ALTER TABLE users ADD COLUMN status TEXT DEFAULT 'active'");
    migrateProviderCredentialSelections(db);
    assert.deepEqual(selections(db), [{ grantee: 2, provider: 'claude', owner: 1 }]);
  } finally { db.close(); }
});

test('admitted (forward snapshot) boot path creates and backfills the same table (B-1892)', () => {
  const db = legacyDb();
  try {
    catchUpCredentialGrants(db);
    assert.deepEqual(selections(db), EXPECTED);
    catchUpCredentialGrants(db); // idempotent
    assert.deepEqual(selections(db), EXPECTED);
  } finally { db.close(); }
});

test('a fresh database gets the table empty', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, is_active INTEGER, status TEXT)');
    catchUpCredentialGrants(db);
    assert.deepEqual(selections(db), []);
  } finally { db.close(); }
});
