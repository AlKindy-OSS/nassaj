import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import { assertDeletionDependencies } from './deletion-dependency-manifest.js';
import { migrateSessionCreation, rollbackSessionCreationForTests } from './session-creation.migration.js';
import { createSessionCreationLedger } from './repositories/session-creation.db.js';

test('additive idempotent migration, classified dependencies, atomic rollback on mid-batch failure', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  migrateSessionCreation(db);
  migrateSessionCreation(db);
  assertDeletionDependencies(db);
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON session_creation_ledger WHEN NEW.item_index=1
    BEGIN SELECT RAISE(ABORT, 'second'); END`);
  const ledger = createSessionCreationLedger(() => db);
  const key = { userId: 1, sourceId: 's', requestHash: 'f'.repeat(64) };
  assert.throws(() => ledger.reserve(key, 'a'.repeat(64), 2), /second/u);
  assert.deepEqual(ledger.read(key), []);
  rollbackSessionCreationForTests(db);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_creation_ledger'").get(), undefined);
});
