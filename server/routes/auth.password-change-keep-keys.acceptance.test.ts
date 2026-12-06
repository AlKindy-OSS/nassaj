/**
 * T-2146 acceptance (owner decision 2026-12-06, option b), in the owner's terms:
 * when I change my own password I may keep my API keys by unticking a box that
 * is ticked by default. Omitted or `revokeApiKeys: true` deletes every key (the
 * B-1883 behaviour); `false` keeps them working and is audited; any other value
 * is refused with 400 and changes nothing. An admin reset and a forced change
 * always delete the keys. Real auth router, JWT middleware and SQLite; only the
 * connector owner session is a double. `/api/key-probe` uses the same resolver
 * as the agent API (apiKeysDb.resolveApiKey).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before, mock } from 'node:test';
import { pathToFileURL } from 'node:url';

import express from 'express';

import {
  apiKeysDb, closeConnection, getConnection, initializeDatabase, userDb,
} from '../modules/database/index.js';
import { writeDisabledRecordOn } from '../modules/database/repositories/sso-oidc-config.js';
import { currentApiKeyFence } from '../modules/database/repositories/api-key-fence.fixture.js';
import { hashPassword } from '../services/password.service.js';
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
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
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
  return { status: response.status, body: await response.json() as Record<string, unknown>, response };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const keyProbe = async (key: string) => (await send('GET', '/api/key-probe', null, { 'X-API-Key': key })).status;
const keyCount = (userId: number) => apiKeysDb.getApiKeys(userId).length;
const storedHash = (userId: number) => userDb.getRawById(userId)?.password_hash;

function auditsOf(action: string, userId: number): Array<Record<string, unknown>> {
  return (getConnection().prepare('SELECT metadata FROM audit_log WHERE action = ? AND user_id = ? ORDER BY id')
    .all(action, userId) as Array<{ metadata: string }>)
    .map((row) => JSON.parse(row.metadata) as Record<string, unknown>);
}

/** An owner holding two working API keys, already signed in with a bearer token. */
async function ownerWithKeys(role: 'owner' | 'admin' = 'owner') {
  const user = userDb.createUser(`t2146_${role}_${++sequence}`, passwordHash, role);
  const keys = [0, 1].map((index) => apiKeysDb.createApiKey(user.id, `k${index}`, currentApiKeyFence(user.id)).apiKey);
  const login = await send('POST', '/api/auth/login', { username: user.username, password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  for (const key of keys) assert.equal(await keyProbe(key), 200);
  return { user, keys, token: login.body.token as string };
}

/** Runs `run` with multi-account switching set as asked, restoring single-account after. */
async function inMode<T>(multiAccount: boolean, run: () => Promise<T>): Promise<T> {
  process.env.MULTI_ACCOUNT_SWITCHING = String(multiAccount);
  try { return await run(); } finally { process.env.MULTI_ACCOUNT_SWITCHING = 'false'; }
}

const changeOwn = (token: string, extra: Record<string, unknown>) => send('PATCH', '/api/auth/me/password',
  { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, ...extra }, bearer(token));

for (const multiAccount of [false, true]) {
  const mode = multiAccount ? 'multi' : 'single';

  for (const [label, extra] of [['the box untouched (omitted)', {}], ['revokeApiKeys: true', { revokeApiKeys: true }]] as const) {
    test(`${mode}: changing my password with ${label} deletes every key`, async () => {
      const { user, keys, token } = await ownerWithKeys();
      const changed = await inMode(multiAccount, () => changeOwn(token, extra));
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      assert.equal(changed.body.success, true);
      assert.equal(changed.body.revokedApiKeys, 2);
      for (const key of keys) assert.equal(await keyProbe(key), 401);
      assert.equal(keyCount(user.id), 0);
      assert.deepEqual(auditsOf('api_keys_revoked', user.id), [{ trigger: 'password_changed', targetUserId: user.id, count: 2 }]);
      assert.deepEqual(auditsOf('api_keys_kept', user.id), []);
    });
  }

  test(`${mode}: unticking the box keeps my keys working and records that I kept them`, async () => {
    const { user, keys, token } = await ownerWithKeys();
    const before = storedHash(user.id);
    const changed = await inMode(multiAccount, () => changeOwn(token, { revokeApiKeys: false }));
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.revokedApiKeys, 0);
    assert.notEqual(storedHash(user.id), before, 'the password itself changed');
    for (const key of keys) assert.equal(await keyProbe(key), 200, 'a kept key still authenticates');
    assert.equal(keyCount(user.id), 2);
    assert.deepEqual(auditsOf('api_keys_revoked', user.id), []);
    assert.deepEqual(auditsOf('api_keys_kept', user.id), [{ trigger: 'password_changed', targetUserId: user.id, count: 2 }]);
    const relogin = await send('POST', '/api/auth/login', { username: user.username, password: NEW_PASSWORD });
    assert.equal(relogin.status, 200, 'the new password signs in');
  });

  test(`${mode}: an admin reset still deletes every key`, async () => {
    const { token: adminToken } = await ownerWithKeys('owner');
    const { user: member, keys } = await ownerWithKeys('admin');
    const reset = await inMode(multiAccount, () => send('POST', `/api/auth/users/${member.id}/reset-password`,
      { revokeApiKeys: false }, bearer(adminToken)));
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    for (const key of keys) assert.equal(await keyProbe(key), 401);
    assert.deepEqual(auditsOf('api_keys_revoked', member.id),
      [{ trigger: 'password_reset_by_admin', targetUserId: member.id, count: 2 }]);
  });
}

for (const invalid of ['false', 'true', 0, 1, null, {}, []] as unknown[]) {
  test(`revokeApiKeys=${JSON.stringify(invalid)} is refused with 400 and changes nothing`, async () => {
    const { user, keys, token } = await ownerWithKeys();
    const before = storedHash(user.id);
    const changed = await changeOwn(token, { revokeApiKeys: invalid });
    assert.equal(changed.status, 400, JSON.stringify(changed.body));
    assert.equal(typeof changed.body.error, 'string');
    assert.equal(storedHash(user.id), before, 'the password is not changed');
    for (const key of keys) assert.equal(await keyProbe(key), 200);
    const relogin = await send('POST', '/api/auth/login', { username: user.username, password: PASSWORD });
    assert.equal(relogin.status, 200, 'the old password still signs in');
  });
}

test('a forced password change deletes every key even when the box is unticked', async () => {
  const user = userDb.createUser(`t2146_forced_${++sequence}`, passwordHash, 'admin');
  const key = apiKeysDb.createApiKey(user.id, 'forced', currentApiKeyFence(user.id)).apiKey;
  getConnection().prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(user.id);
  const login = await send('POST', '/api/auth/login', { username: user.username, password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const limited = login.response.headers.getSetCookie()
    .find((cookie) => cookie.startsWith('__Host-nassaj_password_change='));
  assert.ok(limited, 'the forced-change cookie is issued');
  const cookie = limited.split(';', 1)[0]!;
  const csrf = await send('GET', '/api/auth/mutation-csrf?method=PATCH&path=/api/auth/me/password', null, { Cookie: cookie });
  const changed = await send('PATCH', '/api/auth/me/password',
    { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, revokeApiKeys: false },
    { Cookie: cookie, 'X-CSRF-Token': csrf.body.csrfToken as string });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.revokedApiKeys, 1);
  assert.equal(await keyProbe(key), 401);
  assert.deepEqual(auditsOf('api_keys_kept', user.id), []);
});

/** Fetches a change-password-scoped CSRF token for the cookie-authenticated caller. */
async function passwordCsrf(cookie: string): Promise<string> {
  const csrf = await send('GET', '/api/auth/mutation-csrf?method=PATCH&path=/api/auth/me/password', null, { Cookie: cookie });
  assert.equal(csrf.status, 200, JSON.stringify(csrf.body));
  return csrf.body.csrfToken as string;
}

const cookieValue = (response: Response, name: string) => response.headers.getSetCookie()
  .find((cookie) => cookie.startsWith(`${name}=`))?.split(';', 1)[0];

test('multi: a forced change through the limited cookie deletes every key even when unticked', async () => {
  const user = userDb.createUser(`t2146_forced_multi_${++sequence}`, passwordHash, 'admin');
  const key = apiKeysDb.createApiKey(user.id, 'forced', currentApiKeyFence(user.id)).apiKey;
  getConnection().prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(user.id);
  await inMode(true, async () => {
    const login = await send('POST', '/api/auth/login', { username: user.username, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.passwordChangeRequired, true);
    const cookie = cookieValue(login.response, '__Host-nassaj_password_change');
    assert.ok(cookie, 'the forced-change cookie is issued');
    const changed = await send('PATCH', '/api/auth/me/password',
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, revokeApiKeys: false },
      { Cookie: cookie, 'X-CSRF-Token': await passwordCsrf(cookie) });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.ok(changed.body.wallet, 'completeForcedPasswordRotation established the wallet');
    assert.equal(changed.body.revokedApiKeys, 1);
  });
  assert.equal(await keyProbe(key), 401);
  assert.deepEqual(auditsOf('api_keys_kept', user.id), []);
});

const liveSlotsOf = (userId: number) => getConnection().prepare(`SELECT id, password_stamp AS stamp
  FROM device_account_slots WHERE user_id = ? AND revoked_at IS NULL`).all(userId) as Array<{ id: string; stamp: number }>;

test('multi: keeping the keys from a real device session preserves that slot and session', async () => {
  const user = userDb.createUser(`t2146_device_${++sequence}`, passwordHash, 'owner');
  const keys = [0, 1].map((index) => apiKeysDb.createApiKey(user.id, `d${index}`, currentApiKeyFence(user.id)).apiKey);
  await inMode(true, async () => {
    const login = await send('POST', '/api/auth/login', { username: user.username, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.token, undefined, 'wallet mode issues a device session, not a JWT');
    const device = cookieValue(login.response, '__Host-nassaj_device');
    assert.ok(device, 'a device cookie is issued');
    const [slot] = liveSlotsOf(user.id);
    assert.ok(slot, 'login created one live slot');
    const changed = await send('PATCH', '/api/auth/me/password',
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, revokeApiKeys: false },
      { Cookie: device, 'X-CSRF-Token': await passwordCsrf(device) });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.revokedApiKeys, 0);
    assert.equal(changed.body.token, undefined);
    assert.equal(cookieValue(changed.response, '__Host-nassaj_device'), undefined, 'the device is not replaced');
    const stamp = userDb.getRawById(user.id)?.password_changed_at;
    assert.deepEqual(liveSlotsOf(user.id), [{ id: slot.id, stamp }], 'the same slot survives, restamped');
    const me = await send('GET', '/api/auth/me', null, { Cookie: device });
    assert.equal(me.status, 200, 'the same device session still authenticates');
  });
  for (const key of keys) assert.equal(await keyProbe(key), 200, 'a kept key still authenticates');
  assert.deepEqual(auditsOf('api_keys_kept', user.id), [{ trigger: 'password_changed', targetUserId: user.id, count: 2 }]);
  assert.deepEqual(auditsOf('api_keys_revoked', user.id), []);
});
