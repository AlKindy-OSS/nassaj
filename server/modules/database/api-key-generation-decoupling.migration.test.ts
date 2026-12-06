/**
 * ADR-240 D1 (B-1881): an API-key change no longer moves the login generation.
 *
 * Both boot paths drop the three `trg_api_keys_authorization_generation_*`
 * triggers: `runMigrations` (fresh and legacy boot) and `initializeAdmittedDatabase`
 * (update-button nodes booting from the frozen forward snapshot, which still
 * carries the triggers). The drop is idempotent, changes no row, and an older
 * binary that re-creates the triggers on rollback restores the old behaviour.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  API_KEY_GENERATION_DECOUPLING_SQL,
  migrateApiKeyGenerationDecoupling,
} from './api-key-generation-decoupling.migration.js';
import { migratePermissionExecution } from './permission-execution.migration.js';
import { runMigrations } from './migrations.js';
import { INIT_SCHEMA_SQL } from './schema.js';

const TRIGGERS = [
  'trg_api_keys_authorization_generation_insert',
  'trg_api_keys_authorization_generation_update',
  'trg_api_keys_authorization_generation_delete',
];

/** Verbatim copy of the pre-ADR-240 trigger SQL, used only to prove rollback. */
const PREDECESSOR_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS trg_api_keys_authorization_generation_insert
AFTER INSERT ON api_keys
FOR EACH ROW
BEGIN
  UPDATE users SET authorization_generation = authorization_generation + 1 WHERE id = NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_api_keys_authorization_generation_update
AFTER UPDATE OF is_active, key_digest ON api_keys
FOR EACH ROW
WHEN NEW.is_active IS NOT OLD.is_active OR NEW.key_digest IS NOT OLD.key_digest
BEGIN
  UPDATE users SET authorization_generation = authorization_generation + 1 WHERE id = NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_api_keys_authorization_generation_delete
AFTER DELETE ON api_keys
FOR EACH ROW
BEGIN
  UPDATE users SET authorization_generation = authorization_generation + 1 WHERE id = OLD.user_id;
END;
`;

const FORWARD_SNAPSHOT = path.resolve(import.meta.dirname, '../../scripts/fixtures/compatible-forward-schema-v1.json');

type SchemaObject = { type: string; name: string; sql: string | null };

/** Loads the frozen forward snapshot's tables, indexes and triggers into memory. */
function forwardSnapshotDatabase(): Database.Database {
  const snapshot = JSON.parse(readFileSync(FORWARD_SNAPSHOT, 'utf8')) as { objects: SchemaObject[] };
  const database = new Database(':memory:');
  for (const type of ['table', 'index', 'trigger']) {
    for (const object of snapshot.objects.filter((row) => row.type === type && row.sql)) {
      database.exec(object.sql as string);
    }
  }
  return database;
}

/** Names of every trigger on api_keys whose body writes users. */
function apiKeyTriggersWritingUsers(database: Database.Database): string[] {
  return (database.prepare(`SELECT name, sql FROM sqlite_master
    WHERE type = 'trigger' AND tbl_name = 'api_keys' ORDER BY name`).all() as Array<{ name: string; sql: string }>)
    .filter((row) => /UPDATE\s+users/iu.test(row.sql))
    .map((row) => row.name);
}

function presentTriggers(database: Database.Database): string[] {
  return (database.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'
    AND name LIKE 'trg_api_keys_authorization_generation_%' ORDER BY name`).all() as Array<{ name: string }>)
    .map((row) => row.name);
}

function generation(database: Database.Database, userId: number): number {
  return (database.prepare('SELECT authorization_generation AS value FROM users WHERE id = ?')
    .get(userId) as { value: number }).value;
}

function rowSnapshot(database: Database.Database): unknown {
  return {
    users: database.prepare('SELECT * FROM users ORDER BY id').all(),
    keys: database.prepare('SELECT * FROM api_keys ORDER BY id').all(),
  };
}

test('the decoupling statements are exactly three single DROP TRIGGER IF EXISTS', () => {
  assert.deepEqual(API_KEY_GENERATION_DECOUPLING_SQL, TRIGGERS.map((name) => `DROP TRIGGER IF EXISTS ${name}`));
});

test('the frozen forward snapshot still carries the three key triggers (the predecessor)', () => {
  const database = forwardSnapshotDatabase();
  try {
    assert.deepEqual(presentTriggers(database), [...TRIGGERS].sort());
  } finally {
    database.close();
  }
});

test('forward snapshot: the drop is idempotent and a key insert leaves the generation unchanged', () => {
  const database = forwardSnapshotDatabase();
  try {
    database.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'h', 'owner')").run();
    const before = generation(database, 1);
    migrateApiKeyGenerationDecoupling(database);
    migrateApiKeyGenerationDecoupling(database);
    assert.deepEqual(presentTriggers(database), []);
    assert.deepEqual(apiKeyTriggersWritingUsers(database), []);
    database.prepare(`INSERT INTO api_keys (user_id, key_name, key_digest, key_prefix)
      VALUES (1, 'k', 'digest-1', 'ck_aaaaaaa')`).run();
    database.prepare('UPDATE api_keys SET is_active = 0 WHERE user_id = 1').run();
    database.prepare('DELETE FROM api_keys WHERE user_id = 1').run();
    assert.equal(generation(database, 1), before);
  } finally {
    database.close();
  }
});

test('full runMigrations leaves no api_keys trigger that writes users', () => {
  const database = new Database(':memory:');
  try {
    database.exec(INIT_SCHEMA_SQL);
    runMigrations(database);
    assert.deepEqual(presentTriggers(database), []);
    assert.deepEqual(apiKeyTriggersWritingUsers(database), []);
  } finally {
    database.close();
  }
});

test('rollback: an older binary re-creates the triggers and no row changes', () => {
  const database = forwardSnapshotDatabase();
  try {
    database.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'h', 'owner')").run();
    database.prepare(`INSERT INTO api_keys (user_id, key_name, key_digest, key_prefix)
      VALUES (1, 'k', 'digest-1', 'ck_aaaaaaa')`).run();
    migrateApiKeyGenerationDecoupling(database);
    const before = rowSnapshot(database);
    database.exec(PREDECESSOR_TRIGGERS_SQL);
    assert.deepEqual(presentTriggers(database), [...TRIGGERS].sort());
    assert.deepEqual(rowSnapshot(database), before);
  } finally {
    database.close();
  }
});

test('the trigger guard fails on a planted violation', () => {
  const database = new Database(':memory:');
  try {
    database.exec(INIT_SCHEMA_SQL);
    runMigrations(database);
    database.exec(`CREATE TRIGGER planted_violation AFTER INSERT ON api_keys FOR EACH ROW
      BEGIN UPDATE users SET authorization_generation = authorization_generation + 1
      WHERE id = NEW.user_id; END`);
    assert.deepEqual(apiKeyTriggersWritingUsers(database), ['planted_violation']);
  } finally {
    database.close();
  }
});

test('permission execution alone no longer creates the key triggers', () => {
  const database = new Database(':memory:');
  try {
    database.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active',
        is_active INTEGER NOT NULL DEFAULT 1, password_changed_at INTEGER);
      CREATE TABLE api_keys (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, key_digest TEXT,
        is_active INTEGER NOT NULL DEFAULT 1);
      INSERT INTO users (id, username, password_hash) VALUES (1, 'owner', 'hash');
    `);
    migratePermissionExecution(database);
    assert.deepEqual(presentTriggers(database), []);
  } finally {
    database.close();
  }
});
