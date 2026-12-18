/**
 * ADR-259 (B-2037) — client/server contract. Each retention endpoint runs on its REAL
 * router and its JSON goes through the REAL client parser in src/utils/retentionContract.ts,
 * so a renamed field, a moved code or a changed error envelope fails here, not in the
 * owner's browser. The parsers return null on any shape they do not recognise.
 */
// FIRST import — HOME becomes a /var/tmp sandbox (status reads the engine pin files).
// eslint-disable-next-line import-x/order -- must evaluate before every other import
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, mock } from 'node:test';

import express from 'express';

import {
  parseMemberRemovalRefusal, parseRemovalPreview, parseRetentionSweepStatus, parseStarResult, parseSweepConfirmAccepted,
  parseSweepDisarmed, parseUnstarWarning, readContractRefusal,
} from '../../../../../src/utils/retentionContract.js';

mock.module(new URL('../../../../routes/webauthn.js', import.meta.url).href, { defaultExport: express.Router() });
mock.module(new URL('../../../../routes/oidc.js', import.meta.url).href, { defaultExport: express.Router() });

const { appConfigDb, closeConnection, participantsDb, projectsDb, starredSessionsDb, userDb } =
  await import('@/modules/database/index.js');
const { runRetentionSweepTick, waitForRetentionSweepIdle } = await import('../retention-sweep.service.js');
const { default: participantsRouter } = await import('../../participants.routes.js');
const { bootDatabase, callJson, startApp } = await import('./b1880-fixture.js');
const { daysBefore, seedConversation } = await import('./adr259-fixture.js');

type TestUser = { id: number; role: string; username?: string };
type Reply = { status: number; json: unknown };

let dbDir = '';
let work = '';
let projectPath = '';
let owner: TestUser;
let alice: TestUser;
let systemUser: TestUser;
let ip = 0;
let app: ReturnType<typeof startApp>;
const servers: import('node:http').Server[] = [];
let systemBase = '';
let authBase = '';
let generateToken: (user: unknown) => string;

async function listen(router: express.Router, mount: string, injectUser: boolean): Promise<string> {
  const server = express();
  server.use(express.json());
  if (injectUser) {
    server.use((req, _res, next) => {
      (req as express.Request & { user: TestUser }).user = systemUser;
      next();
    });
  }
  server.use(mount, router);
  const http = server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => http.once('listening', () => resolve()));
  servers.push(http);
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}

async function system(method: string, route: string, body?: unknown, user: TestUser = owner): Promise<Reply> {
  systemUser = user;
  ip += 1;
  const response = await fetch(`${systemBase}/api/system${route}`, {
    method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.9.0.${ip}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

async function auth(method: string, route: string, body?: unknown): Promise<Reply> {
  const response = await fetch(`${authBase}/api/auth${route}`, {
    method,
    headers: { Authorization: `Bearer ${generateToken(userDb.getRawById(owner.id))}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

function star(user: TestUser, sessionId: string, starred: boolean, extra: Record<string, unknown> = {}): Promise<Reply> {
  app.setUser(user);
  return callJson(app.baseUrl(), 'POST', '/api/sessions/star', { sessionId, starred, ...extra });
}

const old = (provider: Parameters<typeof seedConversation>[1], days: number, extra: { projectPath?: string | null;
  jsonlPath?: string | null } = {}) =>
  seedConversation(SANDBOX_HOME, provider, { updatedAt: daysBefore(Date.now(), days), projectPath, ...extra });

before(async () => {
  ({ dir: dbDir } = await bootDatabase('adr259-contract'));
  owner = userDb.createUser('adr259_c_owner', 'hash', 'owner') as TestUser;
  alice = userDb.createUser('adr259_c_alice', 'hash', 'user') as TestUser;
  systemUser = owner;
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'adr259-c-'));
  projectPath = path.join(work, 'trip');
  fs.mkdirSync(projectPath);
  projectsDb.createProjectPath(projectPath, 'ADR259 Contract', alice.id);
  appConfigDb.set('session_retention_days', '30');
  app = startApp([['/api/sessions', participantsRouter]]);
  // eslint-disable-next-line boundaries/no-unknown -- the real system router is under test.
  const { default: systemRouter } = await import('@/routes/system.js');
  // eslint-disable-next-line boundaries/no-unknown -- the real auth router is under test.
  const { default: authRouter } = await import('@/routes/auth.js');
  // eslint-disable-next-line boundaries/no-unknown -- production JWT issuer.
  ({ generateToken } = await import('@/middleware/auth.js'));
  systemBase = await listen(systemRouter, '/api/system', true);
  authBase = await listen(authRouter, '/api/auth', false);
});

after(() => {
  app?.server.close();
  for (const server of servers) server.close();
  closeConnection();
  delete process.env.DATABASE_PATH;
  fs.rmSync(dbDir, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

test('GET /api/system/retention-sweep: the client parser reads every D7 field the server sends', async () => {
  // Started in Nassaj (a participant row), so the list shows them (B-2051).
  for (const listed of [old('claude', 60), old('codex', 90)]) participantsDb.recordSpawn(listed.id, alice.id);
  old('codex', 45, { projectPath: null });
  old('cursor', 60);
  old('hermes', 60, { jsonlPath: '' });
  const starred = old('claude', 60);
  starredSessionsDb.star(alice.id, starred.id, null);
  old('claude', 2);
  await runRetentionSweepTick();

  const reply = await system('GET', '/retention-sweep');
  assert.equal(reply.status, 200);
  const status = parseRetentionSweepStatus(reply.json);
  assert.ok(status, `the client cannot read the server status: ${JSON.stringify(reply.json)}`);
  assert.equal(status.mode, 'dry_run');
  assert.equal(status.holdReason, 'first_run');
  assert.equal(status.retentionDays, 30);
  assert.equal(status.cutoff, (reply.json as { cutoff: string }).cutoff);
  assert.ok(status.preview);
  assert.equal(status.preview.total, 3, 'N = what a run would delete');
  assert.equal(status.preview.indexed, 7, 'every indexed conversation (cap base)');
  assert.deepEqual(status.preview.byProvider, { claude: 1, codex: 2 });
  assert.deepEqual(status.preview.skipped, { starred: 1, busy: 0, scheduled: 0, badDate: 0, storeBlocked: 1, noStore: 1 });
  assert.deepEqual(status.preview.storeBlockedByProvider, { cursor: 1 });
  assert.deepEqual(status.preview.noStoreByProvider, { hermes: 1 });
  assert.deepEqual(status.preview.notListedByProvider, { codex: 1 });
  assert.equal(status.cap, 50);
  assert.ok(status.lastRun, 'the dry-run tick is reported');
  assert.equal(status.lastRun.outcome, 'dry_run');
  assert.equal(status.lastRun.eligible, 3);
  assert.equal(status.lastRun.deleted, 0);
  assert.equal(status.lastRun.retentionDays, 30);
  assert.ok(status.enginePin);
  assert.equal(status.enginePin.expected, 3650);
  assert.equal(typeof status.enginePin.ok, 'boolean');

  const refused = await system('GET', '/retention-sweep', undefined, alice);
  assert.equal(refused.status, 403);
  assert.equal(parseRetentionSweepStatus(refused.json), null, 'a refusal is never read as a status');
});

test('POST /api/system/retention-sweep/confirm: refusal codes and the 202 reach the client as sent', async () => {
  const { json } = await system('GET', '/retention-sweep');
  const status = parseRetentionSweepStatus(json);
  assert.ok(status?.preview && status.cutoff);
  const count = status.preview.total;
  const phrase = (n: number) => `delete ${n} conversations older than 30 days`;

  const badCutoff = await system('POST', '/retention-sweep/confirm',
    { count, olderThanDays: 30, cutoff: 'soon', confirm: phrase(count) });
  assert.equal(badCutoff.status, 400);
  assert.equal(readContractRefusal(badCutoff.status, badCutoff.json).code, 'INVALID_RETENTION_CUTOFF');

  const grew = await system('POST', '/retention-sweep/confirm',
    { count: count - 1, olderThanDays: 30, cutoff: status.cutoff, confirm: phrase(count - 1) });
  assert.equal(grew.status, 409);
  const refusal = readContractRefusal(grew.status, grew.json);
  assert.equal(refusal.code, 'RETENTION_PREVIEW_CHANGED');
  assert.equal(typeof refusal.message, 'string');

  const mismatch = await system('POST', '/retention-sweep/confirm',
    { count, olderThanDays: 30, cutoff: status.cutoff, confirm: 'yes' });
  assert.equal(readContractRefusal(mismatch.status, mismatch.json).code, 'DELETE_CONFIRM_MISMATCH');

  const accepted = await system('POST', '/retention-sweep/confirm',
    { count, olderThanDays: 30, cutoff: status.cutoff, confirm: phrase(count) });
  assert.equal(accepted.status, 202);
  assert.deepEqual(parseSweepConfirmAccepted(accepted.json), { mode: 'armed', runStarted: true });
  await waitForRetentionSweepIdle();

  const after = parseRetentionSweepStatus((await system('GET', '/retention-sweep')).json);
  assert.equal(after?.mode, 'armed');
  assert.equal(after?.lastRun?.outcome, 'completed');
  // The seeded files were written just now, so rule 6 keeps them (counted, not deleted).
  assert.equal(after?.lastRun?.eligible, count);
  assert.equal((after?.lastRun?.deleted ?? -1) + (after?.lastRun?.skippedFreshFile ?? -1), count);
});

test('POST /api/system/retention-sweep/disarm: the client reads the return to dry run', async () => {
  const reply = await system('POST', '/retention-sweep/disarm', {});
  assert.equal(reply.status, 200);
  assert.deepEqual(parseSweepDisarmed(reply.json), { mode: 'dry_run' });
  assert.equal(parseRetentionSweepStatus((await system('GET', '/retention-sweep')).json)?.mode, 'dry_run');
});

test('POST /api/sessions/star: the unstar warning carries the period; star results parse', async () => {
  const item = old('claude', 60);
  participantsDb.recordSpawn(item.id, alice.id);
  const starred = await star(alice, item.id, true);
  assert.equal(starred.status, 200);
  assert.equal(parseStarResult(starred.json), true);

  const warned = await star(alice, item.id, false);
  assert.equal(warned.status, 409);
  const warning = parseUnstarWarning(warned.status, warned.json);
  assert.ok(warning, `the client cannot read the unstar warning: ${JSON.stringify(warned.json)}`);
  assert.equal(warning.retentionDays, 30);
  assert.ok(warning.lastActivity && Number.isFinite(Date.parse(warning.lastActivity)));

  const confirmed = await star(alice, item.id, false, { acknowledgeExpiry: true });
  assert.equal(confirmed.status, 200);
  assert.equal(parseUnstarWarning(confirmed.status, confirmed.json), null);
  assert.equal(parseStarResult(confirmed.json), false);
});

test('GET /api/auth/users/:id/removal-preview: the client reads the expiring-star count', async () => {
  const member = userDb.createUser('adr259_c_leaving', 'hash', 'user') as TestUser;
  for (const item of [old('claude', 60), old('codex', 90), old('claude', 2)]) starredSessionsDb.star(member.id, item.id, null);
  const reply = await auth('GET', `/users/${member.id}/removal-preview`);
  assert.equal(reply.status, 200);
  assert.equal(parseRemovalPreview(reply.json), 2);
  const missing = await auth('GET', '/users/999999/removal-preview');
  assert.equal(missing.status, 404);
  assert.equal(parseRemovalPreview(missing.json), null);
});

test('DELETE /api/auth/users/:id: the 409 code and count reach the client; the acknowledged delete succeeds', async () => {
  const member = userDb.createUser('adr259_c_leaving2', 'hash', 'user') as TestUser;
  starredSessionsDb.star(member.id, old('codex', 60).id, null);
  const refused = await auth('DELETE', `/users/${member.id}`);
  assert.equal(refused.status, 409);
  const refusal = readContractRefusal(refused.status, refused.json);
  assert.equal(refusal.code, 'MEMBER_STARS_WOULD_EXPIRE');
  assert.equal(typeof refusal.message, 'string');
  assert.equal(parseMemberRemovalRefusal(refused.status, refused.json), 1);
  const removed = await auth('DELETE', `/users/${member.id}`, { acknowledgeStarExpiry: true });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal(parseMemberRemovalRefusal(removed.status, removed.json), null);
});
