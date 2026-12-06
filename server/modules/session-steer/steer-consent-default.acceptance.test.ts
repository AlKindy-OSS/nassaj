/**
 * T-2125 acceptance (owner 2026-12-01): mid-turn steering is ON by default for
 * every member, each member can still opt out, the admin `off` policy wins,
 * anything unreadable reads as "no", and a steer into the run of a starter who
 * is not connected is refused with its own code. Real database, real admission.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import express from 'express';

import { closeConnection, getConnection, initializeDatabase, messageCoordinationDb } from '@/modules/database/index.js';

import { createSteerRun, type SteerRun } from './steer-run.js';
import { __resetMidTurnInjectionForTests, registerMidTurnInjection } from './steer-registry.js';
import { __resetSteerRateLimitForTests, handleSessionSteer } from './steer-service.js';
import { getSteerConsent, getSteerConsentState, setSteerConsent, setSteerPolicy } from './steer-policy.js';
import steerRouter from './steer.routes.js';

const TURN = '51111111-2222-4333-8444-555555555555';
const SID = 'steer-default-session';
let dir = '';
let run: SteerRun;
let starterOnline = true;

const ctx = (senderUserId: number) => ({
  senderUserId,
  isWritable: () => true,
  getSessionProvider: () => 'claude',
  getDisplayName: () => 'member',
});
const req = (n: number) => ({ type: 'session-steer', sessionId: SID, turnId: TURN, clientMsgId: `d-${n}`, text: `note ${n}` });
const code = (r: ReturnType<typeof handleSessionSteer>) => (r.ok ? `ok:${r.status}` : `${r.code}:${r.status}`);
const writePrefs = (userId: number, json: string) => getConnection().prepare(
  'INSERT OR REPLACE INTO user_ui_preferences (user_id, preferences_json, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
).run(userId, json);

beforeEach(async () => {
  dir = await mkdtemp(path.join(process.env.NASSAJ_TEST_TMP || tmpdir(), 'steer-default-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  for (const [id, name] of [[1, 'starter'], [2, 'member']] as const) {
    getConnection().prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'h', 'user')").run(id, name);
  }
  starterOnline = true;
  __resetSteerRateLimitForTests();
  __resetMidTurnInjectionForTests();
  run = createSteerRun({
    sessionId: () => SID, turnId: TURN, starterUserId: 1, permissionMode: () => 'default',
    injectionArmed: () => true, taintHookArmed: () => true, hookProven: () => true, starterOnline: () => starterOnline,
    broadcast: () => {}, persistStatus: (item, status) => {
      messageCoordinationDb.updateSteerStatus(item.clientMsgId, item.senderUserId, status);
    },
    confirmDelivery: async () => true,
  });
  registerMidTurnInjection('claude', { findRun: s => (s === SID ? run : null),
    payloadHash: w => createHash('sha256').update(w).digest('hex') });
});

afterEach(async () => {
  closeConnection();
  await rm(dir, { recursive: true, force: true });
});

test('A: a starter with no saved preference is steerable by another writer (default on)', () => {
  assert.deepEqual(getSteerConsentState(1), { allowSteerOnMyRuns: true, source: 'default' });
  assert.equal(getSteerConsent(1), true);
  writePrefs(1, JSON.stringify({ theme: 'dark' }));
  assert.deepEqual(getSteerConsentState(1), { allowSteerOnMyRuns: true, source: 'default' }, 'key absent → default');
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'ok:202');
});

test('B: an explicit opt-out refuses another member with steer_not_consented', () => {
  setSteerConsent(1, { allowSteerOnMyRuns: false });
  assert.deepEqual(getSteerConsentState(1), { allowSteerOnMyRuns: false, source: 'explicit' });
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'steer_not_consented:403');
  setSteerConsent(1, { allowSteerOnMyRuns: true });
  assert.deepEqual(getSteerConsentState(1), { allowSteerOnMyRuns: true, source: 'explicit' });
});

test('C: corrupt preferences, a non-boolean value or a malformed collab read as false (fail-closed)', () => {
  for (const stored of ['{not json', '[]', '"x"', JSON.stringify({ collab: { allowSteerOnMyRuns: 'yes' } }),
    JSON.stringify({ collab: { allowSteerOnMyRuns: null } }), JSON.stringify({ collab: 'on' })]) {
    writePrefs(1, stored);
    assert.equal(getSteerConsent(1), false, stored);
    assert.equal(getSteerConsentState(1).allowSteerOnMyRuns, false, stored);
    assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'steer_not_consented:403', stored);
  }
});

test('F: the admin policy off wins over the default', () => {
  setSteerPolicy({ mode: 'off' }, 1);
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'steer_disabled:403');
});

test('G: a starter with no live socket cannot be steered by another member; refusal is audited', () => {
  starterOnline = false;
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'steer_starter_offline:409');
  const audit = getConnection().prepare("SELECT metadata FROM audit_log WHERE action = 'session_steer_injection'")
    .all() as Array<{ metadata: string }>;
  assert.equal(JSON.parse(audit.at(-1)!.metadata).result, 'steer_starter_offline');
  assert.equal(code(handleSessionSteer(req(2), ctx(1))), 'ok:202', 'the starter steering himself is not affected');
});

test('routes: GET consent reports its source; PUT audits the previous value', async () => {
  const app = express();
  app.use(express.json());
  app.use((rq, _res, next) => { (rq as unknown as { user: { id: number } }).user = { id: 1 }; next(); });
  app.use('/api/session-steer', steerRouter);
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/session-steer/consent`;
  try {
    assert.deepEqual(await (await fetch(base)).json(), { allowSteerOnMyRuns: true, source: 'default' });
    const put = await fetch(base, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowSteerOnMyRuns: false }) });
    assert.deepEqual(await put.json(), { allowSteerOnMyRuns: false, source: 'explicit' });
    await fetch(base, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowSteerOnMyRuns: true }) });
    const rows = getConnection().prepare("SELECT metadata FROM audit_log WHERE action = 'session_steer_consent_updated' ORDER BY id")
      .all() as Array<{ metadata: string }>;
    assert.deepEqual(rows.map(r => JSON.parse(r.metadata)), [
      { allowSteerOnMyRuns: false, previous: 'default' },
      { allowSteerOnMyRuns: true, previous: false },
    ]);
    assert.deepEqual(await (await fetch(base)).json(), { allowSteerOnMyRuns: true, source: 'explicit' });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
