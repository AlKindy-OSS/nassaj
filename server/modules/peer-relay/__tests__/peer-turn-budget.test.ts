/**
 * T-2214 — the per-turn USD cap of a peer-woken turn is an owner setting (default 5).
 *
 * Covers the stored setting (default, clamp, invalid input), its use by the
 * delivery descriptor at turn time (no restart), and the owner-only wire route
 * driven through a real express app over a real socket.
 */

// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import { appConfigDb, closeConnection, initializeDatabase } from '@/modules/database/index.js';

import {
  PEER_TURN_BUDGET_MAX_USD, PEER_TURN_BUDGET_MIN_USD, PEER_TURN_DEFAULT_BUDGET_USD, clampPeerTurnBudgetUsd,
} from '../peer-policy.js';
import { getPeerTurnBudgetUsd, setPeerTurnBudgetUsd } from '../peer-turn-budget.js';
import { createPeerDeliveryTurn } from '../peer-run.js';
import peerRelaySettingsRouter from '../peer-relay-settings.routes.js';

type TestUser = { id: number; role: string };

let currentUser: TestUser | null = { id: 1, role: 'owner' };
let server: Server;
let baseUrl = '';
let dbDir = '';

async function call(method: string, urlPath: string, user: TestUser | null, body?: unknown) {
  currentUser = user;
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, json };
}

const delivery = () => createPeerDeliveryTurn({
  peerMessageId: 'pm', chainId: 'pc', hop: 1, ref: 'R', fromMode: 'bypass', wrapped: 'w', onResult: () => undefined,
});

before(async () => {
  closeConnection();
  dbDir = fs.mkdtempSync('/var/tmp/peer-turn-budget-db-');
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (!currentUser) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    (req as unknown as { user: TestUser }).user = currentUser;
    next();
  });
  app.use('/api/peer-relay', peerRelaySettingsRouter);
  app.use((err: { statusCode?: number; code?: string; message?: string }, _req: express.Request,
    res: express.Response, _next: express.NextFunction) => {
    res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message });
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeConnection();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('default is 5 USD; the descriptor carries it when nothing is stored', () => {
  assert.equal(PEER_TURN_DEFAULT_BUDGET_USD, 5);
  assert.equal(getPeerTurnBudgetUsd(), 5);
  assert.equal(delivery().maxBudgetUsd, 5);
});

test('a stored value is read at turn time: the next descriptor uses it without a restart', () => {
  assert.deepEqual(setPeerTurnBudgetUsd(2.25), { ok: true, turnBudgetUsd: 2.25 });
  assert.equal(delivery().maxBudgetUsd, 2.25);
  assert.deepEqual(setPeerTurnBudgetUsd(7), { ok: true, turnBudgetUsd: 7 });
  assert.equal(delivery().maxBudgetUsd, 7);
});

test('finite values are clamped to [0.5, 50]; non-finite or non-numbers are refused and change nothing', () => {
  assert.equal(PEER_TURN_BUDGET_MIN_USD, 0.5);
  assert.equal(PEER_TURN_BUDGET_MAX_USD, 50);
  assert.equal(clampPeerTurnBudgetUsd(0.1), 0.5);
  assert.equal(clampPeerTurnBudgetUsd(500), 50);
  assert.deepEqual(setPeerTurnBudgetUsd(-3), { ok: true, turnBudgetUsd: 0.5 });
  assert.deepEqual(setPeerTurnBudgetUsd(1e9), { ok: true, turnBudgetUsd: 50 });
  setPeerTurnBudgetUsd(3);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '4', null, undefined, {}]) {
    assert.equal(setPeerTurnBudgetUsd(bad).ok, false, String(bad));
  }
  assert.equal(getPeerTurnBudgetUsd(), 3);
});

test('a corrupt or out-of-range stored value falls back to the default or the clamp', () => {
  appConfigDb.set('peer_relay_turn_budget', 'not json');
  assert.equal(getPeerTurnBudgetUsd(), 5);
  appConfigDb.set('peer_relay_turn_budget', JSON.stringify({ turnBudgetUsd: 'x' }));
  assert.equal(getPeerTurnBudgetUsd(), 5);
  appConfigDb.set('peer_relay_turn_budget', JSON.stringify({ turnBudgetUsd: 900 }));
  assert.equal(getPeerTurnBudgetUsd(), 50);
});

test('route: the owner reads and writes; the reply carries the bounds and default', async () => {
  const put = await call('PUT', '/api/peer-relay/settings', { id: 1, role: 'owner' }, { turnBudgetUsd: 4.5 });
  assert.equal(put.status, 200);
  assert.deepEqual(put.json, { turnBudgetUsd: 4.5, defaultUsd: 5, minUsd: 0.5, maxUsd: 50 });
  const get = await call('GET', '/api/peer-relay/settings', { id: 1, role: 'owner' });
  assert.equal(get.status, 200);
  assert.equal(get.json.turnBudgetUsd, 4.5);
  assert.equal(delivery().maxBudgetUsd, 4.5);
});

test('route: a non-owner is refused 403 on read and write, and nothing changes', async () => {
  for (const role of ['admin', 'user']) {
    assert.equal((await call('GET', '/api/peer-relay/settings', { id: 2, role })).status, 403, role);
    assert.equal((await call('PUT', '/api/peer-relay/settings', { id: 2, role }, { turnBudgetUsd: 40 })).status, 403, role);
  }
  assert.equal((await call('GET', '/api/peer-relay/settings', null)).status, 401);
  assert.equal(getPeerTurnBudgetUsd(), 4.5);
});

test('route: a bad body is refused 400 and changes nothing', async () => {
  const owner = { id: 1, role: 'owner' };
  for (const body of [{}, { turnBudgetUsd: '5' }, { turnBudgetUsd: null }, [5], { turnBudgetUsd: 5, extra: 1 }]) {
    const res = await call('PUT', '/api/peer-relay/settings', owner, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.code, 'INVALID_PEER_RELAY_SETTINGS');
  }
  // JSON cannot carry Infinity; a huge literal parses to it.
  const inf = await call('PUT', '/api/peer-relay/settings', owner, '{"turnBudgetUsd":1e400}');
  assert.equal(inf.status, 400);
  assert.equal(getPeerTurnBudgetUsd(), 4.5);
});
