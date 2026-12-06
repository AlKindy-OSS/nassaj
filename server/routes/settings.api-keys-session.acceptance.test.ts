/**
 * ADR-240 acceptance tests 1-6 (B-1881, B-1883), in the owner's terms, end to end:
 * the real auth router, the real JWT middleware, the real settings router and
 * SQLite with its triggers. Only the connector owner session is a double.
 * `/api/key-probe` authenticates with the same resolver the agent
 * API uses (apiKeysDb.resolveApiKey), so "the key works" means exactly that.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before, mock } from 'node:test';
import { pathToFileURL } from 'node:url';

import bcrypt from 'bcrypt';
import express from 'express';

import {
  apiKeysDb, closeConnection, getConnection, initializeDatabase, userDb,
} from '../modules/database/index.js';
import { writeDisabledRecordOn } from '../modules/database/repositories/sso-oidc-config.js';
import { currentApiKeyFence } from '../modules/database/repositories/api-key-fence.fixture.js';
import { hashPassword } from '../services/password.service.js';
import { multiAccountSwitchingEnabled } from '../utils/trusted-origin.js';
import { useWalletOriginEnv } from '../utils/__tests__/wallet-origin-env.js';

const url = (spec: string) => pathToFileURL(path.resolve(import.meta.dirname, spec)).href;
const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'a brand new passphrase 42';

mock.module(url('../modules/connectors/connector-owner-auth-session.js'), {
  namedExports: {
    recordConnectorOwnerAuthentication: () => {},
    clearConnectorOwnerAuthentication: () => {},
  },
});

let server: Server;
let origin: string;
let passwordHash: string;
let sequence = 0;
let clientAddress = 0;
const previousFlag = process.env.MULTI_ACCOUNT_SWITCHING;
let restoreOriginEnv = () => {};

before(async () => {
  assert.ok(process.env.DATABASE_PATH, 'Use the isolated node test runner');
  process.env.MULTI_ACCOUNT_SWITCHING = 'false';
  await initializeDatabase();
  writeDisabledRecordOn(getConnection(), 'owner', Date.now());
  passwordHash = await hashPassword(PASSWORD);
  const { default: authRouter } = await import('./auth.js');
  const { default: settingsRouter } = await import('./settings.js');
  const { authenticateToken } = await import('../middleware/auth.js');
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/settings', authenticateToken, settingsRouter);
  app.get('/api/probe', authenticateToken, (_req, res) => { res.json({ ok: true }); });
  app.get('/api/key-probe', (req, res) => {
    const resolution = apiKeysDb.resolveApiKey(String(req.headers['x-api-key'] ?? ''));
    res.status(resolution.ok ? 200 : 401).json({ ok: resolution.ok });
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  ({ origin, restore: restoreOriginEnv } = useWalletOriginEnv((server.address() as AddressInfo).port));
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeConnection();
  if (previousFlag === undefined) delete process.env.MULTI_ACCOUNT_SWITCHING;
  else process.env.MULTI_ACCOUNT_SWITCHING = previousFlag;
  restoreOriginEnv();
});

const freshIp = () => ({ 'CF-Connecting-IP': `198.51.${Math.floor(++clientAddress / 250)}.${clientAddress % 250}` });

async function send(method: string, route: string, body: object | null, headers: Record<string, string> = {}) {
  const response = await fetch(`${origin}${route}`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: { Origin: origin, 'Content-Type': 'application/json', ...freshIp(), ...headers },
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const probe = async (token: string) => (await send('GET', '/api/probe', null, bearer(token))).status;
const keyProbe = async (key: string) => (await send('GET', '/api/key-probe', null, { 'X-API-Key': key })).status;

/** A local account with a known password; `hash` defaults to argon2id. */
function account(role: 'owner' | 'admin', hash = passwordHash) {
  return userDb.createUser(`b1881_${role}_${++sequence}`, hash, role);
}

async function login(username: string, password = PASSWORD): Promise<string> {
  const response = await send('POST', '/api/auth/login', { username, password });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(typeof response.body.token, 'string');
  return response.body.token as string;
}

/** ADR-240 D6: create and re-enable carry step-up evidence (the current password). */
const STEP_UP = { method: 'password', password: PASSWORD };

async function createKey(token: string, keyName = 'integration') {
  return send('POST', '/api/settings/api-keys', { keyName, stepUp: STEP_UP }, bearer(token));
}

const keyCount = (userId: number) => apiKeysDb.getApiKeys(userId).length;
const revokedAudits = (userId: number) => (getConnection().prepare(`SELECT metadata FROM audit_log
  WHERE action = 'api_keys_revoked' AND user_id = ?`).all(userId) as Array<{ metadata: string }>)
  .map((row) => JSON.parse(row.metadata) as Record<string, unknown>);

test('1: creating an API key does not log me out, and the secret is returned once', async () => {
  const owner = account('owner');
  const [tabA, tabB] = [await login(owner.username), await login(owner.username)];
  const created = await createKey(tabA);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const apiKey = (created.body.apiKey as { apiKey: string }).apiKey;
  assert.match(apiKey, /^ck_[0-9a-f]{64}$/);
  assert.equal(await probe(tabA), 200, 'the tab that made the key still works');
  assert.equal(await probe(tabB), 200, 'a second tab still works');
  assert.equal(await keyProbe(apiKey), 200);
  const listed = await send('GET', '/api/settings/api-keys', null, bearer(tabA));
  assert.ok(!JSON.stringify(listed.body).includes(apiKey), 'the secret is never listed again');
});

test('2: deleting or disabling a key does not log me out', async () => {
  const owner = account('owner');
  const [tabA, tabB] = [await login(owner.username), await login(owner.username)];
  const first = (await createKey(tabA, 'one')).body.apiKey as { id: number };
  const second = (await createKey(tabA, 'two')).body.apiKey as { id: number };
  assert.equal((await send('PATCH', `/api/settings/api-keys/${first.id}/toggle`, { isActive: false }, bearer(tabA))).status, 200);
  assert.equal((await send('PATCH', `/api/settings/api-keys/${first.id}/toggle`,
    { isActive: true, stepUp: STEP_UP }, bearer(tabA))).status, 200);
  assert.equal((await send('DELETE', `/api/settings/api-keys/${second.id}`, null, bearer(tabA))).status, 200);
  assert.equal(await probe(tabA), 200);
  assert.equal(await probe(tabB), 200);
});

test('3: after I change my password, keys made before stop working', async () => {
  const owner = account('owner');
  const token = await login(owner.username);
  const key = ((await createKey(token)).body.apiKey as { apiKey: string }).apiKey;
  await createKey(token, 'second');
  assert.equal(await keyProbe(key), 200);
  const changed = await send('PATCH', '/api/auth/me/password',
    { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, bearer(token));
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(await keyProbe(key), 401);
  const listed = await send('GET', '/api/settings/api-keys', null, bearer(changed.body.token as string));
  assert.deepEqual(listed.body.apiKeys, [], 'the key is gone from the list');
  assert.deepEqual(revokedAudits(owner.id), [{ trigger: 'password_changed', targetUserId: owner.id, count: 2 }]);
});

for (const multiAccount of [false, true]) {
  test(`4: after an admin resets my password, my keys stop working (${multiAccount ? 'multi' : 'single'}-account)`, async () => {
    const owner = account('owner');
    const member = account('admin');
    const ownerToken = await login(owner.username);
    const key = apiKeysDb.createApiKey(member.id, 'member-key', currentApiKeyFence(member.id)).apiKey;
    assert.equal(await keyProbe(key), 200);
    process.env.MULTI_ACCOUNT_SWITCHING = String(multiAccount);
    try {
      assert.equal(multiAccountSwitchingEnabled(), multiAccount);
      const reset = await send('POST', `/api/auth/users/${member.id}/reset-password`, {}, bearer(ownerToken));
      assert.equal(reset.status, 200, JSON.stringify(reset.body));
    } finally {
      process.env.MULTI_ACCOUNT_SWITCHING = 'false';
    }
    assert.equal(await keyProbe(key), 401);
    assert.equal(keyCount(member.id), 0);
    assert.deepEqual(revokedAudits(member.id),
      [{ trigger: 'password_reset_by_admin', targetUserId: member.id, count: 1 }]);
  });
}

test('5: a legacy-hash upgrade on login does not delete my keys', async () => {
  const owner = account('owner', await bcrypt.hash(PASSWORD, 4));
  const key = apiKeysDb.createApiKey(owner.id, 'legacy', currentApiKeyFence(owner.id)).apiKey;
  const token = await login(owner.username);
  assert.ok(userDb.getRawById(owner.id)?.password_hash.startsWith('$argon2id$'), 'the hash was upgraded');
  assert.equal(await probe(token), 200);
  assert.equal(await keyProbe(key), 200);
  assert.equal(keyCount(owner.id), 1);
  assert.deepEqual(revokedAudits(owner.id), []);
});

test('6: key churn cannot lock me out, and I can always delete and disable', async () => {
  const owner = account('owner');
  const [thief, realOwner] = [await login(owner.username), await login(owner.username)];
  const statuses: number[] = [];
  const created: number[] = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const response = await createKey(thief, `flood-${attempt}`);
    statuses.push(response.status);
    if (response.status === 200) created.push((response.body.apiKey as { id: number }).id);
  }
  assert.deepEqual(statuses, [...Array(10).fill(200), 429, 429]);
  const limited = await createKey(thief, 'one-more');
  assert.equal(limited.body.code, 'api_key_rate_limited');
  assert.equal(await probe(realOwner), 200, 'the real owner stays signed in');
  assert.equal(await probe(thief), 200, 'no one is logged out by key churn');
  for (const id of created.slice(0, 5)) {
    assert.equal((await send('PATCH', `/api/settings/api-keys/${id}/toggle`, { isActive: false }, bearer(realOwner))).status, 200);
  }
  for (const id of created) {
    assert.equal((await send('DELETE', `/api/settings/api-keys/${id}`, null, bearer(realOwner))).status, 200);
  }
  assert.equal(keyCount(owner.id), 0);
  const reEnable = await send('PATCH', '/api/settings/api-keys/999999/toggle',
    { isActive: true, stepUp: STEP_UP }, bearer(realOwner));
  assert.equal(reEnable.status, 429, 're-enable shares the create limit');
});

test('D3: a create whose login was revoked mid-request gets 409 identity_changed and no key', async (t) => {
  const owner = account('owner');
  const token = await login(owner.username);
  // The request authenticates with the fence below; a concurrent sign-out-style
  // stamp lands between authentication and the insert.
  const original = apiKeysDb.createApiKey.bind(apiKeysDb);
  t.mock.method(apiKeysDb, 'createApiKey', (...args: Parameters<typeof apiKeysDb.createApiKey>) => {
    getConnection().prepare('UPDATE users SET password_changed_at = ? WHERE id = ?').run(Date.now() + 1_000, owner.id);
    return original(...args);
  });
  const response = await createKey(token);
  t.mock.restoreAll();
  assert.equal(response.status, 409);
  // Either the repository fence (error) or the response identity fence (code) answers.
  assert.ok([response.body.error, response.body.code].includes('identity_changed'), JSON.stringify(response.body));
  assert.equal(response.body.apiKey, undefined);
  assert.equal(keyCount(owner.id), 0);
});
