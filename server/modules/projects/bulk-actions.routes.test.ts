// FIRST import — HOME becomes a /var/tmp sandbox: transcripts live in its Claude tree (B-1596).
// eslint-disable-next-line import-x/order -- must evaluate before every other import
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import { closeConnection, closedSessionsDb, getConnection, initializeDatabase, participantsDb, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerRoutes } from '@/modules/providers/index.js';
import { AppError } from '@/shared/utils.js';

import projectRoutes from './projects.routes.js';

type TestUser = { id: number; role: string };

let currentUser: TestUser | null = null;
let server: Server;
let baseUrl = '';
let dbDir = '';
let workspaceRoot = '';
let owner: TestUser;
let stranger: TestUser;
let ownProjectId = '';
let otherProjectId = '';
let ownProjectPath = '';
let identityChecksRemaining: number | null = null;

function makeTestDirectory(prefix: string): string {
  return fs.mkdtempSync(path.join('/var/tmp', prefix));
}

function seed(): void {
  const ownPath = fs.mkdtempSync(path.join(workspaceRoot, 'own-'));
  ownProjectPath = ownPath;
  const otherPath = fs.mkdtempSync(path.join(workspaceRoot, 'other-'));
  ownProjectId = projectsDb.createProjectPath(ownPath, 'Own', owner.id).project?.project_id ?? '';
  otherProjectId = projectsDb.createProjectPath(otherPath, 'Other', stranger.id).project?.project_id ?? '';
  // ADR-201 A2: discovery never moves an existing row to another project, so a
  // fresh fixture starts from no row rather than re-pointing the previous one.
  getConnection().prepare("DELETE FROM sessions WHERE session_id IN ('bulk-owned-session', 'bulk-other-session')").run();
  sessionsDb.createSession('bulk-owned-session', 'claude', ownPath);
  sessionsDb.createSession('bulk-other-session', 'claude', otherPath);
  participantsDb.recordSpawn('bulk-owned-session', owner.id);
  participantsDb.recordSpawn('bulk-other-session', stranger.id);
}

async function call(pathname: string, body: unknown, user: TestUser): Promise<{ status: number; json: any }> {
  currentUser = user;
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

before(async () => {
  closeConnection();
  dbDir = makeTestDirectory('nassaj-bulk-db-');
  workspaceRoot = makeTestDirectory('nassaj-bulk-ws-');
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();
  owner = userDb.createUser('bulk-owner', 'hash', 'user') as TestUser;
  stranger = userDb.createUser('bulk-stranger', 'hash', 'user') as TestUser;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: TestUser | null }).user = currentUser;
    (req as unknown as { assertCurrentIdentity: () => boolean }).assertCurrentIdentity = () => {
      if (identityChecksRemaining === null) return true;
      if (identityChecksRemaining <= 0) return false;
      identityChecksRemaining -= 1;
      return true;
    };
    next();
  });
  app.use('/api/projects', projectRoutes);
  app.use('/api/providers', providerRoutes);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({
        success: false,
        error: {
          code: error.code,
          ...(error.details && typeof error.details === 'object' ? error.details : {}),
        },
      });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  identityChecksRemaining = null;
  seed();
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeConnection();
  delete process.env.DATABASE_PATH;
  fs.rmSync(dbDir, { recursive: true, force: true });
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

test('bulk actions authorize every selected id and hide inaccessible records', async () => {
  const response = await call('/api/providers/sessions/bulk', {
    action: 'archive', ids: ['bulk-owned-session', 'bulk-owned-session', 'bulk-other-session'],
  }, owner);
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.data.results.map((result: any) => result.id), ['bulk-owned-session', 'bulk-other-session']);
  assert.equal(response.json.data.results[0].success, true);
  assert.equal(response.json.data.results[1].error.code, 'SESSION_NOT_FOUND');
  assert.equal(Boolean(sessionsDb.getSessionById('bulk-owned-session')?.isArchived), true);
  assert.equal(Boolean(sessionsDb.getSessionById('bulk-other-session')?.isArchived), false);
});

test('bulk permanent deletion retains the stricter project-management guard', async () => {
  // ADR-241 D10: one typed phrase per project, read from the delete preview.
  currentUser = owner;
  const preview = await fetch(`${baseUrl}/api/projects/${ownProjectId}/delete-preview`).then((r) => r.json()) as any;
  const response = await call('/api/projects/bulk', {
    action: 'delete_permanently', ids: [ownProjectId, otherProjectId],
    confirms: { [ownProjectId]: preview.data.confirmPhrase },
  }, owner);
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.data.results.map((result: any) => result.success), [true, false]);
  assert.equal(response.json.data.results[1].error.code, 'PROJECT_NOT_FOUND');
  assert.equal(projectsDb.getProjectById(ownProjectId), null);
  assert.notEqual(projectsDb.getProjectById(otherProjectId), null);
});

test('bulk actions reject malformed input before any mutation', async () => {
  const response = await call('/api/providers/sessions/bulk', {
    action: 'archive', ids: Array.from({ length: 101 }, () => 'bulk-owned-session'),
  }, owner);
  assert.equal(response.status, 400);
  assert.equal(response.json.error.code, 'INVALID_BULK_IDS');
  assert.equal(Boolean(sessionsDb.getSessionById('bulk-owned-session')?.isArchived), false);
});

test('bulk close and reopen use the same session write entitlement', async () => {
  const closed = await call('/api/providers/sessions/bulk', {
    action: 'close', ids: ['bulk-owned-session'],
  }, owner);
  assert.equal(closed.status, 200);
  assert.equal(closed.json.data.results[0].result.closed, true);
  assert.notEqual(closedSessionsDb.getClosedSession('bulk-owned-session'), null);

  const reopened = await call('/api/providers/sessions/bulk', {
    action: 'reopen', ids: ['bulk-owned-session'],
  }, owner);
  assert.equal(reopened.status, 200);
  assert.equal(reopened.json.data.results[0].result.closed, false);
  assert.equal(closedSessionsDb.getClosedSession('bulk-owned-session'), null);
});

test('bulk fence reports outcome unknown after any earlier item effect', async () => {
  const secondId = `bulk-second-${Date.now()}`;
  sessionsDb.createSession(secondId, 'claude', ownProjectPath);
  participantsDb.recordSpawn(secondId, owner.id);
  identityChecksRemaining = 3;

  const response = await call('/api/providers/sessions/bulk', {
    action: 'close', ids: ['bulk-owned-session', secondId],
  }, owner);

  assert.equal(response.status, 409);
  assert.equal(response.json.error.code, 'identity_changed');
  assert.equal(response.json.error.notStarted, false);
  assert.equal(response.json.error.effectState, 'outcome_unknown');
  assert.notEqual(closedSessionsDb.getClosedSession('bulk-owned-session'), null);
  assert.equal(closedSessionsDb.getClosedSession(secondId), null);
});

test('bulk remembers transcript unlink when row settlement fails before the next item', async (context) => {
  const firstId = `bulk-unlink-${Date.now()}`;
  const secondId = `${firstId}-next`;
  // B-1596: a removable transcript sits in a provider tree, named and headed for its session.
  const transcript = path.join(SANDBOX_HOME, '.claude', 'projects', '-bulk', `${firstId}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', sessionId: firstId })}\n`);
  sessionsDb.createSession(firstId, 'claude', ownProjectPath, undefined, undefined, undefined, transcript);
  sessionsDb.createSession(secondId, 'claude', ownProjectPath);
  participantsDb.recordSpawn(firstId, owner.id);
  participantsDb.recordSpawn(secondId, owner.id);
  const deleteSessionById = sessionsDb.deleteSessionById.bind(sessionsDb);
  context.mock.method(sessionsDb, 'deleteSessionById', (sessionId: string, deletion: Parameters<typeof deleteSessionById>[1]) => {
    if (sessionId === firstId) {
      identityChecksRemaining = 0;
      throw new Error('synthetic database settlement failure');
    }
    return deleteSessionById(sessionId, deletion);
  });

  const response = await call('/api/providers/sessions/bulk', {
    action: 'delete_permanently', ids: [firstId, secondId], confirm: 'delete 2 conversations',
  }, owner);

  assert.equal(response.status, 409);
  assert.equal(response.json.error.code, 'identity_changed');
  assert.equal(response.json.error.notStarted, false);
  assert.equal(response.json.error.effectState, 'outcome_unknown');
  assert.equal(fs.existsSync(transcript), false);
  assert.notEqual(sessionsDb.getSessionById(firstId), null);
  assert.notEqual(sessionsDb.getSessionById(secondId), null);
});

test('B-1596 M1: a retryable transcript failure fails only that item and keeps its row', async (context) => {
  const firstId = `bulk-retry-${Date.now()}`;
  const secondId = `${firstId}-next`;
  const transcript = path.join(SANDBOX_HOME, '.claude', 'projects', '-bulk-retry', `${firstId}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', sessionId: firstId })}\n`);
  sessionsDb.createSession(firstId, 'claude', ownProjectPath, undefined, undefined, undefined, transcript);
  sessionsDb.createSession(secondId, 'claude', ownProjectPath);
  participantsDb.recordSpawn(firstId, owner.id);
  participantsDb.recordSpawn(secondId, owner.id);
  const open = fs.promises.open.bind(fs.promises);
  context.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
    if (args[0] === transcript) throw Object.assign(new Error('synthetic EIO'), { code: 'EIO' });
    return open(...args);
  });

  const response = await call('/api/providers/sessions/bulk', {
    action: 'delete_permanently', ids: [firstId, secondId], confirm: 'delete 2 conversations',
  }, owner);

  assert.equal(response.status, 200);
  const [first, second] = response.json.data.results;
  assert.deepEqual([first.success, first.error?.code], [false, 'TRANSCRIPT_REMOVAL_RETRY']);
  assert.equal(second.success, true);
  assert.notEqual(sessionsDb.getSessionById(firstId), null, 'the failed item keeps its row for a retry');
  assert.equal(fs.existsSync(transcript), true);
  assert.equal(sessionsDb.getSessionById(secondId), null);
});
