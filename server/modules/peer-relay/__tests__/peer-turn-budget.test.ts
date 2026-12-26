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

import { appConfigDb, auditLogDb, closeConnection, getConnection, initializeDatabase, userDb } from '@/modules/database/index.js';

import {
  PEER_TURN_BUDGET_MAX_USD, PEER_TURN_BUDGET_MIN_USD, PEER_TURN_DEFAULT_BUDGET_USD, clampPeerTurnBudgetUsd,
} from '../peer-policy.js';
import { getPeerTurnBudgetUsd, setPeerTurnBudgetUsd } from '../peer-turn-budget.js';
import { createPeerDeliveryTurn } from '../peer-run.js';
import { peerTurnMaxMs } from '../peer-turn-runner.js';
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
  delete process.env.NASSAJ_PEER_RELAY_TURN_MAX_MS;
  closeConnection();
  dbDir = fs.mkdtempSync('/var/tmp/peer-turn-budget-db-');
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();
  userDb.createUser('relay-owner', 'hash', 'owner');
  userDb.createUser('relay-admin', 'hash', 'admin');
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
  assert.deepEqual(put.json, { turnBudgetUsd: 4.5, defaultUsd: 5, minUsd: 0.5, maxUsd: 50,
    turnMaxMinutes: 60, effectiveTurnMaxMs: 3_600_000, overriddenByEnv: false });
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

const owner = { id: 1, role: 'owner' };
const settings = '/api/peer-relay/settings';
const key = 'peer_relay_turn_budget';

test('T-2289: missing, legacy or corrupt durations default to one hour, with no silent unlimited mode', async () => {
  for (const stored of ['{', '{}', '{"turnBudgetUsd":3}', '{"turnMaxMinutes":0}', '{"turnMaxMinutes":-2}',
    '{"turnMaxMinutes":35792}', '{"turnMaxMinutes":"5"}', '{"turnMaxMinutes":1.5}']) {
    appConfigDb.set(key, stored);
    assert.equal((await call('GET', settings, owner)).json.turnMaxMinutes, 60, stored);
    assert.equal(peerTurnMaxMs({}), 3_600_000);
  }
});

test('T-2289: owner changes duration for the next turn, unlimited survives a USD-only update', async () => {
  for (const minutes of [1, 35791, null]) {
    const updated = await call('PUT', settings, owner, { turnBudgetUsd: 4, turnMaxMinutes: minutes });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.turnMaxMinutes, minutes);
    assert.equal(updated.json.effectiveTurnMaxMs, minutes === null ? null : minutes * 60_000);
    assert.equal(peerTurnMaxMs({}), minutes === null ? Infinity : minutes * 60_000);
    assert.deepEqual((await call('GET', settings, owner)).json, updated.json);
  }
  const legacy = await call('PUT', settings, owner, { turnBudgetUsd: 5 });
  assert.equal(legacy.json.turnMaxMinutes, null);
  assert.equal(legacy.json.effectiveTurnMaxMs, null);
  assert.equal(legacy.json.overriddenByEnv, false);
  assert.equal(legacy.json.turnBudgetUsd, 5);
});

test('T-2289: invalid limits and unauthorized writes leave both settings intact', async () => {
  const saved = appConfigDb.get(key);
  for (const minutes of [0, 35792, -1, 2.4, '5', false, [], {}]) {
    const reply = await call('PUT', settings, owner, { turnBudgetUsd: 8, turnMaxMinutes: minutes });
    assert.equal(reply.status, 400);
    assert.equal(reply.json.code, 'INVALID_PEER_RELAY_SETTINGS');
  }
  const request = { turnBudgetUsd: 7, turnMaxMinutes: 15 };
  assert.equal((await call('PUT', settings, owner, { ...request, turnBudgetUsd: '7' })).status, 400);
  assert.equal((await call('PUT', settings, owner, { turnMaxMinutes: null })).status, 400);
  assert.equal((await call('PUT', settings, null, request)).status, 401);
  assert.equal((await call('PUT', settings, { id: 2, role: 'admin' }, request)).status, 403);
  assert.equal(appConfigDb.get(key), saved);
});

test('T-2289: an explicit valid environment cap takes precedence without overwriting the owner value', async () => {
  process.env.NASSAJ_PEER_RELAY_TURN_MAX_MS = '12345';
  try {
    const put = await call('PUT', settings, owner, { turnBudgetUsd: 3, turnMaxMinutes: 90 });
    assert.equal(put.json.turnMaxMinutes, 90);
    assert.equal(put.json.overriddenByEnv, true);
    assert.equal(put.json.effectiveTurnMaxMs, 12345);
    assert.equal(peerTurnMaxMs(), 12345);
    for (const value of ['0', '500x', '1.5', '-3', '2147483648', 'Infinity']) {
      assert.equal(peerTurnMaxMs({ NASSAJ_PEER_RELAY_TURN_MAX_MS: value }), 90 * 60_000);
    }
  } finally {
    delete process.env.NASSAJ_PEER_RELAY_TURN_MAX_MS;
  }
  assert.equal(peerTurnMaxMs(), 90 * 60_000);
});

test('T-2289: audit only successful owner changes, with the actor and validated limits', async () => {
  const events = () => auditLogDb.recent().filter((r) => r.action === 'peer_relay_settings_updated');
  const before = events().length;
  const request = { turnBudgetUsd: 8, turnMaxMinutes: null };
  assert.equal((await call('PUT', settings, owner, request)).status, 200);
  assert.equal(events().length, before + 1);
  const [event] = events();
  assert.equal(event!.user_id, owner.id);
  assert.deepEqual(JSON.parse(event!.metadata!), { from: { turnBudgetUsd: 3, turnMaxMinutes: 90 }, to: request });
  assert.equal((await call('PUT', settings, owner, request)).status, 200);
  assert.equal((await call('PUT', settings, owner, { ...request, turnMaxMinutes: -1 })).status, 400);
  assert.equal((await call('PUT', settings, { id: 2, role: 'admin' }, request)).status, 403);
  assert.equal(events().length, before + 1);
});

test('T-2289: a failed audit rolls back the settings update', async () => {
  const saved = appConfigDb.get(key);
  const db = getConnection();
  db.exec(`CREATE TEMP TRIGGER deny_relay_audit BEFORE INSERT ON audit_log WHEN NEW.action = 'peer_relay_settings_updated'
    BEGIN SELECT RAISE(ABORT, 'audit blocked by test'); END`);
  try {
    assert.equal((await call('PUT', settings, owner, { turnBudgetUsd: 9, turnMaxMinutes: 12 })).status, 500);
    assert.equal(appConfigDb.get(key), saved);
  } finally {
    db.exec('DROP TRIGGER deny_relay_audit');
  }
});
