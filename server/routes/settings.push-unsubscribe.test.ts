/**
 * B-146 — POST /api/settings/push/unsubscribe must only delete a push
 * subscription the caller owns. Device changes must preserve the caller's
 * other devices and must not modify another account.
 *
 * Framework: node:test + node:assert/strict via tsx against a REAL but
 * throwaway SQLite database (the test command points DATABASE_PATH at a temp
 * dir). This exercises the real repository SQL together with the real route; the
 * fixture database is never touched. The router is mounted with an injected
 * authenticated user (the server applies authenticateToken before it).
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createECDH, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { userDb } from '@/modules/database/repositories/users.js';
import { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';

import { getAppTitle } from '../services/branding-config.js';
import { hashPassword } from '../services/password.service.js';
import { createNotificationOrchestrator } from '../services/notification-orchestrator.js';

import settingsRouter from './settings.js';

let currentUser: { id: number } = { id: 0 };
let server: Server;
let baseUrl = '';
let dbDir = '';

before(async () => {
  // Own isolated database so parallel test files never share a connection.
  closeConnection();
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-push-db-'));
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { user?: unknown }).user = currentUser;
    next();
  });
  app.use('/api/settings', settingsRouter);

  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeConnection();
  if (dbDir) fs.rmSync(dbDir, { recursive: true, force: true });
});

async function createUser(name: string): Promise<number> {
  const hash = await hashPassword('password1234');
  return userDb.createUser(name, hash, 'user').id;
}

async function unsubscribe(endpoint: string): Promise<Response> {
  return fetch(`${baseUrl}/api/settings/push/unsubscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint }),
  });
}

function ownsEndpoint(userId: number, endpoint: string): boolean {
  return pushSubscriptionsDb.getSubscriptions(userId).some((s) => s.endpoint === endpoint);
}

test("B-146 attack: a user cannot unsubscribe another user's endpoint (IDOR)", async () => {
  const alice = await createUser('alice_b146');
  const bob = await createUser('bob_b146');
  const bobEndpoint = 'https://push.example/bob-device';
  pushSubscriptionsDb.saveSubscription(bob, bobEndpoint, 'p256dh-bob', 'auth-bob');

  currentUser = { id: alice };
  const res = await unsubscribe(bobEndpoint); // Alice attacks Bob's endpoint

  assert.equal(res.status, 200); // generic success — no ownership disclosure
  assert.equal(ownsEndpoint(bob, bobEndpoint), true, "Bob's subscription must survive");
});

test('B-146 behavior: a user can unsubscribe their own endpoint', async () => {
  const carol = await createUser('carol_b146');
  const carolEndpoint = 'https://push.example/carol-device';
  pushSubscriptionsDb.saveSubscription(carol, carolEndpoint, 'p256dh-carol', 'auth-carol');
  assert.equal(ownsEndpoint(carol, carolEndpoint), true);

  currentUser = { id: carol };
  const res = await unsubscribe(carolEndpoint);

  assert.equal(res.status, 200);
  assert.equal(ownsEndpoint(carol, carolEndpoint), false, "Carol's own subscription is removed");
});

const keys = {
  p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
  auth: Buffer.alloc(16, 1).toString('base64url'),
};

function send(route: string, body: unknown) {
  return fetch(baseUrl + '/api/settings/' + route, {
    method: route === 'notification-preferences' ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('disabling one device keeps the other device active even after a stale preference write', async (t) => {
  t.mock.method(createRequire(import.meta.url)('web-push'), 'sendNotification', async () => ({}));
  currentUser = { id: await createUser('multi_push') };
  const first = 'https://push.example/first';
  const second = 'https://push.example/second';
  for (const endpoint of [first, second]) {
    assert.equal((await send('push/subscribe', { endpoint, keys })).status, 200);
  }
  const removed = await unsubscribe(first);
  assert.deepEqual(await removed.json(), { success: true, subscribed: false, webPush: true });
  await send('notification-preferences', { channels: { webPush: false, sound: false } });
  const updated = await send('notification-preferences', { events: { error: false } });
  assert.deepEqual((await updated.json()).preferences, {
    channels: { webPush: true, inApp: false, sound: false },
    events: { actionRequired: true, stop: true, error: false },
  });
  for (const endpoint of [first, second]) {
    const status = await send('push/status', { endpoint });
    assert.deepEqual(await status.json(), { success: true, subscribed: endpoint === second, webPush: true });
  }
  assert.deepEqual(await (await unsubscribe(second)).json(), { success: true, subscribed: false, webPush: false });
});

test('device status is private and re-registration cannot move an endpoint to another user', async (t) => {
  t.mock.method(createRequire(import.meta.url)('web-push'), 'sendNotification', async () => ({}));
  const owner = await createUser('push_owner');
  const endpoint = 'https://push.example/owned';
  pushSubscriptionsDb.saveSubscription(owner, endpoint, keys.p256dh, keys.auth);
  currentUser = { id: await createUser('push_other') };
  const status = await send('push/status', { endpoint });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { success: true, subscribed: false, webPush: false });
  assert.equal((await send('push/subscribe', { endpoint, keys })).ok, false);
  assert.equal(ownsEndpoint(owner, endpoint), true);
  assert.equal(ownsEndpoint(currentUser.id, endpoint), false);
});

test('invalid device inputs and invalid preference patches fail before writing', async (t) => {
  t.mock.method(createRequire(import.meta.url)('web-push'), 'sendNotification', async () => ({}));
  currentUser = { id: await createUser('push_invalid') };
  assert.equal((await send('push/subscribe', { endpoint: 'http://push.example/x', keys })).status, 400);
  assert.equal((await send('push/subscribe', { endpoint: 'https://push.example/y', keys: { auth: 5, p256dh: {} } })).status, 400);
  assert.equal((await send('notification-preferences', { channels: { sound: 'true' } })).status, 400);
  assert.equal(pushSubscriptionsDb.getSubscriptions(currentUser.id).length, 0);
});

test('preference write failure rolls back the device registration', async (t) => {
  t.mock.method(createRequire(import.meta.url)('web-push'), 'sendNotification', async () => ({}));
  currentUser = { id: await createUser('push_rollback') };
  const endpoint = 'https://push.example/rollback';
  getConnection().exec("CREATE TEMP TRIGGER fail_push BEFORE INSERT ON user_notification_preferences BEGIN SELECT RAISE(ABORT,'test'); END;");
  try {
    assert.equal((await send('push/subscribe', { endpoint, keys })).status, 500);
    assert.equal(ownsEndpoint(currentUser.id, endpoint), false);
  } finally {
    getConnection().exec('DROP TRIGGER fail_push');
  }
});

test('a delayed push expiry cannot remove a refreshed subscription or disable its account', async () => {
  const user = await createUser('push_refresh');
  const endpoint = 'https://push.example/refresh';
  pushSubscriptionsDb.enableDevice(user, endpoint, keys);
  const [expired] = pushSubscriptionsDb.getSubscriptions(user);
  pushSubscriptionsDb.enableDevice(user, endpoint, { ...keys, auth: Buffer.alloc(16, 2).toString('base64url') });
  assert.deepEqual(pushSubscriptionsDb.disableDevice(user, endpoint, expired), { subscribed: true, webPush: true });
  const [active] = pushSubscriptionsDb.getSubscriptions(user);
  assert.deepEqual(pushSubscriptionsDb.disableDevice(user, endpoint, active), { subscribed: false, webPush: false });
});

test('unsubscription rollback keeps both the device and channel enabled on write failure', async () => {
  currentUser = { id: await createUser('push_unsub_rollback') };
  const endpoint = 'https://push.example/remove';
  pushSubscriptionsDb.enableDevice(currentUser.id, endpoint, keys);
  getConnection().exec("CREATE TEMP TRIGGER fail_remove BEFORE UPDATE ON user_notification_preferences BEGIN SELECT RAISE(ABORT,'test'); END;");
  try {
    assert.equal((await unsubscribe(endpoint)).status, 500);
    const status = await send('push/status', { endpoint });
    assert.deepEqual(await status.json(), { success: true, subscribed: true, webPush: true });
  } finally {
    getConnection().exec('DROP TRIGGER fail_remove');
  }
});

test('status proves device ownership with both keys, never by endpoint alone', async (t) => {
  t.mock.method(createRequire(import.meta.url)('web-push'), 'sendNotification', async () => ({}));
  currentUser = { id: await createUser('push_proof') };
  const endpoint = 'https://push.example/proof';
  const binding = createHash('sha256').update(JSON.stringify([currentUser.id, endpoint, keys.p256dh])).digest('hex');
  for (const action of ['subscribe', 'status']) {
    const result = await send('push/' + action, { endpoint, keys });
    assert.deepEqual(await result.json(), { success: true, accountId: currentUser.id, subscribed: true, webPush: true, binding });
  }
  assert.equal((await (await send('push/status', { endpoint })).json()).binding, undefined);
  assert.equal((await send('push/status', { endpoint, keys: {} })).status, 400);
  for (const other of [
    { ...keys, auth: Buffer.alloc(16, 3).toString('base64url') },
    { ...keys, p256dh: createECDH('prime256v1').generateKeys().toString('base64url') },
  ]) {
    const result = await send('push/status', { endpoint, keys: other });
    assert.deepEqual(await result.json(), { success: true, accountId: currentUser.id, subscribed: false, webPush: true });
  }
  currentUser = { id: await createUser('push_no_proof') };
  const result = await send('push/status', { endpoint, keys });
  assert.deepEqual(await result.json(), { success: true, accountId: currentUser.id, subscribed: false, webPush: false });
});

test('legacy workers see generic notifications and each device receives its own binding', async (t) => {
  const payloads: string[] = [];
  t.mock.method(createRequire(import.meta.url)('web-push'), 'sendNotification', async (_sub: unknown, text: string) => {
    payloads.push(text);
  });
  const userId = await createUser('push_worker');
  const endpoints = ['https://push.example/bound1', 'https://push.example/bound2'];
  for (const endpoint of endpoints) pushSubscriptionsDb.enableDevice(userId, endpoint, keys);
  const notifications = createNotificationOrchestrator({ autoDrain: false });
  notifications.notifyRunStopped({ userId, provider: 'codex', sessionId: 'fixture-private', sessionName: 'fixture-name', stopReason: 'fixture-stop' });
  await notifications.drainOutbox();
  assert.equal(payloads.length, 2);
  const actual = payloads.map(text => {
    const { protectedPush, ...legacy } = JSON.parse(text);
    assert.doesNotMatch(JSON.stringify(legacy), /fixture|codex|push.example/i);
    // B-2029: no hard-coded language in the legacy fields; the branded title stands alone.
    assert.deepEqual(Object.keys(legacy), ['title']);
    assert.equal(legacy.title, getAppTitle());
    assert.equal(legacy.data?.sessionId, undefined);
    assert.equal(protectedPush.title, 'fixture-name');
    assert.match(protectedPush.body, /fixture-stop/);
    assert.equal(protectedPush.data.sessionId, 'fixture-private');
    return protectedPush.binding;
  });
  assert.deepEqual(actual.sort(), endpoints.map(endpoint =>
    createHash('sha256').update(JSON.stringify([userId, endpoint, keys.p256dh])).digest('hex')).sort());
});

test('stale account tabs cannot subscribe or detach devices from the active account', async (t) => {
  t.mock.method(createRequire(import.meta.url)('web-push'), 'sendNotification', async () => ({}));
  const accountId = await createUser('push_stale_tab');
  currentUser = { id: accountId };
  const endpoint = 'https://push.example/stale-tab';
  const stale = { endpoint, keys, expectedAccountId: accountId + 1 };
  assert.equal((await send('push/subscribe', stale)).status, 409);
  assert.equal(ownsEndpoint(accountId, endpoint), false);
  assert.equal((await send('push/subscribe', { ...stale, expectedAccountId: 'bad' })).status, 400);
  const current = { ...stale, expectedAccountId: accountId };
  assert.equal((await send('push/subscribe', current)).status, 200);
  assert.equal((await send('push/status', stale)).status, 409);
  assert.equal((await send('push/unsubscribe', stale)).status, 409);
  const wrongKeys = { ...keys, auth: Buffer.alloc(16, 2).toString('base64url') };
  assert.equal((await send('push/unsubscribe', { ...current, keys: wrongKeys })).status, 409);
  assert.equal(ownsEndpoint(accountId, endpoint), true);
  const response = await send('push/unsubscribe', current);
  assert.deepEqual(await response.json(), { success: true, accountId, subscribed: false, webPush: false });
  assert.equal(ownsEndpoint(accountId, endpoint), false);
});
