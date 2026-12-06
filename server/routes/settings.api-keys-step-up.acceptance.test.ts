/**
 * ADR-240 D6 (T-2144) acceptance, in the owner's terms: creating an API key or
 * switching a disabled one back on needs a fresh identity check, for everyone.
 *
 * Two apps share one real SQLite database and the real settings router:
 *  - `/api` runs the real auth router and JWT middleware ("a stolen token"),
 *  - `/as` injects an authenticated principal, for the SSO-linked member whose
 *    JWT validity under the SSO policy is covered by the auth suites.
 * The step-up verifier, passkey ceremony (software authenticator), OIDC grant
 * store and limiters are the real ones. An OIDC grant is issued straight from
 * the grant store, as the step-up callback does (oidc.step-up.test.ts).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before, mock } from 'node:test';
import { pathToFileURL } from 'node:url';

import express from 'express';

import {
  apiKeysDb, closeConnection, getConnection, initializeDatabase, userDb, userIdentitiesDb,
} from '../modules/database/index.js';
import { deleteDisabledRecordOn, writeDisabledRecordOn } from '../modules/database/repositories/sso-oidc-config.js';
import { currentApiKeyFence } from '../modules/database/repositories/api-key-fence.fixture.js';
import { oidcStepUpGrantStore } from '../services/oidc-step-up-grant.store.js';
import { hashPassword } from '../services/password.service.js';
import { SSO_ONLY_PASSWORD_HASH } from '../services/sso-only-password.js';
import { consumeStepUpAttempt } from '../services/step-up-quota.js';
import { createRegistrationOptions, createStepUpOptions, verifyRegistration } from '../services/webauthn.service.js';
import { createSoftAuthenticator } from '../services/webauthn-soft-authenticator.fixture.js';
import { useWalletOriginEnv } from '../utils/__tests__/wallet-origin-env.js';

const url = (spec: string) => pathToFileURL(path.resolve(import.meta.dirname, spec)).href;
const PASSWORD = 'correct horse battery staple';
const TXN = 'K'.repeat(43);
const TXN_COOKIE = { Cookie: `__Host-oidc-txn=${TXN}` };

mock.module(url('../modules/connectors/connector-owner-auth-session.js'), {
  namedExports: { recordConnectorOwnerAuthentication: () => {}, clearConnectorOwnerAuthentication: () => {} },
});

let server: Server;
let origin: string;
let passwordHash: string;
let sequence = 0;
let clientAddress = 0;
let injected: { id: number; role: string } = { id: 0, role: 'user' };
let restoreOriginEnv = () => {};
const previousFlag = process.env.MULTI_ACCOUNT_SWITCHING;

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
  app.use('/as', (req, _res, next) => {
    const row = getConnection().prepare(`SELECT authorization_generation, password_changed_at
      FROM users WHERE id = ?`).get(injected.id) as Record<string, unknown> | undefined;
    (req as { user?: unknown }).user = { ...row, ...injected };
    next();
  }, settingsRouter);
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

const freshIp = () => ({ 'CF-Connecting-IP': `203.0.${Math.floor(++clientAddress / 250)}.${clientAddress % 250}` });

async function send(method: string, route: string, body: object | null, headers: Record<string, string> = {}) {
  const response = await fetch(`${origin}${route}`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: { Origin: origin, 'Content-Type': 'application/json', ...freshIp(), ...headers },
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const probeStatus = async (token: string) =>
  (await send('GET', '/api/settings/api-keys', null, bearer(token))).status;
const password = (value = PASSWORD) => ({ method: 'password', password: value });
const keysOf = (userId: number) => apiKeysDb.getApiKeys(userId) as Array<{ id: number; is_active: number }>;

function account(role: 'owner' | 'admin') {
  return userDb.createUser(`t2144_${role}_${++sequence}`, passwordHash, role);
}

async function login(username: string): Promise<string> {
  const response = await send('POST', '/api/auth/login', { username, password: PASSWORD });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.token as string;
}

const create = (token: string, stepUp?: unknown, keyName = 'integration') =>
  send('POST', '/api/settings/api-keys', { keyName, ...(stepUp === undefined ? {} : { stepUp }) }, bearer(token));
const toggle = (token: string, id: number, isActive: boolean, stepUp?: unknown) =>
  send('PATCH', `/api/settings/api-keys/${id}/toggle`, { isActive, ...(stepUp === undefined ? {} : { stepUp }) },
    bearer(token));

/** A disabled key of `userId`, made directly (not through the gate under test). */
function disabledKey(userId: number): number {
  const { id } = apiKeysDb.createApiKey(userId, 'disabled', currentApiKeyFence(userId)) as { id: number };
  apiKeysDb.toggleApiKey(userId, id, false, currentApiKeyFence(userId));
  return id;
}

const deniedAudits = (userId: number) => (getConnection().prepare(`SELECT metadata FROM audit_log
  WHERE action = 'api_key_step_up_denied' AND user_id = ? ORDER BY id`).all(userId) as Array<{ metadata: string }>)
  .map((row) => JSON.parse(row.metadata) as Record<string, unknown>);

/** Runs `run` with the SSO policy enforced (no owner-disabled record). */
async function withSsoEnforced(run: () => Promise<void>) {
  deleteDisabledRecordOn(getConnection());
  try { await run(); } finally { writeDisabledRecordOn(getConnection(), 'owner', Date.now()); }
}

test('a stolen login token alone cannot create a key or switch one back on', async () => {
  const owner = account('owner');
  const token = await login(owner.username);
  const created = await create(token);
  assert.equal(created.status, 403);
  assert.deepEqual([created.body.code, created.body.methods], ['step_up_required', ['password']]);
  assert.equal(created.body.apiKey, undefined);
  const keyId = disabledKey(owner.id);
  const reEnabled = await toggle(token, keyId, true);
  assert.equal(reEnabled.status, 403);
  assert.equal(reEnabled.body.code, 'step_up_required');
  const wrong = await create(token, password('not my password'));
  assert.deepEqual([wrong.status, wrong.body.code], [401, 'step_up_failed']);
  assert.deepEqual(keysOf(owner.id).map((key) => key.is_active), [0], 'nothing minted, still disabled');
  assert.deepEqual(deniedAudits(owner.id).map((row) => [row.action, row.method, row.code]), [
    ['create', 'password', 'step_up_failed'],
  ], 'a first request without evidence is not a failure and is not audited');
  assert.equal(await probeStatus(token), 200, 'a 401 step_up_failed never ends the login');
  assert.ok(!JSON.stringify(deniedAudits(owner.id)).includes('not my password'), 'evidence is never audited');
});

test('with my password I can create a key and switch a disabled one back on', async () => {
  const admin = account('admin');
  const token = await login(admin.username);
  const created = await create(token, password());
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.match((created.body.apiKey as { apiKey: string }).apiKey, /^ck_[0-9a-f]{64}$/);
  const keyId = disabledKey(admin.id);
  assert.equal((await toggle(token, keyId, true, password())).status, 200);
  assert.ok(keysOf(admin.id).every((key) => key.is_active === 1));
});

test('with my passkey I can create a key, and the same passkey answer cannot be replayed', async () => {
  const admin = account('admin');
  const token = await login(admin.username);
  const authenticator = createSoftAuthenticator();
  const registration = await createRegistrationOptions(admin);
  await verifyRegistration(admin, authenticator.register(registration.challenge), 'key');
  const refused = await create(token);
  assert.deepEqual(refused.body.methods, ['password', 'passkey']);
  const options = await createStepUpOptions(admin, 'api_key_mint');
  const evidence = { method: 'passkey', response: authenticator.assert(options.challenge) };
  assert.equal((await create(token, evidence)).status, 200);
  assert.deepEqual([(await create(token, evidence)).status, keysOf(admin.id).length], [401, 1]);
  const foreign = await createStepUpOptions(admin, 'connector_owner');
  const crossAudience = { method: 'passkey', response: authenticator.assert(foreign.challenge) };
  assert.equal((await create(token, crossAudience)).status, 401, 'a connector_owner challenge does not mint keys');
});

test('disabling and deleting a key never need an identity check', async () => {
  const owner = account('owner');
  const token = await login(owner.username);
  const { id } = apiKeysDb.createApiKey(owner.id, 'live', currentApiKeyFence(owner.id)) as { id: number };
  assert.equal((await toggle(token, id, false)).status, 200);
  assert.equal((await send('DELETE', `/api/settings/api-keys/${id}`, null, bearer(token))).status, 200);
  assert.equal(keysOf(owner.id).length, 0);
  assert.deepEqual(deniedAudits(owner.id), []);
});

test('a member must change the password first: password evidence is refused', async () => {
  const admin = account('admin');
  getConnection().prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(admin.id);
  injected = { id: admin.id, role: 'admin' };
  const refused = await send('POST', '/as/api-keys', { keyName: 'x', stepUp: password() });
  assert.deepEqual([refused.status, refused.body.code], [403, 'password_change_required']);
  assert.equal(keysOf(admin.id).length, 0);
});

/** An SSO-linked admin under the enforced policy, addressed through `/as`. */
function ssoLinkedAdmin() {
  const admin = account('admin');
  userIdentitiesDb.link(admin.id, 'https://idp.example', `t2144-${admin.id}`);
  injected = { id: admin.id, role: 'admin' };
  return admin;
}

const grantFor = (userId: number, audience: string) =>
  oidcStepUpGrantStore.issue({ userId, audience, browserTransaction: TXN }) as string;
const asCreate = (stepUp?: unknown) =>
  send('POST', '/as/api-keys', { keyName: 'sso', ...(stepUp === undefined ? {} : { stepUp }) }, TXN_COOKIE);

test('an SSO member creates a key with an SSO check for api_key_mint, once', async () => {
  await withSsoEnforced(async () => {
    const admin = ssoLinkedAdmin();
    const refused = await asCreate();
    assert.deepEqual([refused.status, refused.body.code, refused.body.methods],
      [403, 'sso_step_up_required', ['oidc_grant']]);
    const grant = grantFor(admin.id, 'api_key_mint');
    assert.equal((await asCreate({ method: 'oidc_grant', grant })).status, 200);
    const replay = await asCreate({ method: 'oidc_grant', grant });
    assert.deepEqual([replay.status, replay.body.code], [401, 'step_up_failed'], 'a grant cannot be replayed');
    const keyId = disabledKey(admin.id);
    const reEnable = await send('PATCH', `/as/api-keys/${keyId}/toggle`,
      { isActive: true, stepUp: { method: 'oidc_grant', grant: grantFor(admin.id, 'api_key_mint') } }, TXN_COOKIE);
    assert.equal(reEnable.status, 200);
    assert.equal(keysOf(admin.id).length, 2);
  });
});

test('an SSO member cannot use a connector grant or a password to mint a key', async () => {
  await withSsoEnforced(async () => {
    const admin = ssoLinkedAdmin();
    const connector = await asCreate({ method: 'oidc_grant', grant: grantFor(admin.id, 'connector_owner') });
    assert.deepEqual([connector.status, connector.body.code], [401, 'step_up_failed']);
    const local = await asCreate(password());
    assert.deepEqual([local.status, local.body.code], [403, 'sso_step_up_required']);
    assert.equal(keysOf(admin.id).length, 0);
  });
});

test('the owner is never SSO-only: a linked owner still uses the password', async () => {
  await withSsoEnforced(async () => {
    const owner = account('owner');
    userIdentitiesDb.link(owner.id, 'https://idp.example', `t2144-owner-${owner.id}`);
    injected = { id: owner.id, role: 'owner' };
    const refused = await asCreate();
    assert.deepEqual([refused.body.code, refused.body.methods], ['step_up_required', ['password']]);
    assert.equal((await asCreate(password())).status, 200);
  });
});

test('the rate limit answers before any identity check and spends none of its quota', async () => {
  const admin = account('admin');
  const token = await login(admin.username);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal((await create(token, password('wrong ' + attempt))).status, attempt < 5 ? 401 : 429);
  }
  const fresh = account('admin');
  const freshToken = await login(fresh.username);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal((await create(freshToken, undefined, `k${attempt}`)).status, 403);
  }
  const limited = await create(freshToken, password('wrong'));
  assert.deepEqual([limited.status, limited.body.code], [429, 'api_key_rate_limited']);
  const quotaLeft = Array.from({ length: 5 }, () => consumeStepUpAttempt(fresh.id).allowed);
  assert.deepEqual(quotaLeft, [true, true, true, true, true], 'the step-up quota was never touched');
  assert.equal(await probeStatus(freshToken), 200);
});

test('an SSO-only account outside enforced SSO gets an honest step_up_unavailable_for_account', async () => {
  const admin = userDb.createUser(`t2144_ssoonly_${++sequence}`, SSO_ONLY_PASSWORD_HASH, 'admin');
  userIdentitiesDb.link(admin.id, 'https://idp.example', `t2144-only-${admin.id}`);
  injected = { id: admin.id, role: 'admin' };
  const bare = await asCreate();
  assert.deepEqual([bare.status, bare.body.code, bare.body.methods], [403, 'step_up_unavailable_for_account', []]);
  const tried = await asCreate(password());
  assert.deepEqual([tried.status, tried.body.code], [403, 'step_up_unavailable_for_account']);
  const keyId = disabledKey(admin.id);
  const reEnable = await send('PATCH', `/as/api-keys/${keyId}/toggle`, { isActive: true, stepUp: password() });
  assert.equal(reEnable.body.code, 'step_up_unavailable_for_account');
  assert.equal(keysOf(admin.id).filter((key) => key.is_active === 1).length, 0);
  assert.equal(consumeStepUpAttempt(admin.id).allowed, true);
});
