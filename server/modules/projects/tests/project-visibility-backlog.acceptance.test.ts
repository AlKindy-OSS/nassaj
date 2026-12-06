/**
 * ADR-233 backlog (B-1827a/c, B-1823a/b) acceptance on a real SQLite database:
 *  - public document share links (audience 'client') are counted, bound into
 *    planHash and revocable on the flip like session share links;
 *  - a seeded launcher keeps their own share links;
 *  - refused PUTs leave a non-strict audit row (ids only);
 *  - under 'all' a fenced run still ends when its user is no longer active or
 *    its project no longer exists (ADR-089), and survives anything else.
 *
 * Cast: owner O, admin A, member M (member of X, not Y), launcher L (spawned a
 * session in Y, member of nothing; seeded into Y by the flip).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import {
  armFencedRun,
  closeConnection,
  getConnection,
  initializeDatabase,
  projectMembersDb,
  projectsDb,
  rotateProjectStructure,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { removeMember } from '@/modules/projects/services/project-visibility-management.service.js';
import {
  __resetProjectVisibilityServiceForTests,
  getProjectVisibilityState,
  loadProjectVisibilityMode,
} from '@/modules/projects/services/project-visibility.service.js';
import { createProjectVisibilityRouter } from '@/modules/projects/project-visibility.routes.js';
import { AppError } from '@/shared/utils.js';

type User = { id: number; role: string; username: string };

let server: Server;
let baseUrl = '';
let currentUser: User | null = null;
let platform = false;
let O: User;
let A: User;
let M: User;
let L: User;
let X = '';
let Y = '';
let Z = '';
const SESSION_Y = 'backlog-y';
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function call(method: string, user: User | null, body?: unknown) {
  currentUser = user;
  const response = await fetch(`${baseUrl}/api/project-visibility`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
}

let seq = 0;
/** One live session_shares row; returns its id. */
function insertSessionShare(projectId: string, createdBy: number): string {
  seq += 1;
  const id = `backlog-sshare-${seq}`;
  const now = Date.now();
  getConnection().prepare(`INSERT INTO session_shares (id, session_id, project_id, owner_user_id, token_hash,
    created_by, created_at, expires_at, revoked_at, snapshot_sha256, up_to_message_id, message_count,
    redaction_counts, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', 0, '{}', 'live')`).run(
    id, SESSION_Y, projectId, createdBy, `hash-${id}`, createdBy,
    new Date(now).toISOString(), new Date(now + 3_600_000).toISOString(),
  );
  return id;
}

/** One document_shares row; returns its id. */
function insertDocumentShare(input: {
  projectId: string; createdBy: number; audience?: 'client' | 'members';
  expiresInMs?: number | null; revoked?: boolean;
}): string {
  seq += 1;
  const id = `backlog-dshare-${seq}`;
  const now = Date.now();
  const audience = input.audience ?? 'client';
  const expiresAt = input.expiresInMs === undefined || input.expiresInMs === null
    ? null : new Date(now + input.expiresInMs).toISOString();
  getConnection().prepare(`INSERT INTO document_shares (id, project_id, relative_path, audience, token_hash,
    root_dev, root_ino, created_by, created_at, expires_at, revoked_at) VALUES (?, ?, 'docs/a.md', ?, ?, '1', '1',
    ?, ?, ?, ?)`).run(
    id, input.projectId, audience, audience === 'client' ? `hash-${id}` : null, input.createdBy,
    new Date(now).toISOString(), expiresAt, input.revoked ? new Date(now).toISOString() : null,
  );
  return id;
}

const revokedAt = (table: 'session_shares' | 'document_shares', id: string) => (getConnection()
  .prepare(`SELECT revoked_at FROM ${table} WHERE id = ?`).get(id) as { revoked_at: string | null }).revoked_at;

const refusedRows = () => (getConnection().prepare(`SELECT user_id, ip_address, user_agent, metadata FROM audit_log
  WHERE action = 'project_visibility_change_refused' ORDER BY id`).all() as Array<{
  user_id: number | null; ip_address: string | null; user_agent: string | null; metadata: string;
}>).map((row) => ({ ...row, metadata: JSON.parse(row.metadata) }));

let docM = '';
let sessionM = '';
let docL = '';
let sessionL = '';
let docO = '';

before(async () => {
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  __resetProjectVisibilityServiceForTests();
  closeConnection();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adr233-backlog-'));
  process.env.WORKSPACES_ROOT = root;
  process.env.DATABASE_PATH = path.join(root, 'db.sqlite');
  await initializeDatabase();
  loadProjectVisibilityMode();

  O = userDb.createUser('b_owner', 'hash', 'owner') as User;
  A = userDb.createUser('b_admin', 'hash', 'admin') as User;
  M = userDb.createUser('b_member', 'hash', 'user') as User;
  L = userDb.createUser('b_launcher', 'hash', 'user') as User;
  const xPath = fs.mkdtempSync(path.join(root, 'proj-x-'));
  const yPath = fs.mkdtempSync(path.join(root, 'proj-y-'));
  const zPath = fs.mkdtempSync(path.join(root, 'proj-z-'));
  X = projectsDb.createProjectPath(xPath, 'X', O.id).project!.project_id;
  Y = projectsDb.createProjectPath(yPath, 'Y', O.id).project!.project_id;
  Z = projectsDb.createProjectPath(zPath, 'Z', O.id).project!.project_id;
  projectMembersDb.add(X, M.id, 'member', O.id);
  projectMembersDb.add(Z, M.id, 'member', O.id);
  sessionsDb.createSession(SESSION_Y, 'claude', yPath, SESSION_Y);
  getConnection()
    .prepare("INSERT INTO session_participants (session_id, user_id, attribution) VALUES (?, ?, 'spawn')")
    .run(SESSION_Y, L.id);

  // M: at-risk links in Y (one session, one public document); never-counted ones beside them.
  sessionM = insertSessionShare(Y, M.id);
  docM = insertDocumentShare({ projectId: Y, createdBy: M.id, expiresInMs: 3_600_000 });
  insertDocumentShare({ projectId: Y, createdBy: M.id, expiresInMs: -1000 });
  insertDocumentShare({ projectId: Y, createdBy: M.id, revoked: true });
  insertDocumentShare({ projectId: Y, createdBy: M.id, audience: 'members' });
  insertDocumentShare({ projectId: X, createdBy: M.id });
  // L (seeded by the flip) and O (sees all) are never at risk after seeding.
  sessionL = insertSessionShare(Y, L.id);
  docL = insertDocumentShare({ projectId: Y, createdBy: L.id });
  docO = insertDocumentShare({ projectId: Y, createdBy: O.id });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: User | null }).user = currentUser;
    next();
  });
  app.use('/api/project-visibility', createProjectVisibilityRouter({
    isPlatform: () => platform,
    putRateLimiter: (_req, _res, next) => next(),
  }));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err instanceof AppError ? err.statusCode : 500;
    res.status(status).json({ success: false, error: { code: err instanceof AppError ? err.code : 'INTERNAL' } });
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  delete process.env.WORKSPACES_ROOT;
  __resetProjectVisibilityServiceForTests();
  await new Promise((resolve) => server.close(resolve));
  closeConnection();
});

test('B-1823b: refused PUTs are audited (403, env lock, platform, stale plan) with ids only', async () => {
  const { json: { planHash } } = await call('GET', O);
  assert.equal((await call('PUT', A, { mode: 'members', planHash })).status, 403);
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
  try {
    assert.equal((await call('PUT', O, { mode: 'all' })).status, 409);
  } finally {
    delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  }
  platform = true;
  try {
    assert.equal((await call('PUT', O, { mode: 'members', planHash })).status, 409);
  } finally {
    platform = false;
  }
  assert.equal((await call('PUT', O, { mode: 'members', planHash: 'f'.repeat(64) })).status, 409);
  assert.equal((await call('PUT', O, { mode: 'nobody' })).status, 400, 'a malformed body is not a refusal row');

  const rows = refusedRows();
  assert.deepEqual(rows.map((row) => [row.user_id, row.metadata.reason, row.metadata.attemptedMode]), [
    [A.id, 'PROJECT_VISIBILITY_FORBIDDEN', 'members'],
    [O.id, 'PROJECT_VISIBILITY_LOCKED', 'all'],
    [O.id, 'PROJECT_VISIBILITY_PLATFORM', 'members'],
    [O.id, 'PROJECT_VISIBILITY_PLAN_STALE', 'members'],
  ]);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row.metadata).sort(), ['attemptedMode', 'reason']);
    assert.deepEqual([row.ip_address, row.user_agent], [null, null], 'no network identifiers');
  }
  assert.equal(getProjectVisibilityState().mode, 'all', 'nothing changed');
});

test('B-1827a: live public document links of a creator who loses the project are counted and bind planHash', async () => {
  const view = await call('GET', O);
  // sessionM + docM; L's links are at risk only without seeding (GET counts without seeding).
  assert.equal(view.json.impact.activeShareLinks, 4);
  const extra = insertDocumentShare({ projectId: Y, createdBy: M.id });
  const stale = await call('PUT', O, { mode: 'members', planHash: view.json.planHash });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'PROJECT_VISIBILITY_PLAN_STALE');
  getConnection().prepare('DELETE FROM document_shares WHERE id = ?').run(extra);
  assert.equal((await call('GET', O)).json.planHash, view.json.planHash, 'same data, same hash');
});

test('B-1827a: without revokeShareLinks public document links stay live and none are audited', async () => {
  const { json: { planHash } } = await call('GET', O);
  const switched = await call('PUT', O, { mode: 'members', planHash });
  assert.equal(switched.status, 200, JSON.stringify(switched.json));
  assert.equal(revokedAt('document_shares', docM), null, 'default false: the public document link stays live');
  assert.equal(revokedAt('session_shares', sessionM), null);
  const audit = getConnection().prepare(`SELECT metadata FROM audit_log
    WHERE action = 'project_visibility_mode_changed' ORDER BY id DESC LIMIT 1`).get() as { metadata: string };
  assert.deepEqual(JSON.parse(audit.metadata).revokedDocumentShareIds, []);
  assert.equal((await call('PUT', O, { mode: 'all' })).status, 200);
});

test('B-1827a+c: revokeShareLinks revokes M\'s public document link; seeded L keeps both own links', async () => {
  const { json: { planHash } } = await call('GET', O);
  const switched = await call('PUT', O, { mode: 'members', seedLaunchers: true, revokeShareLinks: true, planHash });
  assert.equal(switched.status, 200, JSON.stringify(switched.json));
  await tick();

  assert.ok(revokedAt('session_shares', sessionM), 'M session link revoked');
  assert.ok(revokedAt('document_shares', docM), 'M public document link revoked');
  assert.equal(revokedAt('session_shares', sessionL), null, 'seeded launcher keeps the session link');
  assert.equal(revokedAt('document_shares', docL), null, 'seeded launcher keeps the document link');
  assert.equal(revokedAt('document_shares', docO), null, 'owner link never at risk');

  const audit = getConnection().prepare(`SELECT metadata FROM audit_log
    WHERE action = 'project_visibility_mode_changed' ORDER BY id DESC LIMIT 1`).get() as { metadata: string };
  const metadata = JSON.parse(audit.metadata);
  assert.deepEqual(metadata.revokedShareLinkIds, [sessionM]);
  assert.deepEqual(metadata.revokedDocumentShareIds, [docM]);
  assert.deepEqual(metadata.seeded, [{ projectId: Y, userId: L.id }]);
});

test('B-1823a: under all a fenced run ends only when its user is inactive or its project is gone', async () => {
  assert.equal(getProjectVisibilityState().mode, 'members');
  const revoked: Record<string, string[]> = { mx: [], mz: [], lx: [] };
  const record = (key: string) => (reason: string) => revoked[key].push(reason);
  const mInX = armFencedRun({ projectId: X, userId: M.id, onRevoke: record('mx') });
  const mInZ = armFencedRun({ projectId: Z, userId: M.id, onRevoke: record('mz') });
  projectMembersDb.add(X, L.id, 'member', O.id);
  const lInX = armFencedRun({ projectId: X, userId: L.id, onRevoke: record('lx') });
  assert.ok(mInX && mInZ && lInX, 'admitted under members');

  assert.equal((await call('PUT', O, { mode: 'all' })).status, 200);
  // ADR-089: a membership change alone does not end the run.
  removeMember(X, L.id, O.id);
  await tick();
  assert.deepEqual(revoked.lx, [], 'L still reaches X under all');

  // Archiving is not deletion: under all the run continues (as isProjectVisibleToUser).
  getConnection().prepare('UPDATE projects SET isArchived = 1 WHERE project_id = ?').run(Z);
  rotateProjectStructure(Z);
  await tick();
  assert.deepEqual(revoked.mz, [], 'an archived project does not end the run under all');

  // The project is gone: its run ends.
  getConnection().prepare('DELETE FROM project_members WHERE project_id = ?').run(Z);
  getConnection().prepare('DELETE FROM projects WHERE project_id = ?').run(Z);
  rotateProjectStructure(Z);
  await tick();
  assert.deepEqual(revoked.mz, ['project_access_changed']);
  assert.deepEqual(revoked.mx, [], 'the run in X is untouched');

  // The user is no longer active: their remaining run ends.
  userDb.setStatus(M.id, 'disabled');
  await tick();
  assert.deepEqual(revoked.mx, ['project_access_changed']);
  assert.deepEqual(revoked.lx, [], 'another user is untouched');
});
