import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';
import test, { after, before, mock } from 'node:test';

import express from 'express';

import {
  closeConnection, deviceAccountSessionsDb, getConnection, initializeDatabase, userDb, userIdentitiesDb, pushSubscriptionsDb,
} from '../modules/database/index.js';
import { bindDeviceHttpResponseLifetime, connectionRevocationRegistry, SSEStreamWriter } from '../modules/account-wallet/index.js';
import { hashPassword } from '../services/password.service.js';
import { useWalletOriginEnv } from '../utils/__tests__/wallet-origin-env.js';

// Mock unrelated external authentication boundaries; exercise the real router,
// local verifier, limiter, middleware and SQLite wallet transactions together.
mock.module(new URL('./webauthn.js', import.meta.url).href, { defaultExport: express.Router() });
mock.module(new URL('./oidc.js', import.meta.url).href, { defaultExport: express.Router() });

let server: Server;
let origin: string;
let passwordHash: string;
let sequence = 0;
let authenticateWebSocketForTest: (token: string) => unknown;
let generateTokenForTest: (user: unknown) => string;
let delayedReadStarted = Promise.withResolvers<void>();
let releaseDelayedRead = Promise.withResolvers<void>();
let documentWrites = 0;
const previousFlag = process.env.MULTI_ACCOUNT_SWITCHING;
let restoreOriginEnv = () => {};

before(async () => {
  assert.ok(process.env.DATABASE_PATH, 'Use the isolated node test runner');
  process.env.MULTI_ACCOUNT_SWITCHING = 'true';
  await initializeDatabase();
  passwordHash = await hashPassword('correct horse battery staple');
  const { default: router } = await import('./auth.js');
  const { authenticateToken, authenticateWebSocket, generateToken } = await import('../middleware/auth.js');
  authenticateWebSocketForTest = authenticateWebSocket;
  generateTokenForTest = generateToken;
  const app = express();
  // T-2200: production composition, no app-wide body parser.
  app.use('/api/auth', router);
  app.get('/api/auth-test/events', authenticateToken, (request, response) => {
    response.set('Content-Type', 'text/event-stream');
    const writer = new SSEStreamWriter(response, request.user.id, request.user);
    writer.send({ type: 'ready' });
  });
  app.get('/api/auth-test/delayed-disclosure', authenticateToken, async (_request, response) => {
    delayedReadStarted.resolve();
    await releaseDelayedRead.promise;
    response.json({ privateValue: 'must-not-cross-identity-switch' });
  });
  app.post('/api/auth-test/document-write', authenticateToken, async (request, response) => {
    await Promise.resolve();
    if (request.assertCurrentIdentity?.() === false) {
      return response.status(409).json({ code: 'identity_changed' });
    }
    documentWrites += 1;
    return response.status(201).json({ success: true });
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

function fixture() {
  const id = ++sequence;
  const first = userDb.createUser(`wallet_owner_${id}`, passwordHash, 'owner');
  const email = `wallet_candidate_${id}@example.test`;
  userDb.createUser(email, passwordHash, 'user');
  const device = deviceAccountSessionsDb.create(first.id, 60_000);
  const cookie = `__Host-nassaj_device=${device.secret}`;
  const request = (route: string, options: RequestInit = {}) => fetch(`${origin}/api/auth${route}`, {
    ...options, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', ...options.headers },
  });
  const csrf = async (action: string) => {
    const response = await request(`/accounts/csrf?action=${action}`);
    assert.equal(response.status, 200);
    return (await response.json()).csrfToken as string;
  };
  const mutationCsrf = async (method: string, path: string) => {
    const query = new URLSearchParams({ method, path });
    const response = await request(`/mutation-csrf?${query.toString()}`);
    assert.equal(response.status, 200);
    return (await response.json()).csrfToken as string;
  };
  const genericMutate = async (route: string, body: object, method = 'POST') => request(route, {
    method,
    body: JSON.stringify(body),
    headers: { 'X-CSRF-Token': await mutationCsrf(method, `/api/auth${route}`) },
  });
  const mutate = async (route: string, action: string, body: object, method = 'POST', ip?: string) => request(route, {
    method, body: JSON.stringify(body),
    headers: { 'X-CSRF-Token': await csrf(action), ...(ip ? { 'CF-Connecting-IP': ip } : {}) },
  });
  return { device, email, request, csrf, mutationCsrf, genericMutate, mutate };
}

test('wallet login requires the exact application Origin while legacy JWT login stays compatible', async () => {
  const f = fixture();
  const body = JSON.stringify({ username: f.email, password: 'correct horse battery staple' });
  const missing = await fetch(`${origin}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  });
  assert.equal(missing.status, 403);
  assert.equal((await missing.json()).code, 'origin_rejected');
  const foreign = await fetch(`${origin}/api/auth/login`, {
    method: 'POST', headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' }, body,
  });
  assert.equal(foreign.status, 403);
  const accepted = await fetch(`${origin}/api/auth/login`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body,
  });
  assert.equal(accepted.status, 200);
  assert.match(accepted.headers.get('set-cookie') ?? '', /__Host-nassaj_device=/u);

  process.env.MULTI_ACCOUNT_SWITCHING = 'false';
  try {
    const legacy = await fetch(`${origin}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    assert.equal(legacy.status, 200);
    assert.equal(typeof (await legacy.json()).token, 'string');
  } finally { process.env.MULTI_ACCOUNT_SWITCHING = 'true'; }
});

test('local add preserves identity, exposes no credentials and rejects stale generations', async () => {
  const f = fixture();
  const response = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  const wallet = await response.json();
  assert.equal(wallet.activeSlotId, f.device.wallet.activeSlotId);
  assert.equal(wallet.accounts.length, 2);
  assert.equal(wallet.generation, 2);
  assert.equal(wallet.token, undefined);
  for (const account of wallet.accounts) {
    assert.equal(account.userId, undefined);
    assert.equal(account.email, undefined);
    assert.equal(account.password, undefined);
  }
  const second = wallet.accounts.find((account: { isActive: boolean }) => !account.isActive);
  const stale = await f.mutate('/accounts/switch', 'switch', { slotId: second.slotId, expectedGeneration: 1 });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'wallet_generation_conflict');
  assert.equal(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId)?.activeSlotId, wallet.activeSlotId);
});

test('unknown email and wrong password have identical failures and leave the wallet unchanged', async () => {
  const f = fixture();
  const wrong = await f.mutate('/accounts/add', 'add', { identifier: f.email, password: 'wrong', expectedGeneration: 1 });
  const absent = await f.mutate('/accounts/add', 'add', { identifier: 'absent@example.test', password: 'wrong', expectedGeneration: 1 });
  assert.equal(wrong.status, 401);
  assert.equal(absent.status, 401);
  assert.deepEqual(await wrong.json(), await absent.json());
  assert.deepEqual(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId), f.device.wallet);
});

test('compound limiter rejects the sixth device/IP/candidate attempt', async () => {
  const f = fixture();
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await f.mutate('/accounts/add', 'add', {
      identifier: attempt % 2 ? ` ${f.email.toUpperCase()} ` : f.email,
      password: 'wrong', expectedGeneration: 1,
    });
    assert.equal(response.status, attempt === 5 ? 429 : 401);
    assert.equal((await response.json()).code, 'add_account_failed');
    if (attempt === 5) assert.ok(Number(response.headers.get('retry-after')) > 0);
  }
});

test('device limiter is independent from candidate and compound buckets', async () => {
  const f = fixture();
  for (let attempt = 0; attempt < 9; attempt++) {
    const response = await f.mutate('/accounts/add', 'add', {
      identifier: `distinct_${sequence}_${attempt}@example.test`,
      password: 'wrong', expectedGeneration: 1,
    });
    assert.equal(response.status, attempt === 8 ? 429 : 401);
    assert.equal((await response.json()).code, 'add_account_failed');
  }
});

test('candidate limiter is independent across devices', async () => {
  const candidate = `shared_candidate_${sequence}@example.test`;
  for (let attempt = 0; attempt < 9; attempt++) {
    const f = fixture();
    const response = await f.mutate('/accounts/add', 'add', {
      identifier: candidate, password: 'wrong', expectedGeneration: 1,
    });
    // T-2035: the per-identifier throttle (shared with /login) locks after the
    // fifth failure; the candidate limiter still answers first at its own cap.
    const expected = attempt < 5 ? [401, 'add_account_failed']
      : attempt < 8 ? [429, 'login_temporarily_locked'] : [429, 'add_account_failed'];
    assert.equal(response.status, expected[0]);
    assert.equal((await response.json()).code, expected[1]);
  }
});

test('every wallet mutation rejects an unrelated action token and foreign or missing origin', async () => {
  for (const [route, method, action] of [
    ['/accounts/add', 'POST', 'add'], ['/accounts/switch', 'POST', 'switch'],
    [`/accounts/slot_${'a'.repeat(20)}`, 'DELETE', `remove&slotId=slot_${'a'.repeat(20)}`],
    ['/logout', 'POST', 'logout'], ['/logout-all', 'POST', 'logout_all'],
  ]) {
    const f = fixture();
    for (const headers of [
      { 'X-CSRF-Token': await f.csrf(action === 'add' ? 'switch' : 'add') },
      { 'X-CSRF-Token': await f.csrf(action), Origin: 'https://foreign.example' },
      { 'X-CSRF-Token': await f.csrf(action), Origin: '' },
    ]) {
      const response = await f.request(route, { method, headers, body: '{"expectedGeneration":1}' });
      assert.equal(response.status, 403, `${method} ${route}`);
      assert.equal((await response.json()).code, 'csrf_or_origin_rejected');
    }
    assert.deepEqual(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId), f.device.wallet);
  }
});

test('device-cookie mutations require method/path token and reject it after an account switch', async () => {
  const f = fixture();
  const missing = await f.request('/me/avatar-choice', {
    method: 'PATCH', body: JSON.stringify({ color: 'rose' }),
  });
  assert.equal(missing.status, 403);
  assert.equal((await missing.json()).code, 'csrf_or_origin_rejected');

  const wrongPathToken = await f.mutationCsrf('PATCH', '/api/auth/me/username');
  const wrongPath = await f.request('/me/avatar-choice', {
    method: 'PATCH', body: JSON.stringify({ color: 'rose' }),
    headers: { 'X-CSRF-Token': wrongPathToken },
  });
  assert.equal(wrongPath.status, 403);

  const added = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  const wallet = await added.json();
  const staleToken = await f.mutationCsrf('PATCH', '/api/auth/me/avatar-choice');
  const second = wallet.accounts.find((account: { isActive: boolean }) => !account.isActive);
  const switched = await f.mutate('/accounts/switch', 'switch', {
    slotId: second.slotId, expectedGeneration: 2,
  });
  assert.equal(switched.status, 200);
  const stale = await f.request('/me/avatar-choice', {
    method: 'PATCH', body: JSON.stringify({ color: 'rose' }),
    headers: { 'X-CSRF-Token': staleToken },
  });
  assert.equal(stale.status, 403);
  assert.equal((await stale.json()).code, 'csrf_or_origin_rejected');
});

test('an async response cannot disclose the old account after a wallet switch', async () => {
  delayedReadStarted = Promise.withResolvers<void>();
  releaseDelayedRead = Promise.withResolvers<void>();
  const f = fixture();
  const added = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  const wallet = await added.json();
  const pending = fetch(`${origin}/api/auth-test/delayed-disclosure`, {
    headers: { Cookie: `__Host-nassaj_device=${f.device.secret}` },
  });
  await delayedReadStarted.promise;
  const second = wallet.accounts.find((account: { isActive: boolean }) => !account.isActive);
  const switched = await f.mutate('/accounts/switch', 'switch', {
    slotId: second.slotId, expectedGeneration: 2,
  });
  assert.equal(switched.status, 200);
  releaseDelayedRead.resolve();
  const response = await pending;
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.code, 'identity_changed');
  assert.equal(body.notStarted, false);
  assert.equal(body.effectState, 'outcome_unknown');
  assert.equal(body.privateValue, undefined);
});

test('bearer mutations remain independent of the cookie CSRF contract', async () => {
  const f = fixture();
  const user = userDb.getUserById(f.device.principal.userId);
  const response = await fetch(`${origin}/api/auth/me/avatar-choice`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${generateTokenForTest(user)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ color: 'teal' }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).avatarUrl, 'color:teal');
});

test('direct document-style cookie writes pass through the shared mutation guard', async () => {
  const f = fixture();
  documentWrites = 0;
  const url = `${origin}/api/auth-test/document-write`;
  const headers = { Cookie: `__Host-nassaj_device=${f.device.secret}`, Origin: origin,
    'Content-Type': 'application/json' };
  const denied = await fetch(url, { method: 'POST', headers, body: '{}' });
  assert.equal(denied.status, 403);
  assert.equal(documentWrites, 0);
  const csrfResponse = await f.request(`/mutation-csrf?${new URLSearchParams({
    method: 'POST', path: '/api/auth-test/document-write',
  })}`);
  assert.equal(csrfResponse.status, 200);
  const csrfToken = (await csrfResponse.json()).csrfToken;
  const accepted = await fetch(url, {
    method: 'POST', headers: { ...headers, 'X-CSRF-Token': csrfToken }, body: '{}',
  });
  assert.equal(accepted.status, 201);
  assert.equal(documentWrites, 1);
});

test('switch closes old realtime identity; logout selects remaining account and device logout revokes cookie', async () => {
  const f = fixture();
  const added = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  const wallet = await added.json();
  const second = wallet.accounts.find((account: { isActive: boolean }) => !account.isActive);
  const current = deviceAccountSessionsDb.resolve(f.device.secret)!;
  const closed: unknown[] = [];
  const unregister = connectionRevocationRegistry.register({ close: (...args) => { closed.push(args); } }, current.principal);
  try {
    const switched = await f.mutate('/accounts/switch', 'switch', { slotId: second.slotId, expectedGeneration: 2 });
    assert.equal(switched.status, 200);
    assert.deepEqual(closed, [[4401, 'identity_revoked']]);
    assert.equal(connectionRevocationRegistry.isCurrent(current.principal), false);
    const logout = await f.mutate('/logout', 'logout', { expectedGeneration: 3 });
    assert.equal(logout.status, 200);
    assert.equal((await logout.json()).activeSlotId, f.device.wallet.activeSlotId);
    const all = await f.mutate('/logout-all', 'logout_all', { expectedGeneration: 4 });
    assert.equal(all.status, 204);
    assert.match(all.headers.get('set-cookie') ?? '', /__Host-nassaj_device=;/);
    // T-2035: the active account's bearer epoch advances with the device sign-out.
    assert.equal(userDb.getTokenEpoch(current.principal.userId), 1);
    assert.equal((await f.request('/accounts')).status, 401);
  } finally { unregister(); }
});

test('inactive removal is slot-bound and active removal cannot alter the wallet', async () => {
  const f = fixture();
  const added = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  const wallet = await added.json();
  const second = wallet.accounts.find((account: { isActive: boolean }) => !account.isActive);
  const active = wallet.activeSlotId;
  const rejected = await f.mutate(`/accounts/${active}`, `remove&slotId=${active}`, { expectedGeneration: 2 }, 'DELETE');
  assert.equal(rejected.status, 409);
  const removed = await f.mutate(`/accounts/${second.slotId}`, `remove&slotId=${second.slotId}`, { expectedGeneration: 2 }, 'DELETE');
  assert.equal(removed.status, 200);
  const remaining = await removed.json();
  assert.equal(remaining.accounts.length, 1);
  assert.equal(remaining.activeSlotId, active);
});

test('SSE receives identity_revoked and ends when the wallet generation changes', async () => {
  const f = fixture();
  const controller = new AbortController();
  try {
    const stream = await fetch(`${origin}/api/auth-test/events`, {
      // Production uses fetch streaming and need not send an SSE Accept header.
      headers: { Cookie: `__Host-nassaj_device=${f.device.secret}` },
      signal: controller.signal,
    });
    assert.equal(stream.status, 200);
    const body = stream.text();
    const added = await f.mutate('/accounts/add', 'add', {
      identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
    });
    assert.equal(added.status, 201);
    assert.equal(await body, 'data: {"type":"ready"}\n\nevent: identity_revoked\ndata: {}\n\n');
  } finally { controller.abort(); }
});

test('a device-bound HTTP stream is destroyed when its wallet generation changes', async () => {
  const f = fixture();
  const events = new EventEmitter();
  const response = {
    writableEnded: false,
    destroyed: false,
    once: (event: string, callback: () => void) => events.once(event, callback),
    destroy() { this.destroyed = true; events.emit('close'); },
  };
  assert.equal(bindDeviceHttpResponseLifetime({
    authenticationKind: 'device_session',
    deviceSessionId: f.device.principal.deviceSessionId,
    slotId: f.device.principal.slotId,
    deviceGeneration: f.device.principal.generation,
    userId: f.device.principal.userId,
    authorizationGeneration: f.device.principal.authorizationGeneration,
  }, response), true);
  const added = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  assert.equal(added.status, 201);
  assert.equal(response.destroyed, true);
});

test('reset login is password-change-only, then replaces the presented device (B-1529)', async () => {
  const f = fixture();
  const target = userDb.getUserByUsername(f.email)!;
  const reset = await f.genericMutate(`/users/${target.id}/reset-password`, {});
  assert.equal(reset.status, 200);
  const { tempPassword } = await reset.json() as { tempPassword: string };

  const login = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: {
      Cookie: `__Host-nassaj_device=${f.device.secret}`,
      Origin: origin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ username: f.email, password: tempPassword }),
  });
  assert.equal(login.status, 200);
  const loginBody = await login.json();
  assert.equal(loginBody.passwordChangeRequired, true);
  assert.equal(loginBody.wallet, undefined);
  assert.equal(loginBody.token, undefined);
  const limitedValue = /__Host-nassaj_password_change=([^;]+)/u
    .exec(login.headers.get('set-cookie') ?? '')?.[1];
  assert.ok(limitedValue);
  const limitedCookie = `__Host-nassaj_password_change=${limitedValue}`;
  const limitedToken = decodeURIComponent(limitedValue);

  const limitedGeneral = await fetch(`${origin}/api/auth/me`, {
    headers: { Cookie: limitedCookie, Origin: origin },
  });
  assert.equal(limitedGeneral.status, 401);
  const bearerGeneral = await fetch(`${origin}/api/auth/me`, {
    headers: { Authorization: `Bearer ${limitedToken}`, Origin: origin },
  });
  assert.equal(bearerGeneral.status, 401);
  const refresh = await fetch(`${origin}/api/auth/refresh`, {
    method: 'POST', headers: { Authorization: `Bearer ${limitedToken}`, Origin: origin },
  });
  assert.equal(refresh.status, 401);
  assert.equal(authenticateWebSocketForTest(limitedToken), null);

  const existingGeneral = await fetch(`${origin}/api/auth/me`, {
    headers: {
      Cookie: `__Host-nassaj_device=${f.device.secret}; ${limitedCookie}`,
      Origin: origin,
    },
  });
  assert.equal(existingGeneral.status, 200);
  assert.equal((await existingGeneral.json()).id, f.device.principal.userId);

  const mutationTokenResponse = await fetch(`${origin}/api/auth/mutation-csrf?${new URLSearchParams({
    method: 'PATCH', path: '/api/auth/me/password',
  })}`, { headers: { Cookie: `__Host-nassaj_device=${f.device.secret}; ${limitedCookie}` } });
  assert.equal(mutationTokenResponse.status, 200);
  const mutationToken = (await mutationTokenResponse.json()).csrfToken;
  const changed = await fetch(`${origin}/api/auth/me/password`, {
    method: 'PATCH',
    headers: {
      Cookie: `__Host-nassaj_device=${f.device.secret}; ${limitedCookie}`,
      Origin: origin,
      'Content-Type': 'application/json',
      'X-CSRF-Token': mutationToken,
    },
    body: JSON.stringify({
      currentPassword: tempPassword,
      newPassword: 'permanent replacement password',
    }),
  });
  assert.equal(changed.status, 200);
  const changedBody = await changed.json();
  assert.deepEqual(
    changedBody.wallet.accounts.map((account: { displayName: string }) => account.displayName),
    [f.email],
    'a new device with only the rotated account; nothing merges into the old wallet',
  );
  assert.equal(userDb.getRawById(target.id)?.must_change_password, 0);

  const previous = await f.request('/me');
  assert.equal(previous.status, 401, 'the presented device is revoked');
  const fresh = /__Host-nassaj_device=([^;]+)/u.exec(changed.headers.get('set-cookie') ?? '')?.[1];
  assert.ok(fresh);
  assert.notEqual(decodeURIComponent(fresh), f.device.secret);
  const normal = await fetch(`${origin}/api/auth/me`, {
    headers: { Cookie: `__Host-nassaj_device=${fresh}`, Origin: origin },
  });
  assert.equal(normal.status, 200);
  assert.equal((await normal.json()).id, target.id);
  const replay = await fetch(`${origin}/api/auth/me/password`, {
    method: 'PATCH',
    headers: { Cookie: limitedCookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      currentPassword: 'permanent replacement password',
      newPassword: 'another replacement password',
    }),
  });
  assert.equal(replay.status, 401);
});

test('forced rotation on a fresh browser creates only a normal device cookie after password change', async () => {
  const f = fixture();
  const target = userDb.getUserByUsername(f.email)!;
  const reset = await f.genericMutate(`/users/${target.id}/reset-password`, {});
  assert.equal(reset.status, 200);
  const { tempPassword } = await reset.json();
  const login = await fetch(`${origin}/api/auth/login`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: f.email, password: tempPassword }),
  });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).token, undefined);
  const limitedHeader = login.headers.get('set-cookie') ?? '';
  assert.match(limitedHeader, /HttpOnly/);
  assert.match(limitedHeader, /Secure/);
  assert.doesNotMatch(limitedHeader, /__Host-nassaj_device=/);
  const limitedCookie = limitedHeader.split(';')[0];
  const passwordBody = JSON.stringify({ currentPassword: tempPassword, newPassword: 'fresh browser password' });
  const tokenResponse = await fetch(`${origin}/api/auth/mutation-csrf?${new URLSearchParams({
    method: 'PATCH', path: '/api/auth/me/password',
  })}`, { headers: { Cookie: limitedCookie } });
  assert.equal(tokenResponse.status, 200);
  const csrfToken = (await tokenResponse.json()).csrfToken;
  const change = await fetch(`${origin}/api/auth/me/password`, {
    method: 'PATCH', headers: { Cookie: limitedCookie, Origin: origin,
      'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: passwordBody,
  });
  assert.equal(change.status, 200);
  assert.equal((await change.json()).token, undefined);
  const device = /__Host-nassaj_device=([^;]+)/.exec(change.headers.get('set-cookie') ?? '')?.[1];
  assert.ok(device);
  const normal = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: `__Host-nassaj_device=${device}` } });
  assert.equal(normal.status, 200);
  assert.equal((await normal.json()).id, target.id);
  const replay = await fetch(`${origin}/api/auth/me/password`, {
    method: 'PATCH', headers: { Cookie: limitedCookie, Origin: origin, 'Content-Type': 'application/json' },
    body: passwordBody,
  });
  assert.equal(replay.status, 401);
});

test('foreign slots and mixed authentication are rejected without changing either device', async () => {
  const f = fixture();
  const other = fixture();
  const response = await f.mutate('/accounts/switch', 'switch', {
    slotId: other.device.wallet.activeSlotId, expectedGeneration: 1,
  });
  assert.equal(response.status, 404);
  for (const route of ['/accounts', '/me']) {
    const ambiguous = await f.request(route, { headers: { Authorization: 'Bearer legacy-token' } });
    assert.equal(ambiguous.status, 400);
    assert.equal((await ambiguous.json()).code, 'ambiguous_authentication');
  }
  const ambiguousSse = await f.request('/me?token=legacy-token', {
    headers: { Accept: 'text/event-stream' },
  });
  assert.equal(ambiguousSse.status, 400);
  assert.equal((await ambiguousSse.json()).code, 'ambiguous_authentication');
  const malformedCookie = await fetch(`${origin}/api/auth/me`, {
    headers: { Cookie: '__Host-nassaj_device=%E0%A4%A' },
  });
  assert.equal(malformedCookie.status, 401);
  assert.equal((await malformedCookie.json()).code, 'device_session_invalid');
  const deviceRefresh = await f.request('/refresh', { method: 'POST' });
  assert.equal(deviceRefresh.status, 400);
  assert.equal((await deviceRefresh.json()).code, 'device_session_no_refresh');
  process.env.MULTI_ACCOUNT_SWITCHING = 'false';
  try {
    const user = userDb.getUserById(f.device.principal.userId);
    const legacy = await f.request('/me', {
      headers: { Authorization: `Bearer ${generateTokenForTest(user)}` },
    });
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.json()).id, f.device.principal.userId);
  } finally {
    process.env.MULTI_ACCOUNT_SWITCHING = 'true';
  }
  assert.deepEqual(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId), f.device.wallet);
  assert.deepEqual(deviceAccountSessionsDb.snapshot(other.device.principal.deviceSessionId), other.device.wallet);
});

test('invalid credential inputs and generations fail before any wallet mutation', async () => {
  // 400 only for a wrong type or size; an unusable identifier shape (empty,
  // control characters) gets the decoy verification and the generic 401 (D2).
  for (const [payload, status] of [
    [{}, 401], [{ identifier: null }, 400], [{ identifier: 42 }, 400], [{ identifier: 'x'.repeat(321) }, 400],
    [{ identifier: '' }, 401], [{ identifier: '   ' }, 401], [{ identifier: 'bad\u0000name' }, 401],
    [{ identifier: "x' OR 1=1 --" }, 401], [{ password: '' }, 400], [{ password: 'x'.repeat(1025) }, 400],
    [{ expectedGeneration: -1 }, 400], [{ expectedGeneration: 0 }, 400],
    [{ expectedGeneration: Number.MAX_SAFE_INTEGER + 1 }, 400],
  ] as const) {
    const f = fixture();
    const response = await f.mutate('/accounts/add', 'add', {
      identifier: f.email, password: 'wrong', expectedGeneration: 1, ...payload,
    }, 'POST', '198.51.100.81');
    assert.equal(response.status, status, JSON.stringify(payload));
    if (status === 401) assert.deepEqual(await response.json(), { error: 'Account could not be added', code: 'add_account_failed' });
    assert.deepEqual(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId), f.device.wallet);
  }
});

test('last-account logout leaves no authenticated identity and old CSRF cannot be replayed', async () => {
  const f = fixture();
  const token = await f.csrf('logout');
  const response = await f.request('/logout', {
    method: 'POST', headers: { 'X-CSRF-Token': token }, body: '{"expectedGeneration":1}',
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).activeSlotId, null);
  assert.equal((await f.request('/me')).status, 401);
  const replay = await f.request('/logout', {
    method: 'POST', headers: { 'X-CSRF-Token': token }, body: '{"expectedGeneration":1}',
  });
  assert.equal(replay.status, 401);
});

test('concurrent adds commit only one generation and reject the losing request explicitly', async () => {
  const f = fixture();
  const token = await f.csrf('add');
  const options = {
    method: 'POST', headers: { 'X-CSRF-Token': token },
    body: JSON.stringify({ identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1 }),
  };
  const responses = await Promise.all([f.request('/accounts/add', options), f.request('/accounts/add', options)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const loser = responses.find((response) => response.status === 409)!;
  assert.equal((await loser.json()).code, 'wallet_generation_conflict');
  const wallet = deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId)!;
  assert.equal(wallet.generation, 2);
  assert.equal(wallet.accounts.length, 2);
  assert.equal(wallet.activeSlotId, f.device.wallet.activeSlotId);
});

test('disabled feature flag hides wallet endpoints without deleting the saved wallet', async () => {
  const f = fixture();
  process.env.MULTI_ACCOUNT_SWITCHING = 'false';
  try {
    assert.equal((await f.request('/accounts')).status, 404);
    assert.equal((await f.request('/accounts/add', { method: 'POST', body: '{}' })).status, 404);
    assert.deepEqual(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId), f.device.wallet);
  } finally { process.env.MULTI_ACCOUNT_SWITCHING = 'true'; }
});

test('IP quota applies even while the attacker changes both device and candidate', async () => {
  for (let attempt = 0; attempt < 101; attempt++) {
    const f = fixture();
    const response = await f.request('/accounts/add', {
      method: 'POST',
      headers: { 'X-CSRF-Token': await f.csrf('add'), 'CF-Connecting-IP': '198.51.100.73' },
      body: JSON.stringify({ identifier: f.email, password: '', expectedGeneration: 1 }),
    });
    assert.equal(response.status, attempt === 100 ? 429 : 400);
    if (attempt === 100) assert.equal((await response.json()).code, 'add_account_failed');
  }
});

test('disabled and reset-required candidates produce the same generic credential failure', async () => {
  for (const status of ['disabled', 'reset']) {
    const f = fixture();
    const candidate = userDb.getUserByUsername(f.email)!;
    if (status === 'disabled') userDb.setStatus(candidate.id, 'disabled');
    else userDb.resetPassword(candidate.id, passwordHash, Date.now() + 1000);
    const result = await f.mutate('/accounts/add', 'add', {
      identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
    });
    assert.equal(result.status, 401);
    assert.deepEqual(await result.json(), { error: 'Account could not be added', code: 'add_account_failed' });
    assert.deepEqual(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId), f.device.wallet);
  }
});

test('409 returns the winning tab active identity without replaying a stale switch', async () => {
  const f = fixture();
  const added = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  const wallet = await added.json();
  const second = wallet.accounts.find((account: { isActive: boolean }) => !account.isActive);
  const winning = await f.mutate('/accounts/switch', 'switch', { slotId: second.slotId, expectedGeneration: 2 });
  assert.equal(winning.status, 200);
  const stale = await f.mutate('/accounts/switch', 'switch', {
    slotId: f.device.principal.slotId, expectedGeneration: 2,
  });
  assert.equal(stale.status, 409);
  const conflict = await stale.json();
  assert.equal(conflict.code, 'wallet_generation_conflict');
  assert.equal(conflict.wallet.activeSlotId, second.slotId);
  assert.equal(conflict.wallet.generation, 3);
  assert.equal(deviceAccountSessionsDb.resolve(f.device.secret)?.principal.slotId, second.slotId);
});

/** T-1939 / ADR-194 D1: runs with legacy env present (no SSO row), i.e. the `paused` state. */
async function withLegacyOidcEnv(run: () => Promise<void>) {
  const saved = process.env.OIDC_ENABLED;
  process.env.OIDC_ENABLED = 'true';
  try { await run(); } finally {
    if (saved === undefined) delete process.env.OIDC_ENABLED;
    else process.env.OIDC_ENABLED = saved;
  }
}

test('T-1939: with SSO live a linked member is refused on password login and wallet add', async () => {
  const f = fixture();
  const candidate = userDb.getUserByLoginIdentifier(f.email);
  assert.ok(candidate);
  userIdentitiesDb.link(candidate.id, 'https://issuer.example', `sub-${candidate.id}`);
  const loginAs = (username: string) => fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'correct horse battery staple' }),
  });

  await withLegacyOidcEnv(async () => {
    const refused = await loginAs(f.email);
    assert.equal(refused.status, 403, 'never 401: the SPA must not read it as a lost session');
    assert.equal((await refused.json()).code, 'sso_required');
    assert.equal(refused.headers.get('set-cookie'), null, 'no session is issued');

    const added = await f.mutate('/accounts/add', 'add', {
      identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
    });
    assert.equal(added.status, 403);
    assert.equal((await added.json()).code, 'sso_required');
    assert.deepEqual(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId), f.device.wallet);

    acceptInviteEmail(candidate.id, `linked_${candidate.id}@invite.test`);
    const byEmail = await f.mutate('/accounts/add', 'add', {
      identifier: `Linked_${candidate.id}@Invite.TEST`, password: 'correct horse battery staple', expectedGeneration: 1,
    });
    assert.equal(byEmail.status, 403, 'T7: the invite email reaches the same SSO-only closure');
    assert.equal((await byEmail.json()).code, 'sso_required');

    const wrong = await f.mutate('/accounts/add', 'add', { identifier: f.email, password: 'wrong', expectedGeneration: 1 });
    assert.equal(wrong.status, 401, 'a wrong password keeps the generic failure (no linkage oracle)');
    assert.equal((await wrong.json()).code, 'add_account_failed');

    const owner = userDb.getUserById(f.device.principal.userId);
    assert.equal(owner?.role, 'owner');
    userIdentitiesDb.link(owner!.id, 'https://issuer.example', `sub-owner-${owner!.id}`);
    const ownerLogin = await loginAs(owner!.username);
    assert.equal(ownerLogin.status, 200, 'the owner stays local (break-glass) even when linked');
  });

  // ADR-194 D1: without any env the non-owner link alone keeps the policy on.
  const stillRefused = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  assert.equal(stillRefused.status, 403, 'a non-owner link enforces SSO with no row and no env');
  assert.equal((await stillRefused.json()).code, 'sso_required');

  // Only the owner's explicit disable lifts it. /login shares one IP limiter
  // with the rest of this file, so the password path is asserted in
  // auth.sso-only.test.ts; wallet add here.
  const { disableSso } = await import('../services/sso-lifecycle.service.js');
  const disabled = disableSso({ actorUserId: f.device.principal.userId, afterCommit: () => {} });
  assert.equal(disabled.linkedRevoked, 1, 'the linked member is revoked; the linked owner is not');
  const added = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  assert.equal(added.status, 201, 'SSO disabled: a linked account is added with its password as before');
});

/** Records an accepted invite carrying `email` for `userId` (invite-bound email login). */
function acceptInviteEmail(userId: number, email: string): void {
  getConnection().prepare(`INSERT INTO invites (token_hash, role, invited_by, email, status, expires_at, accepted_by)
    VALUES (?, 'user', ?, ?, 'accepted', datetime('now', '+1 day'), ?)`).run(`hash-${email}`, userId, email, userId);
}

/** The identifier tests share one per-IP add quota of their own. */
const IDENTIFIER_TEST_IP = '198.51.100.82';

test('T6: add by username in another case or by invite email; failures stay generic', async () => {
  const f = fixture();
  userDb.createUser(`Wallet_Plain_${sequence}`, passwordHash, 'user');
  const byName = await f.mutate('/accounts/add', 'add', {
    identifier: ` wallet_plain_${sequence} `, password: 'correct horse battery staple', expectedGeneration: 1,
  }, 'POST', IDENTIFIER_TEST_IP);
  assert.equal(byName.status, 201, 'a username matches case-insensitively');
  const invited = userDb.createUser(`wallet_invited_${sequence}`, passwordHash, 'user');
  acceptInviteEmail(invited.id, `Invited_${sequence}@Example.test`);
  const byEmail = await f.mutate('/accounts/add', 'add', {
    identifier: `invited_${sequence}@example.TEST`, password: 'correct horse battery staple', expectedGeneration: 2,
  }, 'POST', IDENTIFIER_TEST_IP);
  assert.equal(byEmail.status, 201, 'an accepted invite email matches case-insensitively');
  assert.equal(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId)!.accounts.length, 3);
});

test('T6b: identifier and the email alias must agree', async () => {
  const f = fixture();
  const conflict = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, email: 'other@example.test', password: 'correct horse battery staple', expectedGeneration: 1,
  }, 'POST', IDENTIFIER_TEST_IP);
  assert.equal(conflict.status, 400);
  assert.equal((await conflict.json()).code, 'invalid_request');
  const alias = await f.mutate('/accounts/add', 'add', {
    email: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  }, 'POST', IDENTIFIER_TEST_IP);
  assert.equal(alias.status, 201, 'the email alias still works for one release');
  const g = fixture();
  const same = await g.mutate('/accounts/add', 'add', {
    identifier: g.email, email: g.email, password: 'correct horse battery staple', expectedGeneration: 1,
  }, 'POST', IDENTIFIER_TEST_IP);
  assert.equal(same.status, 201, 'identical identifier and email are accepted');
});

test('T6c: legacy usernames differing only by case resolve to no account, without disclosure', async () => {
  const db = getConnection();
  db.exec('DROP INDEX IF EXISTS idx_users_username_lower');
  try {
    const n = sequence;
    const upper = userDb.createUser(`DupName_${n}`, passwordHash, 'user');
    const lower = userDb.createUser(`dupname_${n}`, passwordHash, 'user');
    assert.equal(userDb.getUserByLoginIdentifier(`DUPNAME_${n}`), undefined);
    const f = fixture();
    const bodies = [];
    for (const identifier of [`DupName_${n}`, `dupname_${n}`, `absent_dup_${n}`]) {
      const response = await f.mutate('/accounts/add', 'add', {
        identifier, password: 'correct horse battery staple', expectedGeneration: 1,
      }, 'POST', IDENTIFIER_TEST_IP);
      assert.equal(response.status, 401, identifier);
      bodies.push(await response.json());
    }
    assert.deepEqual(bodies[0], bodies[2]);
    assert.deepEqual(bodies[1], bodies[2]);
    assert.deepEqual(deviceAccountSessionsDb.snapshot(f.device.principal.deviceSessionId), f.device.wallet);
    db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(upper.id, lower.id);
  } finally {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users(lower(username))');
  }
});

test('T-2035: /login and /accounts/add share one per-identifier counter', async () => {
  const f = fixture();
  const login = (ip: string) => fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({ username: f.email, password: 'wrong' }),
  });
  const add = (ip: string) => f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'wrong', expectedGeneration: 1,
  }, 'POST', ip);
  // Alternate endpoints and addresses: only the identifier counter can add up.
  const answers = [];
  for (const [index, call] of [login, add, login, add, login].entries()) {
    answers.push((await call(`203.0.113.${100 + index}`)).status);
  }
  assert.deepEqual(answers, [401, 401, 401, 401, 401]);
  const viaAdd = await add('203.0.113.120');
  assert.equal(viaAdd.status, 429);
  assert.equal((await viaAdd.json()).code, 'login_temporarily_locked');
  const viaLogin = await login('203.0.113.121');
  assert.equal(viaLogin.status, 429);
  assert.equal((await viaLogin.json()).code, 'login_temporarily_locked');
});

test('T-2035: a correct add-account password clears the counter even when the add is refused', async () => {
  const f = fixture();
  const { JWT_SECRET } = await import('../middleware/auth.js');
  const { createLoginThrottle } = await import('../services/login-throttle.service.js');
  const key = createLoginThrottle({ secret: JWT_SECRET }).keyForIdentifier(f.email);
  const row = () => getConnection().prepare('SELECT failures FROM login_throttle WHERE key_hash = ?').get(key);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await f.mutate('/accounts/add', 'add', { identifier: f.email, password: 'wrong', expectedGeneration: 1 },
      'POST', `198.18.0.${attempt + 1}`);
  }
  assert.deepEqual(row(), { failures: 3 });
  const refused = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 99,
  }, 'POST', '198.18.0.9');
  assert.equal(refused.status, 409, 'stale generation: the add itself is refused');
  assert.equal(row(), undefined, 'the proven password cleared the counter');
});

function registerTestPush(userId: number, device: string) {
  const endpoint = 'https://push.example/' + device;
  pushSubscriptionsDb.enableDevice(userId, endpoint, { p256dh: 'fixture', auth: 'test-key' });
  return createHash('sha256').update(JSON.stringify([userId, endpoint, 'fixture'])).digest('hex');
}

test('a successful switch detaches the departing browser only and preserves push preferences', async () => {
  const f = fixture();
  const owner = f.device.principal.userId;
  const pushBinding = registerTestPush(owner, 'wallet');
  registerTestPush(owner, 'second');
  const added = await f.mutate('/accounts/add', 'add', {
    identifier: f.email, password: 'correct horse battery staple', expectedGeneration: 1,
  });
  const wallet = await added.json();
  const slotId = wallet.accounts.find((a: { isActive: boolean }) => !a.isActive).slotId;
  const switchTo = (expectedGeneration: number) => f.mutate('/accounts/switch', 'switch', { slotId, expectedGeneration, pushBinding });
  assert.equal((await switchTo(1)).status, 409);
  assert.equal(pushSubscriptionsDb.getSubscriptions(owner).length, 2);
  assert.equal((await switchTo(2)).status, 200);
  assert.deepEqual(pushSubscriptionsDb.getSubscriptions(owner).map(s => s.endpoint), ['https://push.example/second']);
  const next = deviceAccountSessionsDb.resolve(f.device.secret)!.principal.userId;
  const binding = registerTestPush(next, 'wallet');
  assert.equal((await f.mutate('/logout', 'logout', { expectedGeneration: 3, pushBinding: binding })).status, 200);
  assert.deepEqual(pushSubscriptionsDb.getDeviceState(next, 'https://push.example/wallet'), { subscribed: false, webPush: true });
});

test('logout-all ignores another account’s binding without deleting either subscription', async () => {
  const f = fixture();
  const owner = f.device.principal.userId;
  const other = fixture().device.principal.userId;
  const pushBinding = registerTestPush(other, 'unrelated');
  registerTestPush(owner, 'unrelated-owner');
  assert.equal((await f.mutate('/logout-all', 'logout_all', { expectedGeneration: 1, pushBinding })).status, 204);
  for (const id of [owner, other]) assert.equal(pushSubscriptionsDb.getSubscriptions(id).length, 1);
});

test('bearer logout detaches the same browser while preserving the account preference', async () => {
  const userId = fixture().device.principal.userId;
  const pushBinding = registerTestPush(userId, 'bearer');
  const token = generateTokenForTest(userDb.getUserById(userId));
  const response = await fetch(origin + '/api/auth/logout', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ pushBinding }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(pushSubscriptionsDb.getDeviceState(userId, 'https://push.example/bearer'), { subscribed: false, webPush: true });
});

test('a push cleanup failure cannot prevent sign-out or revoke an unrelated device', async () => {
  const f = fixture();
  const owner = f.device.principal.userId;
  const pushBinding = registerTestPush(owner, 'cleanup');
  registerTestPush(owner, 'cleanup-other');
  const db = getConnection();
  db.exec("CREATE TEMP TRIGGER push_cleanup_fail BEFORE DELETE ON push_subscriptions BEGIN SELECT RAISE(ABORT,'test'); END;");
  try {
    const response = await f.mutate('/logout-all', 'logout_all', { expectedGeneration: 1, pushBinding });
    assert.equal(response.status, 204);
    assert.equal((await f.request('/accounts')).status, 401);
    assert.equal(pushSubscriptionsDb.getSubscriptions(owner).length, 2);
  } finally {
    db.exec('DROP TRIGGER push_cleanup_fail');
  }
});

test('a stale logout binding cannot detach a browser that rotated its public key', async () => {
  const f = fixture();
  const owner = f.device.principal.userId;
  const pushBinding = registerTestPush(owner, 'rotated');
  const endpoint = 'https://push.example/rotated';
  pushSubscriptionsDb.enableDevice(owner, endpoint, { p256dh: 'new-key', auth: 'new-auth' });
  const response = await f.mutate('/logout-all', 'logout_all', { expectedGeneration: 1, pushBinding });
  assert.equal(response.status, 204);
  assert.equal(pushSubscriptionsDb.getSubscriptions(owner)[0].keys_p256dh, 'new-key');
});
