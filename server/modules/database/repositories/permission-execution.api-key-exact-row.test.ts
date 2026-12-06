/**
 * ADR-240 D2 (B-1881), acceptance test 7: "A deleted key stops working at once".
 *
 * With the key triggers gone a key change no longer moves the login generation,
 * so admission and lease claim must check the exact `api-key:<id>` row of a `ck`
 * decision instead of relying on the generation.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import { migratePermissionExecution } from '../permission-execution.migration.js';

import {
  claimPermissionLease,
  createPermissionAdmission,
  digestPermissionWorkspace,
  PermissionStateConflictError,
} from './permission-execution.js';

const KEY_ID = 11;

function setup(): Database.Database {
  const database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  database.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL, password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active',
      is_active INTEGER NOT NULL DEFAULT 1, password_changed_at INTEGER
    );
    CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, key_digest TEXT,
      is_active INTEGER NOT NULL DEFAULT 1
    );
    INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'hash', 'owner');
    INSERT INTO api_keys (id, user_id, key_digest) VALUES (${KEY_ID}, 1, 'digest-k');
  `);
  migratePermissionExecution(database);
  return database;
}

function ckAdmission(name: string, keyId = KEY_ID) {
  return {
    decisionId: `decision-${name}`,
    leaseId: `lease-${name}`,
    userId: 1,
    principalId: 'user:1',
    authenticationKind: 'ck' as const,
    authenticationCredentialId: `api-key:${keyId}`,
    authorizationGeneration: 1,
    launchId: `launch-${name}`,
    sessionId: `session-${name}`,
    projectId: 'project-1',
    workspaceDigest: digestPermissionWorkspace('/workspace/project'),
    provider: 'codex',
    body: 'codex',
    engine: 'sdk',
    entrypoint: 'api.agent',
    purpose: 'sdk_turn' as const,
    requestedProfile: 'full_delegation',
    contractVersion: 'permission-parity/v1',
    profileDigest: 'profile-digest',
    capabilityDigest: 'capability-digest',
    releaseBuild: 'development-unsealed',
    protocolGeneration: 1,
    ownerId: 'process:1',
    ownerPid: 123,
    ownerBootId: 'boot-id',
    ownerStartTicks: '100',
    effectIdentity: `permission-effect:${name}`,
    expiresAtMs: 10_000,
    nowMs: 10,
  };
}

const conflict = (code: string) => (error: unknown) =>
  error instanceof PermissionStateConflictError && error.code === code;

test('control: a ck admission on a current key is claimable', () => {
  const database = setup();
  try {
    createPermissionAdmission(database, ckAdmission('control'));
    assert.equal(claimPermissionLease(database, 'lease-control', 1, 20), 2);
  } finally {
    database.close();
  }
});

for (const [change, sql] of [
  ['deleted', `DELETE FROM api_keys WHERE id = ${KEY_ID}`],
  ['disabled', `UPDATE api_keys SET is_active = 0 WHERE id = ${KEY_ID}`],
] as const) {
  test(`a ck lease is not claimable once its key is ${change}`, () => {
    const database = setup();
    try {
      createPermissionAdmission(database, ckAdmission(change));
      database.exec(sql);
      assert.throws(() => claimPermissionLease(database, `lease-${change}`, 1, 20), conflict('LEASE_NOT_CLAIMABLE'));
    } finally {
      database.close();
    }
  });
}

test('a ck admission for an already deleted key is refused as stale', () => {
  const database = setup();
  try {
    database.exec(`DELETE FROM api_keys WHERE id = ${KEY_ID}`);
    assert.throws(() => createPermissionAdmission(database, ckAdmission('gone')), conflict('ACTOR_REVOKED_OR_STALE'));
    assert.equal((database.prepare('SELECT COUNT(*) AS n FROM permission_launch_decisions').get() as { n: number }).n, 0);
  } finally {
    database.close();
  }
});

test('a ck admission with a malformed or foreign credential id is refused as stale', () => {
  const database = setup();
  try {
    database.exec(`INSERT INTO users (id, username, password_hash, role) VALUES (2, 'other', 'hash', 'owner');
      INSERT INTO api_keys (id, user_id, key_digest) VALUES (12, 2, 'digest-other');`);
    const malformed = { ...ckAdmission('malformed'), authenticationCredentialId: 'api-key:abc' };
    assert.throws(() => createPermissionAdmission(database, malformed), conflict('ACTOR_REVOKED_OR_STALE'));
    assert.throws(() => createPermissionAdmission(database, ckAdmission('foreign', 12)), conflict('ACTOR_REVOKED_OR_STALE'));
  } finally {
    database.close();
  }
});

test('a session admission is not affected by key rows', () => {
  const database = setup();
  try {
    database.exec('DELETE FROM api_keys');
    const session = { ...ckAdmission('session'), authenticationKind: 'session' as const,
      authenticationCredentialId: undefined };
    createPermissionAdmission(database, session);
    assert.equal(claimPermissionLease(database, 'lease-session', 1, 20), 2);
  } finally {
    database.close();
  }
});
