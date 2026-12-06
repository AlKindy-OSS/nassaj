/**
 * T-2126 / ADR-237 D1 — the settings: system policy off|on (a stored legacy
 * `per_user` reads `on`, anything corrupt reads `off`) and the member's
 * allowSteerOnMyRuns (default on, unchanged) — the only member setting: a
 * steered turn's changing tools reach the starter alone either way (stage 2
 * removed requireApprovalAfterSteer, which had no visible effect).
 * Real database and the real router.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import express from 'express';

import { appConfigDb, closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';

import * as steerPolicy from './steer-policy.js';
import { getSteerConsentState, getSteerPolicy, setSteerConsent, setSteerPolicy } from './steer-policy.js';
import steerRouter from './steer.routes.js';

let dir = '';
const writePrefs = (userId: number, json: string) => getConnection().prepare(
  'INSERT OR REPLACE INTO user_ui_preferences (user_id, preferences_json, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
).run(userId, json);

beforeEach(async () => {
  dir = await mkdtemp(path.join(process.env.NASSAJ_TEST_TMP || tmpdir(), 'steer-d1-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  getConnection().prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'm', 'h', 'admin')").run();
});

afterEach(async () => {
  closeConnection();
  await rm(dir, { recursive: true, force: true });
});

test('policy: missing → on; legacy per_user → on; off → off; corrupt → off', () => {
  assert.deepEqual(getSteerPolicy(), { mode: 'on' });
  appConfigDb.set('session_steer_policy', JSON.stringify({ mode: 'per_user' }));
  assert.deepEqual(getSteerPolicy(), { mode: 'on' });
  appConfigDb.set('session_steer_policy', JSON.stringify({ mode: 'off' }));
  assert.deepEqual(getSteerPolicy(), { mode: 'off' });
  for (const bad of ['{', '[]', '{"mode":"sometimes"}', 'null']) {
    appConfigDb.set('session_steer_policy', bad);
    assert.deepEqual(getSteerPolicy(), { mode: 'off' }, bad);
  }
});

test('policy write: on/off accepted; legacy per_user is stored as on; anything else refused', () => {
  assert.deepEqual(setSteerPolicy({ mode: 'on' }, 1), { ok: true, policy: { mode: 'on' } });
  assert.deepEqual(setSteerPolicy({ mode: 'per_user' }, 1), { ok: true, policy: { mode: 'on' } });
  assert.equal(JSON.parse(appConfigDb.get('session_steer_policy')!).mode, 'on');
  assert.equal(setSteerPolicy({ mode: 'maybe' }, 1).ok, false);
  assert.equal(setSteerPolicy({ mode: 'on', extra: 1 }, 1).ok, false);
});

test('the member settings are consent alone; requireApprovalAfterSteer is gone', () => {
  assert.equal('getSteerApprovalRequired' in steerPolicy, false);
  assert.deepEqual(getSteerConsentState(1), { allowSteerOnMyRuns: true, source: 'default' });
  writePrefs(1, JSON.stringify({ collab: { requireApprovalAfterSteer: true } }));
  assert.deepEqual(getSteerConsentState(1), { allowSteerOnMyRuns: true, source: 'default' }, 'a stale key is ignored');
});

test('consent write: allowSteerOnMyRuns only, strict boolean, nothing else', () => {
  assert.equal(setSteerConsent(1, {}).ok, false);
  assert.equal(setSteerConsent(1, { requireApprovalAfterSteer: true }).ok, false);
  assert.equal(setSteerConsent(1, { allowSteerOnMyRuns: true, other: 1 }).ok, false);
  assert.equal(setSteerConsent(1, { allowSteerOnMyRuns: 'no' }).ok, false);
  assert.deepEqual(setSteerConsent(1, { allowSteerOnMyRuns: false }),
    { ok: true, state: { allowSteerOnMyRuns: false, source: 'explicit' } });
  const rows = getConnection().prepare("SELECT metadata FROM audit_log WHERE action = 'session_steer_consent_updated'").all() as Array<{ metadata: string }>;
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].metadata), { allowSteerOnMyRuns: false, previous: 'default' });
});

test('route: GET/PUT /consent carry the consent setting only', async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).user = { id: 1, role: 'admin' }; next(); });
  app.use('/api/session-steer', steerRouter);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/session-steer`;
  try {
    const got = await (await fetch(`${base}/consent`)).json();
    assert.deepEqual(got, { allowSteerOnMyRuns: true, source: 'default' });
    const bad = await fetch(`${base}/consent`, { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requireApprovalAfterSteer: true }) });
    assert.equal(bad.status, 400);
    const policy = await (await fetch(`${base}/policy`)).json();
    assert.deepEqual(policy, { mode: 'on' });
  } finally {
    srv.close();
  }
});
