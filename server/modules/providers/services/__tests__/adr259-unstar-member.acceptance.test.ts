/**
 * ADR-259 acceptance 10 (D8 unstar warning) and 14 (F6 member removal), through the
 * real routes: POST /api/sessions/star and GET/DELETE /api/auth/users/:id.
 * Also D9: a starred row lost to a vanished transcript is audited.
 */
// FIRST import — HOME becomes a /var/tmp sandbox.
// eslint-disable-next-line import-x/order -- must evaluate before every other import
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, mock } from 'node:test';

import express from 'express';

mock.module(new URL('../../../../routes/webauthn.js', import.meta.url).href, { defaultExport: express.Router() });
mock.module(new URL('../../../../routes/oidc.js', import.meta.url).href, { defaultExport: express.Router() });

const {
  appConfigDb, closeConnection, getConnection, participantsDb, projectsDb, sessionsDb, starredSessionsDb, userDb,
} = await import('@/modules/database/index.js');
const { default: participantsRouter } = await import('../../participants.routes.js');
const { bootDatabase, callJson, startApp } = await import('./b1880-fixture.js');
const { auditOf, daysBefore, seedConversation } = await import('./adr259-fixture.js');

type TestUser = { id: number; role: string; username?: string };
let dbDir = '';
let work = '';
let projectPath = '';
let owner: TestUser;
let alice: TestUser;
let bob: TestUser;
let stranger: TestUser;
let app: ReturnType<typeof startApp>;
let authBase = '';
let authServer: import('node:http').Server;
let generateToken: (user: unknown) => string;

const star = (user: TestUser, sessionId: string, starred: boolean, extra: Record<string, unknown> = {}) => {
  app.setUser(user);
  return callJson(app.baseUrl(), 'POST', '/api/sessions/star', { sessionId, starred, ...extra });
};

async function asOwner(method: string, route: string, body?: unknown) {
  const response = await fetch(`${authBase}/api/auth${route}`, {
    method,
    headers: { Authorization: `Bearer ${generateToken(userDb.getRawById(owner.id))}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() as Record<string, any> };
}

function seedFor(user: TestUser, ageDays: number) {
  const item = seedConversation(SANDBOX_HOME, 'claude', { updatedAt: daysBefore(Date.now(), ageDays), projectPath });
  participantsDb.recordSpawn(item.id, user.id);
  return item;
}

before(async () => {
  ({ dir: dbDir } = await bootDatabase('adr259-unstar'));
  owner = userDb.createUser('adr259_u_owner', 'hash', 'owner') as TestUser;
  alice = userDb.createUser('adr259_u_alice', 'hash', 'user') as TestUser;
  bob = userDb.createUser('adr259_u_bob', 'hash', 'user') as TestUser;
  stranger = userDb.createUser('adr259_u_stranger', 'hash', 'user') as TestUser;
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'adr259-u-'));
  projectPath = path.join(work, 'trip');
  fs.mkdirSync(projectPath);
  projectsDb.createProjectPath(projectPath, 'ADR259 Unstar', alice.id);
  process.env.PROJECT_MEMBERSHIP_ENFORCE = 'true';
  appConfigDb.set('session_retention_days', '30');
  app = startApp([['/api/sessions', participantsRouter]]);
  // eslint-disable-next-line boundaries/no-unknown -- the real auth router is under test.
  const { default: authRouter } = await import('@/routes/auth.js');
  // eslint-disable-next-line boundaries/no-unknown -- production JWT issuer.
  ({ generateToken } = await import('@/middleware/auth.js'));
  const authApp = express();
  authApp.use(express.json());
  authApp.use('/api/auth', authRouter);
  authServer = authApp.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => authServer.once('listening', () => resolve()));
  authBase = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}`;
});

after(() => {
  app?.server.close();
  authServer?.close();
  closeConnection();
  delete process.env.DATABASE_PATH;
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  fs.rmSync(dbDir, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

test('AT10: unstarring an old conversation answers 409 and keeps the star; the acknowledgement removes it', async () => {
  const old = seedFor(alice, 60);
  await star(alice, old.id, true);
  const warned = await star(alice, old.id, false);
  assert.equal(warned.status, 409, JSON.stringify(warned.json));
  assert.equal(warned.json.error.code, 'UNSTAR_WOULD_EXPIRE');
  assert.equal(warned.json.error.details.retentionDays, 30);
  assert.equal(typeof warned.json.error.details.lastActivity, 'string');
  assert.equal(starredSessionsDb.isStarred(alice.id, old.id), true, 'the star is kept');
  const confirmed = await star(alice, old.id, false, { acknowledgeExpiry: true });
  assert.equal(confirmed.status, 200);
  assert.equal(starredSessionsDb.isStarred(alice.id, old.id), false);
});

test('AT10: a young one, or one another user also stars, unstars with no warning', async () => {
  const young = seedFor(alice, 2);
  await star(alice, young.id, true);
  assert.equal((await star(alice, young.id, false)).status, 200);
  const shared = seedFor(alice, 60);
  await star(alice, shared.id, true);
  starredSessionsDb.star(bob.id, shared.id, null);
  assert.equal((await star(alice, shared.id, false)).status, 200, 'another member\'s star still keeps it');
});

test('AT10: a conversation the caller cannot read answers 200 as before; an invalid period lets the unstar through', async () => {
  const foreign = seedConversation(SANDBOX_HOME, 'codex', { updatedAt: daysBefore(Date.now(), 60), projectPath: null });
  participantsDb.recordSpawn(foreign.id, bob.id);
  starredSessionsDb.star(stranger.id, foreign.id, null);
  assert.equal((await star(stranger, foreign.id, false)).status, 200, 'no existence oracle');
  assert.equal((await star(stranger, 'no-such-session', false)).status, 200);
  const old = seedFor(alice, 60);
  await star(alice, old.id, true);
  appConfigDb.set('session_retention_days', '3x');
  try {
    assert.equal((await star(alice, old.id, false)).status, 200, 'the sweep cannot run, so nothing is exposed');
  } finally {
    appConfigDb.set('session_retention_days', '30');
  }
});

test('AT14: removing a member who alone stars two expired conversations warns, then succeeds with the acknowledgement', async () => {
  const member = userDb.createUser('adr259_u_leaving', 'hash', 'user') as TestUser;
  const [a, b, young, shared] = [seedFor(alice, 60), seedFor(alice, 90), seedFor(alice, 2), seedFor(alice, 60)];
  for (const item of [a, b, young, shared]) starredSessionsDb.star(member.id, item.id, null);
  starredSessionsDb.star(bob.id, shared.id, null);
  const preview = await asOwner('GET', `/users/${member.id}/removal-preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.deepEqual(preview.json, { keptOnlyByStar: 2 });
  const refused = await asOwner('DELETE', `/users/${member.id}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'MEMBER_STARS_WOULD_EXPIRE');
  assert.equal(refused.json.keptOnlyByStar, 2);
  assert.ok(userDb.getRawById(member.id), 'the member stays');
  const removed = await asOwner('DELETE', `/users/${member.id}`, { acknowledgeStarExpiry: true });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal(userDb.getRawById(member.id), undefined);
});

test('AT14: a member with no expiring sole stars is removed without the acknowledgement', async () => {
  const member = userDb.createUser('adr259_u_plain', 'hash', 'user') as TestUser;
  const preview = await asOwner('GET', `/users/${member.id}/removal-preview`);
  assert.deepEqual(preview.json, { keptOnlyByStar: 0 });
  assert.equal((await asOwner('DELETE', `/users/${member.id}`)).status, 200);
});

test('D9: a starred row removed because its transcript vanished is audited', () => {
  const item = seedFor(alice, 1);
  starredSessionsDb.star(bob.id, item.id, null);
  sessionsDb.deleteSessionsByJsonlPath(item.store as string, { reason: 'transcript_unlinked', actorUserId: null, projectId: null });
  const lost = auditOf('starred_session_transcript_lost');
  assert.equal(lost.length, 1);
  assert.equal(lost[0].metadata.sessionId, item.id);
  assert.equal(getConnection().prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(item.id), undefined);
});
