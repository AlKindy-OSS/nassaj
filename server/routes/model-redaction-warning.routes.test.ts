/**
 * model-redaction-warning.routes.test (T-1801 M5, ADR-236): the session header
 * warning for any signed-in user and the owner view's 24 h event counts and
 * harness coverage. Real database, sandbox HOME (no Claude hook installed there).
 * qa round 1: the provider comes from the server's session record, a session the
 * user cannot read is a 404, and the endpoint writes nothing (the audit moved to
 * run start, session-warning.test.ts).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, afterEach, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import { closeConnection, getConnection, initializeDatabase, userDb } from '@/modules/database/index.js';
import { defaultRedactionDir } from '@/services/model-redaction/host-fingerprint-set.js';
import { resetModelRedactionRuntimeForTests } from '@/services/model-redaction/known-value-runtime.js';
import { recordClaudeHookDrift, resetClaudeHookDriftForTests } from '@/services/model-redaction/claude-hook-drift.js';
import { AppError } from '@/shared/utils.js';

import modelRedactionRoutes from './model-redaction.js';
import { createModelRedactionWarningRouter } from './model-redaction-warning.js';

type TestUser = { id: number; role: string; authenticationKind?: string };
type Json = Record<string, any>;

let currentUser: TestUser | null = null;
let server: Server;
let baseUrl = '';
let dbDir = '';
let sandboxHome = '';
let originalHome: string | undefined;
let owner: TestUser;
let member: TestUser;

async function call(method: string, url: string, user: TestUser | null, body?: unknown) {
  currentUser = user;
  const response = await fetch(`${baseUrl}${url}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Json };
}

/** Session records the fake lookup knows: id → provider and readers. */
const sessions = new Map<string, { provider: string; readers: number[] }>();
/** The guards the (fake) server core lacks (fleet lag). */
let coreMissing: string[] = [];

const warning = (user: TestUser | null, query: string) => call('GET', `/api/model-redaction-warning?${query}`, user);

const auditRows = () => getConnection()
  .prepare("SELECT user_id, metadata FROM audit_log WHERE action = 'model_redaction_session_warning' ORDER BY id")
  .all() as { user_id: number; metadata: string }[];

/** Provisions the host set the way the owner's first save does. */
const provision = () => call('PUT', '/api/model-redaction', owner, { enabled: true });

before(async () => {
  closeConnection();
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-warn-db-'));
  sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-warn-home-'));
  originalHome = process.env.HOME;
  process.env.HOME = sandboxHome;
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();
  const make = (name: string, role: 'owner' | 'user'): TestUser => {
    const created = userDb.createUser(name, 'hash', 'user') as { id: number };
    if (role !== 'user') userDb.setRole(created.id, role);
    return { id: created.id, role, authenticationKind: 'session' };
  };
  owner = make('mrw_owner', 'owner');
  member = make('mrw_member', 'user');

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (!currentUser) {
      res.status(401).json({ error: 'auth' });
      return;
    }
    (req as unknown as { user: TestUser }).user = currentUser;
    next();
  });
  app.use('/api/model-redaction', modelRedactionRoutes);
  app.use('/api/model-redaction-warning', createModelRedactionWarningRouter({
    coreGuardsMissing: () => coreMissing,
    lookupSession: (sessionId, userId) => {
      const record = sessions.get(sessionId);
      if (!record) return null;
      return record.readers.includes(userId) ? { provider: record.provider } : 'forbidden';
    },
  }));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: 'internal' });
  });
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  getConnection().prepare("DELETE FROM app_config WHERE key LIKE 'model_redaction.%'").run();
  getConnection().prepare("DELETE FROM audit_log WHERE action LIKE 'model_redaction_%'").run();
  fs.rmSync(path.join(sandboxHome, '.config'), { recursive: true, force: true });
  resetModelRedactionRuntimeForTests();
  sessions.clear();
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetModelRedactionRuntimeForTests();
  closeConnection();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  fs.rmSync(dbDir, { recursive: true, force: true });
  fs.rmSync(sandboxHome, { recursive: true, force: true });
});

test('an unprovisioned node warns, and the endpoint writes no audit row', async () => {
  sessions.set('s-1', { provider: 'claude', readers: [member.id] });
  const first = await warning(member, 'sessionId=s-1');
  assert.equal(first.status, 200);
  assert.deepEqual(first.json.warnings, ['unprovisioned']);
  assert.equal(auditRows().length, 0);
});

test('the provider comes from the session record, not from the client', async () => {
  await provision();
  sessions.set('s-2', { provider: 'codex', readers: [member.id] });
  sessions.set('s-3', { provider: 'claude', readers: [member.id] });
  assert.deepEqual((await warning(member, 'provider=dsh&sessionId=s-2')).json.warnings, ['harness_unenforced']);
  assert.deepEqual((await warning(member, 'provider=dsh&sessionId=s-3')).json.warnings, ['claude_hook_inactive'],
    'no hook installed in the sandbox HOME');
  assert.deepEqual((await warning(member, 'provider=antigravity')).json.warnings, ['harness_unenforced']);
  assert.deepEqual((await warning(member, 'provider=dsh')).json.warnings, []);
});

test('R2-1: each member sees their own Claude hook state', async () => {
  await provision();
  const at = new Date().toISOString();
  recordClaudeHookDrift(owner.id, { state: 'drift', problems: ['bundle_missing'], checkedAt: at });
  recordClaudeHookDrift(member.id, { state: 'ok', problems: [], checkedAt: at });
  try {
    const mine = await warning(member, 'provider=claude');
    assert.deepEqual(mine.json.warnings, []);
    assert.equal(mine.json.coverage, 'enforced');
    assert.deepEqual((await warning(owner, 'provider=claude')).json.warnings, ['claude_hook_inactive']);
  } finally {
    resetClaudeHookDriftForTests();
  }
});

test('a session the user cannot read is a 404', async () => {
  sessions.set('s-4', { provider: 'claude', readers: [owner.id] });
  assert.equal((await warning(member, 'sessionId=s-4')).status, 404);
});

test('an unknown session id uses the given provider and never its hook events', async () => {
  await provision();
  const dir = defaultRedactionDir(sandboxHome);
  fs.appendFileSync(path.join(dir, 'hook-events.jsonl'), `${JSON.stringify({
    at: new Date().toISOString(), harness: 'claude', session: 's-new', event: 'redaction_claude_unverified',
  })}\n`);
  const result = await warning(member, 'provider=claude&sessionId=s-new');
  assert.equal(result.status, 200);
  assert.deepEqual(result.json.warnings, ['claude_hook_inactive']);
});

test('switch OFF: no warning', async () => {
  await call('PUT', '/api/model-redaction', owner, { enabled: false });
  assert.deepEqual((await warning(member, 'provider=codex')).json.warnings, []);
});

test('T-2128 item 3: Codex and agy sessions name the tool input no guard checks, whatever the switch', async () => {
  sessions.set('s-codex', { provider: 'codex', readers: [member.id] });
  sessions.set('s-agy', { provider: 'antigravity', readers: [member.id] });
  sessions.set('s-claude', { provider: 'claude', readers: [member.id] });
  assert.deepEqual((await warning(member, 'sessionId=s-codex')).json.guardGaps, ['codex_write_stdin']);
  assert.deepEqual((await warning(member, 'sessionId=s-agy')).json.guardGaps, ['agy_unjudged_tools']);
  assert.deepEqual((await warning(member, 'sessionId=s-claude')).json.guardGaps, []);
  await call('PUT', '/api/model-redaction', owner, { enabled: false });
  const off = await warning(member, 'sessionId=s-agy');
  assert.deepEqual(off.json.warnings, [], 'the redaction switch is off');
  assert.deepEqual(off.json.guardGaps, ['agy_unjudged_tools'], 'a guard gap is not a redaction setting');
});

test('fleet lag: a Codex session on a lagging core shows the incomplete guards and names them', async () => {
  sessions.set('s-lag', { provider: 'codex', readers: [member.id] });
  coreMissing = ['key-path-guard', 'harness-catalog-guard'];
  try {
    const { json } = await warning(member, 'sessionId=s-lag');
    assert.deepEqual(json.guardGaps, ['codex_write_stdin', 'codex_core_guards_incomplete']);
    assert.deepEqual(json.missingGuards, ['key-path-guard', 'harness-catalog-guard']);
  } finally { coreMissing = []; }
  assert.deepEqual((await warning(member, 'sessionId=s-lag')).json.missingGuards, []);
});

test('bad input is a 400', async () => {
  assert.equal((await warning(member, 'provider=claude&sessionId=../../x')).status, 400);
  assert.equal((await warning(member, 'provider=<script>')).status, 400);
  assert.equal((await warning(member, '')).status, 400);
});

test('anonymous is refused', async () => {
  assert.equal((await warning(null, 'provider=claude')).status, 401);
});

test('the owner view adds 24 h event counts, harness coverage and declared gaps', async () => {
  await provision();
  const dir = defaultRedactionDir(sandboxHome);
  fs.appendFileSync(path.join(dir, 'hook-events.jsonl'), `${JSON.stringify({
    at: new Date().toISOString(), harness: 'claude', session: 's-1', event: 'redaction_withheld', code: 'deadline',
  })}\n${JSON.stringify({
    at: new Date().toISOString(), harness: 'claude', session: 's-1', event: 'redaction_write_denied', code: 'marker',
  })}\n`);
  const { status, json } = await call('GET', '/api/model-redaction', owner);
  assert.equal(status, 200);
  assert.equal(json.events.withheld, 1);
  assert.equal(json.events.deadline, 1);
  assert.equal(json.events.windowHours, 24);
  const level = (harness: string) => json.coverage.find((row: Json) => row.harness === harness)?.level;
  assert.equal(level('claude'), 'unenforced', 'derived from the hook state (not installed here)');
  assert.equal(level('dsh'), 'enforced');
  assert.equal(level('codex'), 'unenforced');
  assert.notEqual(json.claudeHook.state, 'ok');
  assert.equal(json.events.writeDenied, 1);
  assert.equal(level('antigravity'), 'unenforced');
  assert.ok(json.gaps.includes('claude_failed_bash'));
  assert.ok(json.gaps.includes('opencode_pure'));
});
