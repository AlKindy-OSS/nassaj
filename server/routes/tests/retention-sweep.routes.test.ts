/**
 * ADR-259 D7: the three retention-sweep routes on the real system router — owner only,
 * counts only, 202 on a confirmation, 400/409 with stable codes, disarm audited.
 */
// FIRST import — HOME becomes a /var/tmp sandbox (the status reads the engine pin files).
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { after, before } from 'node:test';

import express from 'express';

import { closeConnection, getConnection, userDb } from '@/modules/database/index.js';
import { waitForRetentionSweepIdle } from '@/modules/providers/services/retention-sweep.service.js';
import { bootDatabase } from '@/modules/providers/services/__tests__/b1880-fixture.js';

type TestUser = { id: number; username: string; role: string };
let dbDir = '';
let base = '';
let server: import('node:http').Server;
let owner: TestUser;
let admin: TestUser;
let current: TestUser;
let ip = 0;

async function call(method: string, route: string, body?: unknown, user: TestUser = owner) {
  current = user;
  ip += 1;
  const response = await fetch(`${base}/api/system${route}`, {
    method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.8.0.${ip}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() as Record<string, any> };
}

before(async () => {
  ({ dir: dbDir } = await bootDatabase('adr259-routes'));
  owner = userDb.createUser('adr259_r_owner', 'hash', 'owner') as TestUser;
  admin = userDb.createUser('adr259_r_admin', 'hash', 'admin') as TestUser;
  current = owner;
  const { default: systemRouter } = await import('@/routes/system.js');
  const app = express();
  app.use(express.json());
  app.use('/api/system', (req, _res, next) => {
    (req as express.Request & { user: TestUser }).user = current;
    next();
  }, systemRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server?.close();
  closeConnection();
  delete process.env.DATABASE_PATH;
});

test('admin and member are refused on all three routes', async () => {
  assert.equal((await call('GET', '/retention-sweep', undefined, admin)).status, 403);
  assert.equal((await call('POST', '/retention-sweep/confirm', {}, admin)).status, 403);
  assert.equal((await call('POST', '/retention-sweep/disarm', {}, admin)).status, 403);
});

test('GET reports dry run with counts only', async () => {
  const status = await call('GET', '/retention-sweep');
  assert.equal(status.status, 200);
  assert.equal(status.json.mode, 'dry_run');
  assert.equal(status.json.holdReason, 'first_run');
  assert.equal(status.json.retentionDays, 30);
  assert.equal(status.json.preview.total, 0);
  assert.equal(typeof status.json.cutoff, 'string');
  assert.equal(status.json.cap, 50);
  assert.equal(status.json.enginePin.expected, 3650);
});

test('confirm: 400 on invalid input, 409 on a wrong phrase, 202 when exact; disarm returns to dry run', async () => {
  const { json } = await call('GET', '/retention-sweep');
  const bad = await call('POST', '/retention-sweep/confirm', { count: 0, olderThanDays: 30, cutoff: 'soon', confirm: 'x' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'INVALID_RETENTION_CUTOFF');
  const wrong = await call('POST', '/retention-sweep/confirm', { count: 0, olderThanDays: 30, cutoff: json.cutoff, confirm: 'x' });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.json.code, 'DELETE_CONFIRM_MISMATCH');
  const ok = await call('POST', '/retention-sweep/confirm', {
    count: 0, olderThanDays: 30, cutoff: json.cutoff, confirm: 'delete 0 conversations older than 30 days',
  });
  assert.equal(ok.status, 202);
  assert.deepEqual(ok.json, { mode: 'armed', runStarted: true });
  await waitForRetentionSweepIdle();
  assert.equal((await call('GET', '/retention-sweep')).json.mode, 'armed');
  const disarm = await call('POST', '/retention-sweep/disarm', {});
  assert.deepEqual(disarm.json, { mode: 'dry_run' });
  assert.equal((await call('GET', '/retention-sweep')).json.mode, 'dry_run');
  const actions = (getConnection().prepare("SELECT action, user_id FROM audit_log WHERE action LIKE 'retention_sweep_%' ORDER BY id")
    .all() as Array<{ action: string; user_id: number }>);
  assert.deepEqual(actions.map((row) => row.action), ['retention_sweep_armed', 'retention_sweep_disarmed']);
  assert.ok(actions.every((row) => row.user_id === owner.id));
});

test('a shorter period saved in Settings returns an armed sweep to dry run', async () => {
  const { json } = await call('GET', '/retention-sweep');
  await call('POST', '/retention-sweep/confirm', {
    count: 0, olderThanDays: 30, cutoff: json.cutoff, confirm: 'delete 0 conversations older than 30 days',
  });
  await waitForRetentionSweepIdle();
  assert.equal((await call('PUT', '/storage-policy', { retentionDays: 14 })).status, 200);
  const status = await call('GET', '/retention-sweep');
  assert.equal(status.json.mode, 'dry_run');
  assert.equal(status.json.holdReason, 'retention_lowered');
  assert.equal((await call('PUT', '/storage-policy', { retentionDays: 30 })).status, 200);
  assert.equal((await call('GET', '/retention-sweep')).json.mode, 'dry_run', 'raising again does not re-arm silently');
});

test('changing the closed period invalidates the prior confirmation, including when switched off', async () => {
  const url = '/retention-sweep';
  const confirm = '/retention-sweep/confirm';
  const general = { count: 0, olderThanDays: 30, cutoff: (await call('GET', url)).json.cutoff,
    confirm: 'delete 0 conversations older than 30 days' };
  assert.equal((await call('POST', confirm, general)).status, 202);
  await waitForRetentionSweepIdle();
  assert.equal((await call('PUT', '/storage-policy', { closedRetentionDays: 7 })).status, 200);
  const { json } = await call('GET', url);
  assert.equal(json.mode, 'dry_run');
  assert.equal(json.closedRetentionDays, 7);
  assert.equal((await call('POST', confirm, general)).status, 409);
  const closed = { ...general, cutoff: json.cutoff, closedRetentionDays: 7,
    confirm: 'delete 0 conversations general 30 days closed 7 days' };
  assert.equal((await call('POST', confirm, closed)).status, 202);
  await waitForRetentionSweepIdle();
  assert.equal((await call('GET', url)).json.mode, 'armed');
  assert.equal((await call('PUT', '/storage-policy', { closedRetentionDays: null })).status, 200);
  assert.equal((await call('GET', url)).json.mode, 'dry_run');
  assert.equal((await call('POST', confirm, closed)).status, 409);
});
