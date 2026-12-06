/**
 * ADR-240 D3/D5 (B-1881, B-1883), acceptance tests 8 and 10 plus the key audits.
 *
 * 8: "A key created with a token that a password change just killed is refused":
 *    create and re-enable carry the caller's login fence (generation and password
 *    stamp); a stale fence writes nothing and answers `identity_changed`.
 * 10: "A new key never revives an old one": ids are AUTOINCREMENT, so a deleted
 *    id is never reused and `api-key:<oldId>` stays dead.
 * D5: create, delete and toggle are strictly audited with the key id only.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { stopReconcileScheduler } from '@/modules/database/project-reconcile.service.js';
import { currentApiKeyFence } from '@/modules/database/repositories/api-key-fence.fixture.js';
import { apiKeyCredentialState } from '@/modules/database/repositories/api-key-sso-window.js';
import {
  ApiKeyInputError,
  apiKeyFenceOf,
  apiKeysDb,
} from '@/modules/database/repositories/api-keys.js';
import { userDb } from '@/modules/database/repositories/users.js';

async function withDatabase(run: () => void | Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp('/var/tmp/nassaj-api-key-fence-');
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
const owner = () => userDb.createUser(`fence-owner-${++sequence}`, 'hash', 'owner').id;
const keyCount = (userId: number) => (getConnection()
  .prepare('SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?').get(userId) as { n: number }).n;
const isActive = (keyId: number) => (getConnection()
  .prepare('SELECT is_active AS v FROM api_keys WHERE id = ?').get(keyId) as { v: number }).v;
const identityChanged = (error: unknown) => error instanceof ApiKeyInputError && error.code === 'identity_changed';
/** A sign-out style stamp: moves password_changed_at (and so the generation), deletes no key. */
const stampPassword = (userId: number, at: number | null) => getConnection()
  .prepare('UPDATE users SET password_changed_at = ? WHERE id = ?').run(at, userId);

function audits(action: string): Array<{ userId: number; metadata: Record<string, unknown> }> {
  return (getConnection().prepare('SELECT user_id AS userId, metadata FROM audit_log WHERE action = ? ORDER BY id')
    .all(action) as Array<{ userId: number; metadata: string }>)
    .map((row) => ({ userId: row.userId, metadata: JSON.parse(row.metadata) as Record<string, unknown> }));
}

test('the fence is mandatory: a missing or non-integer generation throws, nothing is written', async () => {
  await withDatabase(() => {
    const id = owner();
    for (const fence of [undefined, {}, { authorizationGeneration: 1.5, passwordChangedAt: null },
      { authorizationGeneration: '1', passwordChangedAt: null }]) {
      assert.throws(() => apiKeysDb.createApiKey(id, 'k', fence as never), /api_key_fence_invalid/);
    }
    assert.equal(keyCount(id), 0);
  });
});

test('apiKeyFenceOf maps the authenticated principal, not the database', () => {
  assert.deepEqual(apiKeyFenceOf({ authorization_generation: 4, password_changed_at: 99 }),
    { authorizationGeneration: 4, passwordChangedAt: 99 });
  assert.deepEqual(apiKeyFenceOf({ authorization_generation: 4 }),
    { authorizationGeneration: 4, passwordChangedAt: null });
});

test('8: create with a fence a password change just killed is refused and stores nothing', async () => {
  await withDatabase(() => {
    const id = owner();
    const stale = currentApiKeyFence(id);
    stampPassword(id, Date.now() + 1_000);
    assert.throws(() => apiKeysDb.createApiKey(id, 'late', stale), identityChanged);
    assert.equal(keyCount(id), 0);
    assert.deepEqual(audits('api_key_created'), []);
  });
});

test('8: create with a stale generation alone (same password stamp) is refused', async () => {
  await withDatabase(() => {
    const id = owner();
    const stale = currentApiKeyFence(id);
    // A role round trip moves only the generation (trg_users_authorization_generation).
    getConnection().prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(id);
    getConnection().prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(id);
    assert.equal(currentApiKeyFence(id).passwordChangedAt, stale.passwordChangedAt);
    assert.throws(() => apiKeysDb.createApiKey(id, 'late', stale), identityChanged);
    assert.equal(keyCount(id), 0);
  });
});

test('8: re-enable with a stale fence is refused and the key stays disabled', async () => {
  await withDatabase(() => {
    const id = owner();
    const key = apiKeysDb.createApiKey(id, 'k', currentApiKeyFence(id));
    assert.equal(apiKeysDb.toggleApiKey(id, Number(key.id), false, currentApiKeyFence(id)), true);
    const stale = currentApiKeyFence(id);
    stampPassword(id, Date.now() + 1_000);
    assert.throws(() => apiKeysDb.toggleApiKey(id, Number(key.id), true, stale), identityChanged);
    assert.equal(isActive(Number(key.id)), 0);
  });
});

test('8: disable needs no current fence (it only reduces authority)', async () => {
  await withDatabase(() => {
    const id = owner();
    const key = apiKeysDb.createApiKey(id, 'k', currentApiKeyFence(id));
    const stale = currentApiKeyFence(id);
    stampPassword(id, Date.now() + 1_000);
    assert.equal(apiKeysDb.toggleApiKey(id, Number(key.id), false, stale), true);
    assert.equal(isActive(Number(key.id)), 0);
  });
});

test('8: a NULL password stamp on both sides is accepted (NULL-safe compare)', async () => {
  await withDatabase(() => {
    const id = owner();
    stampPassword(id, null);
    const fence = currentApiKeyFence(id);
    assert.equal(fence.passwordChangedAt, null);
    const key = apiKeysDb.createApiKey(id, 'legacy', fence);
    assert.equal(apiKeysDb.toggleApiKey(id, Number(key.id), false, fence), true);
    assert.equal(apiKeysDb.toggleApiKey(id, Number(key.id), true, fence), true);
    assert.equal(isActive(Number(key.id)), 1);
  });
});

test('8: a fence for a disabled account is refused', async () => {
  await withDatabase(() => {
    const id = owner();
    const fence = currentApiKeyFence(id);
    getConnection().prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(id);
    const nowFence = currentApiKeyFence(id);
    assert.throws(() => apiKeysDb.createApiKey(id, 'k', nowFence), identityChanged);
    assert.throws(() => apiKeysDb.createApiKey(id, 'k', fence), identityChanged);
    assert.equal(keyCount(id), 0);
  });
});

test('a key change does not move the login generation', async () => {
  await withDatabase(() => {
    const id = owner();
    const before = currentApiKeyFence(id);
    const key = apiKeysDb.createApiKey(id, 'k', before);
    apiKeysDb.toggleApiKey(id, Number(key.id), false, before);
    apiKeysDb.toggleApiKey(id, Number(key.id), true, before);
    apiKeysDb.deleteApiKey(id, Number(key.id));
    assert.deepEqual(currentApiKeyFence(id), before);
  });
});

test('toggle of an unknown key returns false, not identity_changed', async () => {
  await withDatabase(() => {
    const id = owner();
    assert.equal(apiKeysDb.toggleApiKey(id, 999_999, true, currentApiKeyFence(id)), false);
    assert.equal(apiKeysDb.toggleApiKey(id, 999_999, false, currentApiKeyFence(id)), false);
  });
});

test('10: a new key never revives the principal of a deleted max-id key', async () => {
  await withDatabase(() => {
    const id = owner();
    const fence = currentApiKeyFence(id);
    apiKeysDb.createApiKey(id, 'first', fence);
    const old = Number(apiKeysDb.createApiKey(id, 'second', fence).id);
    assert.equal(apiKeysDb.deleteApiKey(id, old), true);
    const fresh = Number(apiKeysDb.createApiKey(id, 'third', fence).id);
    assert.ok(fresh > old, `id ${fresh} must not reuse ${old}`);
    assert.equal(apiKeyCredentialState(getConnection(), { apiKeyId: old, userId: id }), 'invalid');
    assert.equal(apiKeyCredentialState(getConnection(), { apiKeyId: fresh, userId: id }), 'current');
  });
});

test('D5: create, toggle and delete are audited with the key id only', async () => {
  await withDatabase(() => {
    const id = owner();
    const fence = currentApiKeyFence(id);
    const key = apiKeysDb.createApiKey(id, 'secret-name', fence);
    const keyId = Number(key.id);
    apiKeysDb.toggleApiKey(id, keyId, false, fence);
    apiKeysDb.deleteApiKey(id, keyId);
    assert.equal(apiKeysDb.deleteApiKey(id, keyId), false, 'a second delete changes nothing');
    assert.deepEqual(audits('api_key_created'), [{ userId: id, metadata: { apiKeyId: keyId } }]);
    assert.deepEqual(audits('api_key_toggled'), [{ userId: id, metadata: { apiKeyId: keyId, isActive: false } }]);
    assert.deepEqual(audits('api_key_deleted'), [{ userId: id, metadata: { apiKeyId: keyId } }]);
    const raw = JSON.stringify(getConnection().prepare('SELECT metadata FROM audit_log').all());
    assert.ok(!raw.includes('secret-name') && !raw.includes(key.apiKey.slice(0, 10)), 'no name or prefix');
  });
});

test('D5: a failed audit write rolls the key write back', async () => {
  await withDatabase(() => {
    const id = owner();
    const fence = currentApiKeyFence(id);
    const key = Number(apiKeysDb.createApiKey(id, 'k', fence).id);
    getConnection().exec(`CREATE TRIGGER fail_key_audit BEFORE INSERT ON audit_log
      WHEN NEW.action IN ('api_key_created', 'api_key_deleted', 'api_key_toggled')
      BEGIN SELECT RAISE(ABORT, 'audit_down'); END`);
    assert.throws(() => apiKeysDb.createApiKey(id, 'k2', fence), /audit_down/);
    assert.throws(() => apiKeysDb.toggleApiKey(id, key, false, fence), /audit_down/);
    assert.throws(() => apiKeysDb.deleteApiKey(id, key), /audit_down/);
    assert.equal(keyCount(id), 1);
    assert.equal(isActive(key), 1);
  });
});
