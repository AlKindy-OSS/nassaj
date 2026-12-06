/**
 * B-1879: the first sign-in of an account whose stored hash is legacy bcrypt
 * must hand out a session that works on the very next request.
 *
 * The login upgrades the hash to argon2id. The SQLite trigger
 * trg_users_authorization_generation bumps users.authorization_generation on
 * any password_hash change, so a token minted from the row read BEFORE the
 * upgrade carries a stale auth_gen and authenticateToken refuses it
 * ("Token invalidated"). A real password change must still revoke every older
 * token. The real auth router, middleware and SQLite (with its triggers) run
 * together; only OIDC and the connector owner session are doubles.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before, mock } from 'node:test';
import { pathToFileURL } from 'node:url';

import bcrypt from 'bcrypt';
import express from 'express';
import jwt from 'jsonwebtoken';

import { closeConnection, initializeDatabase, userDb } from '../modules/database/index.js';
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
mock.module(url('./oidc.js'), { defaultExport: express.Router() });

let server: Server;
let origin: string;
let legacyHash: string;
let sequence = 0;
const previousFlag = process.env.MULTI_ACCOUNT_SWITCHING;
let restoreOriginEnv = () => {};

before(async () => {
  assert.ok(process.env.DATABASE_PATH, 'Use the isolated node test runner');
  process.env.MULTI_ACCOUNT_SWITCHING = 'false';
  await initializeDatabase();
  legacyHash = await bcrypt.hash(PASSWORD, 4);
  const { default: router } = await import('./auth.js');
  const middleware = await import('../middleware/auth.js');
  const app = express();
  app.use(express.json());
  app.use('/api/auth', router);
  app.get('/api/probe', middleware.authenticateToken, (req, res) => {
    res.json({ userId: (req as unknown as { user: { id: number } }).user.id });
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

let clientAddress = 0;
const freshIp = () => ({ 'CF-Connecting-IP': `203.0.${Math.floor(++clientAddress / 250)}.${clientAddress % 250}` });

function send(method: string, route: string, body: object | null, headers: Record<string, string> = {}) {
  return fetch(`${origin}${route}`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: { Origin: origin, 'Content-Type': 'application/json', ...freshIp(), ...headers },
  });
}
const login = (username: string, password = PASSWORD) =>
  send('POST', '/api/auth/login', { username, password });
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const probe = (token: string) => send('GET', '/api/probe', null, bearer(token));
const storedHash = (userId: number) => userDb.getRawById(userId)?.password_hash ?? '';

function legacyAccount() {
  const created = userDb.createUser(`b1879_user_${++sequence}`, legacyHash, 'user');
  assert.ok(storedHash(created.id).startsWith('$2'), 'fixture stores a legacy bcrypt hash');
  return created;
}

async function tokenOf(response: Response): Promise<string> {
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(typeof body.token, 'string', 'a JWT is issued');
  return body.token;
}

test('B-1879: first login with a legacy bcrypt hash yields a token the next request accepts', async () => {
  const user = legacyAccount();
  const token = await tokenOf(await login(user.username));
  assert.ok(storedHash(user.id).startsWith('$argon2id$'), 'the hash was upgraded on login');
  const claims = jwt.decode(token) as { auth_gen: number };
  assert.equal(claims.auth_gen, userDb.getRawById(user.id)?.authorization_generation,
    'the token carries the generation the upgrade left on the row');

  const response = await probe(token);
  assert.equal(response.status, 200, `the fresh token is accepted (got ${JSON.stringify(await response.clone().json())})`);
  assert.equal((await response.json()).userId, user.id);
});

test('B-1879: a second login after the upgrade still yields a working token', async () => {
  const user = legacyAccount();
  await tokenOf(await login(user.username));
  const second = await tokenOf(await login(user.username));
  assert.equal((await probe(second)).status, 200);
});

test('B-1879: two concurrent first logins both get working tokens and the generation moves once', async () => {
  const user = legacyAccount();
  const before = userDb.getRawById(user.id)?.authorization_generation ?? 0;
  const [first, second] = await Promise.all([login(user.username), login(user.username)]);
  const tokens = [await tokenOf(first), await tokenOf(second)];
  assert.equal(userDb.getRawById(user.id)?.authorization_generation, before + 1, 'one upgrade, one bump');
  const statuses = await Promise.all(tokens.map(async (token) => (await probe(token)).status));
  assert.deepEqual(statuses, [200, 200]);
});

test('B-1879: a failing hash upgrade still signs in with a working token', async (t) => {
  const user = legacyAccount();
  t.mock.method(userDb, 'upgradePasswordHashIfUnchanged', () => { throw new Error('disk I/O error'); });
  const logged = t.mock.method(console, 'error', () => {});
  const token = await tokenOf(await login(user.username));
  t.mock.restoreAll();
  assert.ok(storedHash(user.id).startsWith('$2'), 'the legacy hash is left in place');
  assert.equal((await probe(token)).status, 200);
  const entry = logged.mock.calls.find((call) => call.arguments[0] === 'Password rehash failed');
  assert.ok(entry, 'the failure is logged');
  assert.deepEqual(entry.arguments[1], { userId: user.id, error: 'disk I/O error' });
});

test('B-1879: a real password change still revokes older tokens and keeps the changer signed in', async () => {
  const user = legacyAccount();
  const older = await tokenOf(await login(user.username));
  const current = await tokenOf(await login(user.username));
  assert.equal((await probe(older)).status, 200, 'both sessions work before the change');

  const changed = await send('PATCH', '/api/auth/me/password',
    { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, bearer(current));
  assert.equal(changed.status, 200);
  const rotated = (await changed.json()).token;
  assert.equal(typeof rotated, 'string');

  const stale = await probe(older);
  assert.equal(stale.status, 401, 'an older session is revoked by the password change');
  assert.equal((await stale.json()).error, 'Token invalidated');
  assert.equal((await probe(current)).status, 401, 'the token used for the change is replaced');
  assert.equal((await probe(rotated)).status, 200, 'the rotated token works');
  assert.equal((await login(user.username)).status, 401, 'the old password no longer signs in');
  assert.equal((await probe(await tokenOf(await login(user.username, NEW_PASSWORD)))).status, 200);
});

test('B-1879: wallet mode — a legacy-hash login issues a device session that authenticates', async () => {
  process.env.MULTI_ACCOUNT_SWITCHING = 'true';
  try {
    const user = legacyAccount();
    const response = await login(user.username);
    assert.equal(response.status, 200);
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith('__Host-nassaj_device='));
    assert.ok(cookie, 'a device cookie is set');
    const secret = cookie.split(';', 1)[0].slice('__Host-nassaj_device='.length);
    const probed = await send('GET', '/api/probe', null, { Cookie: `__Host-nassaj_device=${secret}` });
    assert.equal(probed.status, 200);
    assert.ok(storedHash(user.id).startsWith('$argon2id$'));
  } finally {
    process.env.MULTI_ACCOUNT_SWITCHING = 'false';
  }
});
