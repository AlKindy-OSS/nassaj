/**
 * ADR-240 D4 (B-1883): a credential change deletes every API key of the user in
 * the same transaction and writes one strict `api_keys_revoked` audit row.
 * Acceptance test 9: a failed audit write rolls the password change back
 * (password, generation and keys untouched). A legacy-hash upgrade, the test-only
 * hash overwrite and a password_changed_at-only stamp never delete keys.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { stopReconcileScheduler } from '@/modules/database/project-reconcile.service.js';
import { currentApiKeyFence } from '@/modules/database/repositories/api-key-fence.fixture.js';
import { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
import { deviceAccountSessionsDb } from '@/modules/database/repositories/device-account-sessions.js';
import { userDb } from '@/modules/database/repositories/users.js';

async function withDatabase(run: () => void | Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp('/var/tmp/nassaj-password-keys-');
  const databasePath = path.join(directory, 'auth.db');
  await writeFile(databasePath, '');
  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();
  stopReconcileScheduler();
  try {
    await run();
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

let sequence = 0;

/** An owner with `keys` API keys and a second owner with one key (must survive). */
function seed(keys: number): { id: number; other: number } {
  const id = userDb.createUser(`pw-owner-${++sequence}`, 'old-hash', 'owner').id;
  const other = userDb.createUser(`pw-other-${sequence}`, 'old-hash', 'owner').id;
  for (let index = 0; index < keys; index += 1) apiKeysDb.createApiKey(id, `k${index}`, currentApiKeyFence(id));
  apiKeysDb.createApiKey(other, 'bystander', currentApiKeyFence(other));
  return { id, other };
}

const keyCount = (userId: number) => (getConnection()
  .prepare('SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?').get(userId) as { n: number }).n;

function revokedAudits(): Array<{ userId: number; metadata: Record<string, unknown> }> {
  return (getConnection().prepare("SELECT user_id AS userId, metadata FROM audit_log WHERE action = 'api_keys_revoked' ORDER BY id")
    .all() as Array<{ userId: number; metadata: string }>)
    .map((row) => ({ userId: row.userId, metadata: JSON.parse(row.metadata) as Record<string, unknown> }));
}

function credentialState(userId: number): unknown {
  return getConnection().prepare(`SELECT password_hash, password_changed_at, authorization_generation,
    must_change_password FROM users WHERE id = ?`).get(userId);
}

const writers = {
  changePassword: (id: number) => userDb.changePassword(id, 'new-hash', Date.now() + 5_000),
  resetPassword: (id: number) => userDb.resetPassword(id, 'temp-hash', Date.now() + 5_000),
  rotateChange: (id: number) => deviceAccountSessionsDb.rotatePassword(id, 'new-hash', Date.now() + 5_000, null, false),
  rotateReset: (id: number) => deviceAccountSessionsDb.rotatePassword(id, 'temp-hash', Date.now() + 5_000, null, true),
} as const;

const expectedTrigger: Record<keyof typeof writers, string> = {
  changePassword: 'password_changed',
  resetPassword: 'password_reset_by_admin',
  rotateChange: 'password_changed',
  rotateReset: 'password_reset_by_admin',
};

for (const [name, write] of Object.entries(writers) as Array<[keyof typeof writers, (id: number) => unknown]>) {
  test(`${name} deletes every key of the user and audits the count once`, async () => {
    await withDatabase(() => {
      const { id, other } = seed(3);
      write(id);
      assert.equal(keyCount(id), 0);
      assert.equal(keyCount(other), 1, 'another account keeps its key');
      assert.deepEqual(revokedAudits(), [{
        userId: id, metadata: { trigger: expectedTrigger[name], targetUserId: id, count: 3 },
      }]);
    });
  });

  test(`${name} without keys writes no revocation audit`, async () => {
    await withDatabase(() => {
      const { id } = seed(0);
      write(id);
      assert.deepEqual(revokedAudits(), []);
    });
  });

  test(`9: ${name} rolls back password, generation and keys when the audit fails`, async () => {
    await withDatabase(() => {
      const { id } = seed(2);
      const before = credentialState(id);
      getConnection().exec(`CREATE TRIGGER fail_revocation_audit BEFORE INSERT ON audit_log
        WHEN NEW.action = 'api_keys_revoked' BEGIN SELECT RAISE(ABORT, 'audit_down'); END`);
      assert.throws(() => write(id), /audit_down/);
      assert.deepEqual(credentialState(id), before);
      assert.equal(keyCount(id), 2);
    });
  });
}

test('5: non-credential writers never delete keys', async () => {
  await withDatabase(() => {
    const { id } = seed(2);
    assert.equal(userDb.upgradePasswordHashIfUnchanged(id, 'old-hash', 'argon-hash'), true);
    userDb.setPasswordHash(id, 'other-hash');
    getConnection().prepare('UPDATE users SET password_changed_at = ? WHERE id = ?').run(Date.now() + 9_000, id);
    assert.equal(keyCount(id), 2);
    assert.deepEqual(revokedAudits(), []);
  });
});

const keptAudits = () => (getConnection().prepare("SELECT metadata FROM audit_log WHERE action = 'api_keys_kept' ORDER BY id")
  .all() as Array<{ metadata: string }>).map((row) => JSON.parse(row.metadata) as Record<string, unknown>);

const keepers = {
  changePassword: (id: number) => userDb.changePassword(id, 'new-hash', Date.now() + 5_000, { revokeApiKeys: false }),
  rotateChange: (id: number) => deviceAccountSessionsDb.rotatePassword(id, 'new-hash', Date.now() + 5_000, null, false, false)
    .revokedApiKeys,
} as const;

for (const [name, keep] of Object.entries(keepers) as Array<[string, (id: number) => number]>) {
  test(`T-2146: ${name} with revokeApiKeys=false keeps the keys and audits the choice`, async () => {
    await withDatabase(() => {
      const { id } = seed(2);
      assert.equal(keep(id), 0);
      assert.equal(keyCount(id), 2);
      assert.deepEqual(revokedAudits(), []);
      assert.deepEqual(keptAudits(), [{ trigger: 'password_changed', targetUserId: id, count: 2 }]);
    });
  });

  test(`T-2146: ${name} rolls the password back when the kept-keys audit fails`, async () => {
    await withDatabase(() => {
      const { id } = seed(2);
      const before = credentialState(id);
      getConnection().exec(`CREATE TRIGGER fail_kept_audit BEFORE INSERT ON audit_log
        WHEN NEW.action = 'api_keys_kept' BEGIN SELECT RAISE(ABORT, 'audit_down'); END`);
      assert.throws(() => keep(id), /audit_down/);
      assert.deepEqual(credentialState(id), before);
      assert.equal(keyCount(id), 2);
    });
  });
}

test('T-2146: an admin reset ignores revokeApiKeys=false and deletes every key', async () => {
  await withDatabase(() => {
    const { id } = seed(2);
    const result = deviceAccountSessionsDb.rotatePassword(id, 'temp-hash', Date.now() + 5_000, null, true, false);
    assert.equal(result.revokedApiKeys, 2);
    assert.equal(keyCount(id), 0);
    assert.deepEqual(keptAudits(), []);
  });
});
