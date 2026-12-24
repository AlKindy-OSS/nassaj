/**
 * ADR-273 §6 — the credential registry boot on an EXISTING database: primaries
 * backfilled, grants and defaults the exact image of the live legacy rows (an
 * agy-spelled row stays dead, qwen never copied, rows of missing users skipped), the
 * pre-migration backup taken once, and the parity verdict failing closed on any
 * divergence. In-memory databases only. Runner: node:test.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  REGISTRY_UNITS, credentialRegistrySnapshotDue, primaryCredentialId, registryParityHolds, runCredentialRegistryBoot,
} from './credential-registry.migration.js';
import {
  PROVIDER_CREDENTIAL_GRANTS_TABLE_SCHEMA_SQL, PROVIDER_CREDENTIAL_SELECTIONS_BACKFILL_SQL,
  PROVIDER_CREDENTIAL_SELECTIONS_TABLE_SCHEMA_SQL,
} from './schema.js';

/** A pre-registry database: users 1..4 (4 disabled), legacy grants, selections backfilled. */
function legacyDb(seed: (grant: (o: number, g: number, p: string, at: string, declined?: string) => void) => void) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, is_active INTEGER DEFAULT 1,
    status TEXT DEFAULT 'active')`);
  db.exec(PROVIDER_CREDENTIAL_GRANTS_TABLE_SCHEMA_SQL);
  db.exec(PROVIDER_CREDENTIAL_SELECTIONS_TABLE_SCHEMA_SQL);
  for (const id of [1, 2, 3, 4]) db.prepare('INSERT INTO users (id, username) VALUES (?, ?)').run(id, `u${id}`);
  db.prepare("UPDATE users SET status = 'disabled' WHERE id = 4").run();
  const insert = db.prepare(`INSERT INTO provider_credential_grants
    (owner_user_id, grantee_user_id, provider, created_at, declined_at) VALUES (?, ?, ?, ?, ?)`);
  seed((owner, grantee, provider, at, declined) => insert.run(owner, grantee, provider, at, declined ?? null));
  db.exec(PROVIDER_CREDENTIAL_SELECTIONS_BACKFILL_SQL);
  return db;
}

const grantsOf = (db: Database.Database) => db.prepare(`SELECT credential_id AS id, grantee_user_id AS grantee,
  created_at AS createdAt, declined_at AS declinedAt FROM credential_grants ORDER BY id, grantee`).all();

test('every member gets one primary per registry unit; a second boot changes nothing', () => {
  const db = legacyDb((grant) => grant(1, 2, 'claude', '2026-01-01 00:00:00'));
  const first = runCredentialRegistryBoot(db);
  assert.equal(first.parity, true);
  const count = db.prepare('SELECT COUNT(*) AS n FROM credentials WHERE is_primary = 1').get() as { n: number };
  assert.equal(count.n, 4 * REGISTRY_UNITS.length);
  const second = runCredentialRegistryBoot(db);
  assert.deepEqual(second, { parity: true, counts: { inserted: 0, updated: 0, deleted: 0 } });
});

test('qa M1: an agy-spelled row stays dead (the legacy resolver reads gemini only); it is never changed', () => {
  const db = legacyDb((grant) => {
    grant(1, 2, 'agy', '2026-03-01 00:00:00');
    grant(1, 2, 'gemini', '2026-01-01 00:00:00', '2026-02-01 00:00:00');
    grant(1, 3, 'agy', '2026-03-01 00:00:00');
  });
  assert.equal(runCredentialRegistryBoot(db).parity, true);
  assert.deepEqual(grantsOf(db), [
    { id: primaryCredentialId(1, 'gemini'), grantee: 2, createdAt: '2026-01-01 00:00:00', declinedAt: '2026-02-01 00:00:00' },
  ], 'the declined gemini row as it is; no live row from the agy spelling');
  const legacy = db.prepare("SELECT COUNT(*) AS n FROM provider_credential_grants WHERE provider = 'agy'").get() as { n: number };
  assert.equal(legacy.n, 2, 'no legacy data is cleaned up');
});

test('qwen grants are never copied and rows naming a missing member are skipped', () => {
  const db = legacyDb((grant) => {
    grant(1, 2, 'qwen', '2026-01-01 00:00:00');
    grant(1, 3, 'codex', '2026-01-01 00:00:00');
  });
  // An orphan left by a database written with foreign keys off (the legacy table has no guarantee).
  db.pragma('foreign_keys = OFF');
  db.prepare(`INSERT INTO provider_credential_grants (owner_user_id, grantee_user_id, provider, created_at)
    VALUES (99, 3, 'claude', '2026-01-01 00:00:00')`).run();
  db.pragma('foreign_keys = ON');
  const { parity } = runCredentialRegistryBoot(db);
  assert.equal(parity, true);
  assert.deepEqual(grantsOf(db).map((row) => (row as { id: string }).id), [primaryCredentialId(1, 'codex')]);
});

test('the legacy choice becomes the default; a disabled grantor still reads as own on both sides', () => {
  const db = legacyDb((grant) => {
    grant(4, 2, 'claude', '2026-01-01 00:00:00');
    grant(1, 3, 'claude', '2026-01-01 00:00:00');
  });
  assert.equal(runCredentialRegistryBoot(db).parity, true);
  const defaults = db.prepare('SELECT user_id AS user, credential_id AS id FROM credential_defaults ORDER BY user_id').all();
  assert.deepEqual(defaults, [{ user: 2, id: 'p4-claude' }, { user: 3, id: 'p1-claude' }]);
});

test('the pre-migration snapshot is due once: before the registry exists, and only with legacy rows', () => {
  const withRows = legacyDb((grant) => grant(1, 2, 'claude', '2026-01-01 00:00:00'));
  assert.equal(credentialRegistrySnapshotDue(withRows), true);
  runCredentialRegistryBoot(withRows);
  assert.equal(credentialRegistrySnapshotDue(withRows), false);
  assert.equal(credentialRegistrySnapshotDue(legacyDb(() => {})), false, 'no legacy rows: nothing to protect');
  assert.equal(credentialRegistrySnapshotDue(new Database(':memory:')), false, 'a new database');
});

test('parity fails closed on a divergence and the next boot reconciles from the legacy tables', () => {
  const db = legacyDb((grant) => grant(1, 2, 'claude', '2026-01-01 00:00:00'));
  runCredentialRegistryBoot(db);
  db.prepare('DELETE FROM credential_grants').run();
  assert.equal(registryParityHolds(db), false, 'a missing registry row');
  assert.equal(runCredentialRegistryBoot(db).parity, true);
  db.prepare(`INSERT INTO provider_credential_grants (owner_user_id, grantee_user_id, provider, created_at)
    VALUES (1, 3, 'codex', '2026-02-01 00:00:00')`).run();
  assert.equal(registryParityHolds(db), false, 'a legacy write the registry has not seen');
  db.exec(PROVIDER_CREDENTIAL_SELECTIONS_BACKFILL_SQL); // the boot step that precedes the registry
  const reconciled = runCredentialRegistryBoot(db);
  assert.equal(reconciled.parity, true);
  assert.equal(reconciled.counts.inserted, 2, 'the grant and the default it is chosen as');
});

test('ADR-229: registry rows of a removed harness are left as they are, and parity still holds', () => {
  const db = legacyDb((grant) => grant(1, 2, 'cursor', '2026-01-01 00:00:00'));
  runCredentialRegistryBoot(db);
  db.prepare("INSERT INTO credentials (id, owner_user_id, unit, seq, is_primary) VALUES ('p1-cursor', 1, 'cursor', 1, 1)").run();
  db.prepare("INSERT INTO credential_grants (credential_id, grantee_user_id) VALUES ('p1-cursor', 2)").run();
  db.prepare("INSERT INTO credential_defaults (user_id, unit, credential_id) VALUES (2, 'cursor', 'p1-cursor')").run();
  db.prepare("INSERT INTO session_credential_pins (session_id, user_id, unit, credential_id) VALUES ('old', 2, 'cursor', 'p1-cursor')").run();
  assert.deepEqual(runCredentialRegistryBoot(db), { parity: true, counts: { inserted: 0, updated: 0, deleted: 0 } });
  for (const table of ['credential_grants', 'credential_defaults', 'session_credential_pins']) {
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE credential_id = 'p1-cursor'`).get() as { n: number };
    assert.equal(n, 1, table);
  }
});

test('the registry units are exactly the grantable units', async () => {
  const { GRANTABLE_UNITS } = await import('@/services/isolation/credential-principal.js');
  assert.deepEqual([...REGISTRY_UNITS].sort(), [...GRANTABLE_UNITS].sort());
});

test('P1-M2: a boot that changed rows leaves one audit row with counts only; an idle boot leaves none', () => {
  const db = legacyDb((grant) => grant(1, 2, 'claude', '2026-01-01 00:00:00'));
  db.exec('CREATE TABLE audit_log (id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT NOT NULL, metadata TEXT)');
  runCredentialRegistryBoot(db);
  runCredentialRegistryBoot(db);
  assert.deepEqual(db.prepare('SELECT user_id, action, metadata FROM audit_log').all(), [
    { user_id: null, action: 'credential_migration_reconciled', metadata: '{"inserted":2,"updated":0,"deleted":0}' }]);
});

test('P2: a restart keeps an extra key, its grants and a default on it, and parity holds', () => {
  const db = legacyDb(() => {});
  runCredentialRegistryBoot(db);
  const id = `c${'a'.repeat(20)}`;
  db.prepare("INSERT INTO credentials (id, owner_user_id, unit, kind, seq, is_primary) VALUES (?, 1, 'glm', 'api_key', 2, 0)").run(id);
  db.prepare('INSERT INTO credential_grants (credential_id, grantee_user_id) VALUES (?, 2)').run(id);
  db.prepare("INSERT INTO provider_credential_selections (grantee_user_id, provider, owner_user_id) VALUES (2, 'glm', NULL)").run();
  db.prepare("INSERT INTO credential_defaults (user_id, unit, credential_id) VALUES (2, 'glm', ?)").run(id);
  assert.deepEqual(runCredentialRegistryBoot(db), { parity: true, counts: { inserted: 0, updated: 0, deleted: 0 } });
  assert.deepEqual(db.prepare('SELECT credential_id AS id FROM credential_defaults WHERE user_id = 2').get(), { id });
  assert.equal(grantsOf(db).length, 1);
});
