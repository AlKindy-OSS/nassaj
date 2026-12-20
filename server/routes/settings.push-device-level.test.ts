/**
 * T-2202 — per-device push event level routes. A user reads and sets the level
 * of a device they own; another user's endpoint answers 404 and stays unchanged;
 * an unknown level or missing endpoint is a 400. Real throwaway SQLite database,
 * real router, injected authenticated user (as in settings.push-unsubscribe).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { userDb } from '@/modules/database/repositories/users.js';
import { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';

import { hashPassword } from '../services/password.service.js';

import settingsRouter from './settings.js';

let currentUser: { id: number } = { id: 0 };
let server: Server;
let baseUrl = '';
let dbDir = '';

before(async () => {
  // Own isolated database so parallel test files never share a connection.
  closeConnection();
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-push-level-db-'));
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

async function call(method: string, route: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/settings/push/${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('T-2202: a user reads and sets the level of their own device', async () => {
  const dana = await createUser('dana_t2202');
  const endpoint = 'https://push.example/dana-phone';
  pushSubscriptionsDb.saveSubscription(dana, endpoint, 'p', 'a');
  currentUser = { id: dana };

  const initial = await call('POST', 'device-level/lookup', { endpoint });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { level: 'all' });

  const set = await call('PUT', 'device-level', { endpoint, level: 'important' });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { level: 'important' });
  assert.equal(pushSubscriptionsDb.getEventLevel(dana, endpoint), 'important');
});

test("T-2202: another user's device answers 404 and is unchanged", async () => {
  const erin = await createUser('erin_t2202');
  const frank = await createUser('frank_t2202');
  const endpoint = 'https://push.example/frank-phone';
  pushSubscriptionsDb.saveSubscription(frank, endpoint, 'p', 'a');
  currentUser = { id: erin };

  assert.equal((await call('POST', 'device-level/lookup', { endpoint })).status, 404);
  assert.equal((await call('PUT', 'device-level', { endpoint, level: 'none' })).status, 404);
  assert.equal(pushSubscriptionsDb.getEventLevel(frank, endpoint), 'all');
});

test('T-2202: invalid input is a 400', async () => {
  const gail = await createUser('gail_t2202');
  const endpoint = 'https://push.example/gail-phone';
  pushSubscriptionsDb.saveSubscription(gail, endpoint, 'p', 'a');
  currentUser = { id: gail };

  assert.equal((await call('PUT', 'device-level', { endpoint, level: 'loud' })).status, 400);
  assert.equal((await call('PUT', 'device-level', { level: 'none' })).status, 400);
  assert.equal((await call('PUT', 'device-level', { endpoint: ['x'], level: 'none' })).status, 400);
  assert.equal((await call('POST', 'device-level/lookup', {})).status, 400);
  assert.equal(pushSubscriptionsDb.getEventLevel(gail, endpoint), 'all');
});
