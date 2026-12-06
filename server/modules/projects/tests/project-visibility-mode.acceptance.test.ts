/* eslint-disable boundaries/dependencies, boundaries/no-unknown -- acceptance test wires the real composition seams. */
/**
 * T-2123 / ADR-233 acceptance, in the owner's terms, on a real SQLite database:
 * the platform owner switches project visibility between 'all' (ADR-089) and
 * 'members' (ADR-172) from Settings, and every live object a member holds in a
 * project they lose is closed at the flip.
 *
 * Cast: owner O, admin A, member M (added to X, not Y), launcher L (spawned a
 * session in Y, member of nothing).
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
  invalidateProjectFormsCache,
  projectMembersDb,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { onProjectAccessLost } from '@/modules/projects/services/project-access-events.js';
import { addMember, removeMember } from '@/modules/projects/services/project-visibility-management.service.js';
import {
  __resetProjectVisibilityServiceForTests,
  getProjectVisibilityState,
  loadProjectVisibilityMode,
} from '@/modules/projects/services/project-visibility.service.js';
import { createProjectVisibilityRouter } from '@/modules/projects/project-visibility.routes.js';
import { isSessionAccessibleByUser } from '@/modules/providers/services/session-access.js';
import { wireAgyAcpLifecycle } from '@/modules/providers/list/antigravity/agy-acp-lifecycle.js';
import {
  handleProjectAccessLost,
  isWorkspacePathStillAllowed,
  sweepLiveAccessForVisibilityMode,
} from '@/modules/websocket/services/project-membership-revocation.service.js';
import { presenceRunStarted, presenceRunStopped } from '@/modules/websocket/services/presence.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import {
  __registerShellSessionForTests,
} from '@/modules/websocket/services/shell-websocket.service.js';
import { addSessionMirror, countLiveMirrors } from '@/modules/websocket/services/websocket-writer.service.js';
import {
  __registerStandaloneTerminalForTests,
  attachStandaloneTerminalSocket,
  resetStandaloneTerminalsForTest,
  writeStandaloneTerminalInput,
} from '@/services/standalone-terminals/standalone-terminal-registry.js';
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
let xPath = '';
let yPath = '';
let loosePath = '';
const SESSION_Y_CHAT = 't2123-y-chat';
const SESSION_Y_SSE = 't2123-y-sse';
const SESSION_Y_LAUNCH = 't2123-y-launch';
const SESSION_LOOSE = 't2123-loose';
const aborted: Array<[string, number]> = [];
const agyKilled: Array<{ userId: number; cwd: string }> = [];
const pooledAgy = new Set<{ userId: number; cwd: string }>();
const unsubscribes: Array<() => void> = [];

function fakeSocket(userId: number) {
  const received: string[] = [];
  return {
    readyState: 1, userId, received,
    send(data: string) { received.push(data); },
    close() {},
    once() {},
  };
}

function framesOf(socket: ReturnType<typeof fakeSocket>, type: string): Array<Record<string, any>> {
  return socket.received.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === type);
}

async function call(method: string, user: User | null, body?: unknown) {
  currentUser = user;
  const response = await fetch(`${baseUrl}/api/project-visibility`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
}

const listsOf = (user: User) => projectsDb.getVisibleProjectPaths(user.id);

let shareSeq = 0;
/** One session_shares row (ADR-205 live by default); returns its id. */
function insertShare(input: {
  sessionId: string; projectId: string; createdBy: number;
  expiresInMs?: number; revoked?: boolean; mode?: 'live' | 'snapshot';
}): string {
  shareSeq += 1;
  const id = `t2123-share-${shareSeq}`;
  const now = Date.now();
  getConnection().prepare(`INSERT INTO session_shares (id, session_id, project_id, owner_user_id, token_hash,
    created_by, created_at, expires_at, revoked_at, snapshot_sha256, up_to_message_id, message_count,
    redaction_counts, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', 0, '{}', ?)`).run(
    id, input.sessionId, input.projectId, input.createdBy, `hash-${id}`, input.createdBy,
    new Date(now).toISOString(), new Date(now + (input.expiresInMs ?? 3_600_000)).toISOString(),
    input.revoked ? new Date(now).toISOString() : null, input.mode ?? 'live',
  );
  return id;
}

const shareRevoked = (id: string) => (getConnection()
  .prepare('SELECT revoked_at FROM session_shares WHERE id = ?').get(id) as { revoked_at: string | null }).revoked_at !== null;

const fakePty = (calls: string[], tag: string) => ({
  kill: () => calls.push(`kill:${tag}`), write: () => calls.push(`write:${tag}`), resize: () => undefined,
});

let atRiskShare = '';
const tick = () => new Promise((resolve) => setImmediate(resolve));

before(async () => {
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  __resetProjectVisibilityServiceForTests();
  closeConnection();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't2123-visibility-'));
  process.env.WORKSPACES_ROOT = root;
  process.env.DATABASE_PATH = path.join(root, 'db.sqlite');
  await initializeDatabase();
  loadProjectVisibilityMode();

  O = userDb.createUser('v_owner', 'hash', 'owner') as User;
  A = userDb.createUser('v_admin', 'hash', 'admin') as User;
  M = userDb.createUser('v_member', 'hash', 'user') as User;
  L = userDb.createUser('v_launcher', 'hash', 'user') as User;

  xPath = fs.mkdtempSync(path.join(root, 'proj-x-'));
  yPath = fs.mkdtempSync(path.join(root, 'proj-y-'));
  loosePath = fs.mkdtempSync(path.join(root, 'loose-'));
  X = projectsDb.createProjectPath(xPath, 'X', O.id).project!.project_id;
  Y = projectsDb.createProjectPath(yPath, 'Y', O.id).project!.project_id;
  projectMembersDb.add(X, M.id, 'member', O.id);
  for (const id of [SESSION_Y_CHAT, SESSION_Y_SSE, SESSION_Y_LAUNCH]) sessionsDb.createSession(id, 'claude', yPath, id);
  sessionsDb.createSession(SESSION_LOOSE, 'claude', loosePath, 'loose');
  // createSession registers its path; the loose session must stay outside any project.
  getConnection().prepare('DELETE FROM projects WHERE project_path = ?').run(loosePath);
  invalidateProjectFormsCache();
  // Share links by M: one at risk (Y), one safe (X), plus expired and revoked ones in Y that never count.
  atRiskShare = insertShare({ sessionId: SESSION_Y_CHAT, projectId: Y, createdBy: M.id });
  insertShare({ sessionId: SESSION_Y_CHAT, projectId: X, createdBy: M.id, mode: 'snapshot' });
  insertShare({ sessionId: SESSION_Y_CHAT, projectId: Y, createdBy: M.id, expiresInMs: -1000 });
  insertShare({ sessionId: SESSION_Y_CHAT, projectId: Y, createdBy: M.id, revoked: true });
  getConnection()
    .prepare("INSERT INTO session_participants (session_id, user_id, attribution) VALUES (?, ?, 'spawn')")
    .run(SESSION_Y_LAUNCH, L.id);

  // Production wiring (server/index.js) with the provider boundaries mocked.
  unsubscribes.push(onProjectAccessLost((event) => handleProjectAccessLost(event, {
    abortTurn: (sessionId, userId) => { aborted.push([sessionId, userId]); },
  })));
  unsubscribes.push(wireAgyAcpLifecycle({
    onProjectAccessLost,
    canUseWorkspacePath: isWorkspacePathStillAllowed,
    killPooledWhere: (shouldKill: (entry: { userId: number; cwd: string }) => boolean) => {
      let killed = 0;
      for (const entry of [...pooledAgy]) {
        if (!shouldKill(entry)) continue;
        pooledAgy.delete(entry);
        agyKilled.push(entry);
        killed += 1;
      }
      return killed;
    },
  }));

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
  app.use('/limited', createProjectVisibilityRouter({ isPlatform: () => true }));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err instanceof AppError ? err.statusCode : 500;
    res.status(status).json({ success: false, error: { code: err instanceof AppError ? err.code : 'INTERNAL' } });
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  for (const unsubscribe of unsubscribes) unsubscribe();
  connectedClients.clear();
  resetStandaloneTerminalsForTest();
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  delete process.env.WORKSPACES_ROOT;
  __resetProjectVisibilityServiceForTests();
  await new Promise((resolve) => server.close(resolve));
  closeConnection();
});

test('(1) mode all: a member lists every project; GET shapes per role', async () => {
  assert.deepEqual(listsOf(M).sort(), [xPath, yPath].sort());
  const ownerView = await call('GET', O);
  assert.equal(ownerView.status, 200);
  assert.equal(ownerView.json.mode, 'all');
  assert.equal(ownerView.json.source, 'default');
  assert.equal(ownerView.json.locked, false);
  assert.equal(ownerView.json.platform, false);
  assert.equal(ownerView.json.canChange, true);
  assert.match(ownerView.json.planHash, /^[a-f0-9]{64}$/);
  assert.equal(ownerView.json.envInvalid, undefined);
  // L launched in Y with no membership: zero projects before seeding, some after.
  assert.deepEqual(ownerView.json.impact, {
    membersWithZeroProjects: 1,
    membersWithZeroProjectsAfterSeed: 0,
    launchersToSeed: 1,
    projectsWithoutMembers: 0,
    activeShareLinks: 1,
    // M loses Y, L loses X (and Y unless seeded): two distinct people either way.
    membersLosingAccess: 2,
    membersLosingAccessAfterSeed: 2,
  });

  const adminView = await call('GET', A);
  assert.equal(adminView.json.canChange, false);
  assert.equal(adminView.json.impact, undefined, 'impact is for the owner only');
  assert.equal(adminView.json.planHash, undefined);

  const memberView = await call('GET', M);
  assert.deepEqual(memberView.json, { mode: 'all' });
});

test('(4) refusals: admin/member 403, env lock 409, platform 409, stale plan 409, bad body 400', async () => {
  const { json: { planHash } } = await call('GET', O);
  assert.equal((await call('PUT', A, { mode: 'members', planHash })).status, 403);
  assert.equal((await call('PUT', M, { mode: 'members', planHash })).status, 403);
  assert.equal((await call('PUT', O, { mode: 'nobody' })).status, 400);
  assert.equal((await call('PUT', O, { mode: 'members' })).status, 400, 'planHash is required');
  assert.equal((await call('PUT', O, { mode: 'all', seedLaunchers: true })).status, 400, 'seeding needs members');
  assert.equal((await call('PUT', O, { mode: 'all', revokeShareLinks: true })).status, 400, 'revoking needs members');
  assert.equal((await call('PUT', O, { mode: 'members', planHash, revokeShareLinks: 'yes' })).status, 400);

  // A new at-risk share link changes the plan: the reviewed hash is stale.
  const extra = insertShare({ sessionId: SESSION_Y_SSE, projectId: Y, createdBy: L.id });
  const staleByShare = await call('PUT', O, { mode: 'members', planHash });
  assert.equal(staleByShare.status, 409);
  assert.equal(staleByShare.json.error.code, 'PROJECT_VISIBILITY_PLAN_STALE');
  getConnection().prepare('DELETE FROM session_shares WHERE id = ?').run(extra);
  assert.equal((await call('GET', O)).json.planHash, planHash, 'same data, same hash');

  process.env.PROJECT_MEMBERSHIP_ENFORCE = '0';
  try {
    const locked = await call('PUT', O, { mode: 'members', planHash });
    assert.equal(locked.status, 409);
    assert.equal(locked.json.error.code, 'PROJECT_VISIBILITY_LOCKED');
    assert.equal((await call('GET', O)).json.locked, true);
    assert.equal((await call('GET', O)).json.source, 'env');
    assert.equal((await call('GET', O)).json.envInvalid, undefined, 'a recognized token');
    process.env.PROJECT_MEMBERSHIP_ENFORCE = 'maybe';
    const invalidEnv = await call('GET', O);
    assert.deepEqual([invalidEnv.json.envInvalid, invalidEnv.json.locked], [true, true]);
  } finally {
    delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  }

  platform = true;
  try {
    const refused = await call('PUT', O, { mode: 'members', planHash });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.code, 'PROJECT_VISIBILITY_PLATFORM');
  } finally {
    platform = false;
  }

  const stale = await call('PUT', O, { mode: 'members', planHash: 'f'.repeat(64) });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'PROJECT_VISIBILITY_PLAN_STALE');

  assert.equal((await call('PUT', O, { mode: 'all' })).status, 200, 'same mode is a no-op');
  assert.equal(getProjectVisibilityState().mode, 'all');
});

test('PUT is rate limited to 10 per minute per caller', async () => {
  currentUser = M;
  const statuses: number[] = [];
  for (let i = 0; i < 11; i += 1) {
    statuses.push((await fetch(`${baseUrl}/limited`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'all' }),
    })).status);
  }
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(403));
  assert.equal(statuses[10], 429);
});

test('(2)+(6) owner switches to members: M loses Y live, launcher L is seeded into Y', async () => {
  const socketM = fakeSocket(M.id);
  const socketO = fakeSocket(O.id);
  connectedClients.add(socketM as any);
  connectedClients.add(socketO as any);
  addSessionMirror(SESSION_Y_CHAT, socketM as any);
  addSessionMirror(SESSION_LOOSE, socketM as any);
  addSessionMirror(SESSION_Y_CHAT, socketO as any);

  const shellCalls: string[] = [];
  const shellEntry = (tag: string, cwd: string, projectId: string | null) => ({
    pty: { kill: () => shellCalls.push(`kill:${tag}`) },
    ws: { close: (code: number) => shellCalls.push(`close:${tag}:${code}`) },
    buffer: [], timeoutId: null, projectPath: cwd, projectId, sessionId: null,
    writerLease: { release: () => shellCalls.push(`release:${tag}`) },
  });
  __registerShellSessionForTests(`${M.id}_${yPath}_default`, shellEntry('m-y', yPath, Y) as any);
  __registerShellSessionForTests(`${M.id}_${xPath}_default`, shellEntry('m-x', xPath, X) as any);
  __registerShellSessionForTests(`${M.id}_/etc_default`, shellEntry('m-outside', '/etc', null) as any);
  __registerShellSessionForTests(`${O.id}_${yPath}_default`, shellEntry('o-y', yPath, Y) as any);

  presenceRunStarted({ userId: M.id, sessionId: SESSION_Y_CHAT, projectPath: yPath, provider: 'claude' });
  presenceRunStarted({ userId: M.id, sessionId: SESSION_Y_SSE, projectPath: yPath, provider: 'claude' });
  presenceRunStarted({ userId: O.id, sessionId: SESSION_Y_LAUNCH, projectPath: yPath, provider: 'claude' });
  const mInY = { userId: M.id, cwd: `${yPath}/src` };
  const mInX = { userId: M.id, cwd: xPath };
  const oInY = { userId: O.id, cwd: yPath };
  pooledAgy.add(mInY).add(mInX).add(oInY);
  const terminalCalls: string[] = [];
  const lease = { release: () => terminalCalls.push('release') };
  const mTerminalY = __registerStandaloneTerminalForTests({ userId: M.id, cwd: yPath, pty: fakePty(terminalCalls, 'm-y'), writerLease: lease });
  const mTerminalX = __registerStandaloneTerminalForTests({ userId: M.id, cwd: xPath, pty: fakePty(terminalCalls, 'm-x'), writerLease: lease });
  __registerStandaloneTerminalForTests({ userId: O.id, cwd: yPath, pty: fakePty(terminalCalls, 'o-y'), writerLease: lease });

  const { json: { planHash } } = await call('GET', O);
  const switched = await call('PUT', O, { mode: 'members', seedLaunchers: true, revokeShareLinks: true, planHash });
  assert.equal(switched.status, 200, JSON.stringify(switched.json));
  assert.equal(switched.json.mode, 'members');
  assert.equal(switched.json.source, 'setting');
  await tick();

  // M lists only X; reading Y is refused (404 at every gate that reads it).
  assert.deepEqual(listsOf(M), [xPath]);
  assert.equal(projectsDb.isProjectVisibleToUser(Y, M.id), false);
  assert.equal(isSessionAccessibleByUser(SESSION_Y_CHAT, yPath, M.id, 'read'), false);
  assert.deepEqual(listsOf(O).sort(), [xPath, yPath].sort(), 'owner unaffected');

  // Live objects closed for M only.
  assert.deepEqual(shellCalls.filter((c) => c.startsWith('close')).sort(),
    ['close:m-outside:4404', 'close:m-y:4404']);
  assert.deepEqual(aborted.sort(), [[SESSION_Y_CHAT, M.id], [SESSION_Y_SSE, M.id]].sort());
  assert.equal(countLiveMirrors(SESSION_LOOSE), 0, 'non-project session mirror M cannot read is removed');
  assert.equal(countLiveMirrors(SESSION_Y_CHAT), 1, 'owner mirror kept');
  assert.deepEqual(agyKilled, [mInY]);

  // Standalone terminals: M's terminal in Y is killed; X and the owner's survive.
  assert.deepEqual(terminalCalls.filter((c) => c.startsWith('kill')), ['kill:m-y']);
  assert.equal(attachStandaloneTerminalSocket(M.id, mTerminalY, {} as any), null, 'attach refused afterwards');
  assert.ok(attachStandaloneTerminalSocket(M.id, mTerminalX, {} as any), 'a terminal in X still attaches');
  // A terminal that escaped the sweep (registered after it) is refused on attach and write.
  const late = __registerStandaloneTerminalForTests({ userId: M.id, cwd: yPath, pty: fakePty(terminalCalls, 'late'), writerLease: lease });
  assert.equal(attachStandaloneTerminalSocket(M.id, late, {} as any), null);
  assert.deepEqual(writeStandaloneTerminalInput(M.id, late, 'ls\n'), { outcome: 'gone' });
  assert.ok(!terminalCalls.includes('write:late'));
  resetStandaloneTerminalsForTest();

  // Share links: M's live link in Y is revoked; the X link stays.
  assert.equal(shareRevoked(atRiskShare), true);

  // Exactly one frame for M, none per project.
  const frames = framesOf(socketM, 'project_visibility_changed');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].mode, 'members');
  assert.ok(frames[0].revokedProjectIds.includes(Y));
  assert.ok(!frames[0].revokedProjectIds.includes(X));
  assert.equal(framesOf(socketM, 'project_membership_revoked').length, 0);
  assert.deepEqual(framesOf(socketO, 'project_visibility_changed')[0].revokedProjectIds, []);

  // (6) seeding: L keeps Y, recorded as added by O.
  assert.ok(listsOf(L).includes(yPath));
  const seeded = getConnection()
    .prepare('SELECT added_by, role FROM project_members WHERE project_id = ? AND user_id = ?')
    .get(Y, L.id) as { added_by: number; role: string };
  assert.equal(seeded.added_by, O.id);
  assert.equal(seeded.role, 'member');

  const audit = getConnection()
    .prepare(`SELECT action, user_id, metadata FROM audit_log WHERE action LIKE 'project_visibility_%'
      AND action <> 'project_visibility_change_refused' ORDER BY id`)
    .all() as Array<{ action: string; user_id: number; metadata: string }>;
  assert.deepEqual(audit.map((row) => row.action),
    ['project_visibility_mode_changed', 'project_visibility_sweep_completed']);
  const changed = JSON.parse(audit[0].metadata);
  assert.equal(changed.from, 'all');
  assert.equal(changed.to, 'members');
  assert.equal(changed.seededCount, 1);
  assert.deepEqual(changed.seeded, [{ projectId: Y, userId: L.id }]);
  assert.deepEqual(changed.revokedShareLinkIds, [atRiskShare]);
  assert.equal(changed.planHash, planHash);
  assert.equal(audit[0].user_id, O.id);
  const sweep = JSON.parse(audit[1].metadata);
  assert.equal(sweep.shellsEnded, 2);
  assert.equal(sweep.turnStopRequests, 2);
  assert.equal(sweep.standaloneTerminalsEnded, 1);
  assert.equal(sweep.agyKilled, 1);
  assert.equal(sweep.stageFailures, 0);

  presenceRunStopped({ userId: O.id, sessionId: SESSION_Y_LAUNCH });
  connectedClients.clear();
});

test('(5) the mode survives a reload; an unreadable setting fails closed to members', () => {
  __resetProjectVisibilityServiceForTests();
  assert.equal(loadProjectVisibilityMode().mode, 'members');
  assert.equal(getProjectVisibilityState().source, 'setting');

  const failed = loadProjectVisibilityMode({ readStoredMode: () => { throw new Error('disk gone'); } });
  assert.deepEqual([failed.mode, failed.source], ['members', 'fallback']);

  getConnection().prepare("UPDATE app_config SET value = 'everyone' WHERE key = 'project_visibility.mode'").run();
  const invalid = loadProjectVisibilityMode();
  assert.deepEqual([invalid.mode, invalid.source], ['members', 'fallback']);
  getConnection().prepare("UPDATE app_config SET value = 'members' WHERE key = 'project_visibility.mode'").run();
  assert.equal(loadProjectVisibilityMode().source, 'setting');
});

test('(5b) from fallback the owner saves members again: the setting is repaired and audited', async () => {
  getConnection().prepare("UPDATE app_config SET value = 'garbage' WHERE key = 'project_visibility.mode'").run();
  assert.equal(loadProjectVisibilityMode().source, 'fallback');
  const view = await call('GET', O);
  assert.deepEqual([view.json.mode, view.json.source], ['members', 'fallback']);
  assert.match(view.json.planHash, /^[a-f0-9]{64}$/);
  const auditBefore = getConnection()
    .prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'project_visibility_mode_changed'").get() as { n: number };

  // qa LOW-b: seeding always needs the reviewed plan, even when repairing.
  const unplanned = await call('PUT', O, { mode: 'members', seedLaunchers: true });
  assert.equal(unplanned.status, 400);
  assert.equal(getProjectVisibilityState().source, 'fallback', 'a refused repair writes nothing');

  // Repair without seeding needs no plan: a stale hash is accepted and ignored.
  const repaired = await call('PUT', O, { mode: 'members', planHash: 'f'.repeat(64), seedLaunchers: false });
  assert.equal(repaired.status, 200, JSON.stringify(repaired.json));
  assert.deepEqual([repaired.json.mode, repaired.json.source], ['members', 'setting']);
  const stored = getConnection()
    .prepare("SELECT value FROM app_config WHERE key = 'project_visibility.mode'").get() as { value: string };
  assert.equal(stored.value, 'members');
  const auditAfter = getConnection()
    .prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'project_visibility_mode_changed'").get() as { n: number };
  assert.equal(auditAfter.n, auditBefore.n + 1);

  // members -> members outside a repair: plain no-op, but seeding/revoking is a 400.
  const fresh = (await call('GET', O)).json;
  assert.equal((await call('PUT', O, { mode: 'members' })).status, 200);
  assert.equal((await call('PUT', O, { mode: 'members', seedLaunchers: true, planHash: view.json.planHash })).status, 400);
  assert.equal((await call('PUT', O, { mode: 'members', revokeShareLinks: true, planHash: view.json.planHash })).status, 400);
  assert.equal(fresh.source, 'setting');
});

test('member removal under members ends the removed member\'s standalone terminals in that project', async () => {
  const calls: string[] = [];
  const lease = { release: () => calls.push('release') };
  __registerStandaloneTerminalForTests({ userId: M.id, cwd: xPath, pty: fakePty(calls, 'm-x'), writerLease: lease });
  removeMember(X, M.id, O.id);
  await tick();
  assert.deepEqual(calls.filter((c) => c.startsWith('kill')), ['kill:m-x']);
  addMember(X, M.id, 'member', O.id);
  resetStandaloneTerminalsForTest();
});

test('qa MEDIUM-3: a throwing sweep stage does not stop the later stages', async () => {
  assert.equal(getProjectVisibilityState().mode, 'members');
  const calls: string[] = [];
  __registerShellSessionForTests(`${M.id}_${yPath}_late`, {
    pty: { kill: () => calls.push('kill') }, ws: { close: () => calls.push('close') }, buffer: [], timeoutId: null,
    projectPath: yPath, projectId: Y, sessionId: null, writerLease: { release: () => calls.push('release') },
  } as any);
  const socketM = fakeSocket(M.id);
  const anonymous = fakeSocket(null as unknown as number);
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  let counts;
  try {
    counts = sweepLiveAccessForVisibilityMode('members', {
      listMirrorSubscriptions: () => { throw new Error('mirror registry broken'); },
      abortTurn: () => undefined,
      clients: [socketM, anonymous] as any,
    });
  } finally {
    console.error = original;
  }
  assert.equal(counts.stageFailures, 1);
  assert.equal(counts.shellsEnded, 1, 'shells still ended after the mirror stage threw');
  assert.deepEqual(calls.sort(), ['close', 'kill', 'release']);
  assert.equal(framesOf(socketM, 'project_visibility_changed').length, 1, 'notify still ran');
  assert.equal(anonymous.received.length, 0, 'a socket without a user gets no frame');
  assert.equal(errors.length, 1, 'the failing stage is logged');
});

test('(3) owner switches back to all: M lists Y again and fences armed under members keep running', async () => {
  const revoked: string[] = [];
  const run = armFencedRun({ projectId: X, userId: M.id, onRevoke: (reason) => revoked.push(reason) });
  assert.ok(run, 'run admitted under members');
  const socketM = fakeSocket(M.id);
  connectedClients.add(socketM as any);
  const abortedBefore = aborted.length;

  const back = await call('PUT', O, { mode: 'all' });
  assert.equal(back.status, 200);
  assert.equal(back.json.mode, 'all');
  assert.ok(listsOf(M).includes(yPath));
  assert.deepEqual(framesOf(socketM, 'project_visibility_changed').map((f) => f.revokedProjectIds), [[]]);
  assert.equal(aborted.length, abortedBefore, 'B→A revokes nothing');

  // Removing M from X under 'all' must not kill the run fenced under 'members'.
  removeMember(X, M.id, O.id);
  await tick();
  assert.deepEqual(revoked, [], 'ADR-089: M still sees X, the fenced run continues');
  addMember(X, M.id, 'member', O.id);
  connectedClients.clear();
});

test('switching to members WITHOUT revokeShareLinks keeps at-risk links and audits none revoked', async () => {
  assert.equal(getProjectVisibilityState().mode, 'all');
  const kept = insertShare({ sessionId: SESSION_Y_SSE, projectId: Y, createdBy: M.id });
  const view = await call('GET', O);
  assert.equal(view.json.impact.activeShareLinks, 1);
  const switched = await call('PUT', O, { mode: 'members', planHash: view.json.planHash });
  assert.equal(switched.status, 200, JSON.stringify(switched.json));
  assert.equal(shareRevoked(kept), false, 'default is false: links are not revoked');
  const last = getConnection().prepare(`SELECT metadata FROM audit_log
    WHERE action = 'project_visibility_mode_changed' ORDER BY id DESC LIMIT 1`).get() as { metadata: string };
  const metadata = JSON.parse(last.metadata);
  assert.deepEqual([metadata.revokedShareLinkIds, metadata.seeded], [[], []]);
  assert.equal((await call('PUT', O, { mode: 'all' })).status, 200);
});
