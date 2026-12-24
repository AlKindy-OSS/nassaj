/**
 * model-redaction.routes.test (T-1801 M2, ADR-236 decision 2): the owner switch.
 * Default ON, owner-only read and write, audited change, MAC-checked storage,
 * mirrored into the host set. Real database from the real migrations, sandbox HOME.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, afterEach, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import {
  closeConnection, credentialsDb, getConnection, initializeDatabase, MODEL_REDACTION_SWITCH_KEY, modelRedactionDb, userDb,
} from '@/modules/database/index.js';
import { onSecretsChanged } from '@/services/isolation/secret-change-signal.js';
import { setProviderKey } from '@/services/isolation/provider-secrets-store.js';
import { defaultRedactionDir, readHostSet } from '@/services/model-redaction/host-fingerprint-set.js';
import { resetModelRedactionRuntimeForTests } from '@/services/model-redaction/known-value-runtime.js';
import { AppError } from '@/shared/utils.js';

import modelRedactionRoutes from './model-redaction.js';

type TestUser = { id: number; role: string; authenticationKind?: string };
type Json = Record<string, any>;

let currentUser: TestUser | null = null;
let server: Server;
let baseUrl = '';
let dbDir = '';
let sandboxHome = '';
let originalHome: string | undefined;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;

async function call(method: string, user: TestUser | null, body?: unknown) {
  currentUser = user;
  const response = await fetch(`${baseUrl}/api/model-redaction`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Json };
}

const auditRows = () => getConnection()
  .prepare("SELECT user_id, metadata FROM audit_log WHERE action = 'model_redaction_switch_changed' ORDER BY id")
  .all() as { user_id: number; metadata: string }[];

before(async () => {
  closeConnection();
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-routes-db-'));
  sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-routes-home-'));
  originalHome = process.env.HOME;
  process.env.HOME = sandboxHome;
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();
  const make = (name: string, role: 'owner' | 'admin' | 'user'): TestUser => {
    const created = userDb.createUser(name, 'hash', 'user') as { id: number };
    if (role !== 'user') userDb.setRole(created.id, role);
    return { id: created.id, role, authenticationKind: 'session' };
  };
  owner = make('mr_owner', 'owner');
  admin = make('mr_admin', 'admin');
  member = make('mr_member', 'user');

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: TestUser | null }).user = currentUser;
    next();
  });
  app.use('/api/model-redaction', modelRedactionRoutes);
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

test('GET has no side effects (M2-4): no key, set or marker is created', async () => {
  assert.equal((await call('GET', owner)).status, 200);
  assert.equal(fs.existsSync(defaultRedactionDir(sandboxHome)), false);
});

test('M2-2: saving a stored credential or a vendor key signals a known-value refresh', () => {
  let signals = 0;
  const off = onSecretsChanged(() => { signals += 1; });
  try {
    credentialsDb.createCredential(member.id, 'gh-test', 'github_token', crypto.randomBytes(24).toString('base64url'));
    assert.equal(signals, 1, 'credential save');
    setProviderKey(member.id, 'glm', crypto.randomBytes(24).toString('base64url'));
    assert.ok(signals >= 2, 'vendor key save');
  } finally {
    off();
  }
});

test('default ON: the owner reads enabled with a verified (absent) record', async () => {
  const res = await call('GET', owner);
  assert.equal(res.status, 200);
  assert.equal(res.json.enabled, true);
  assert.equal(res.json.switchMacOk, true);
  assert.equal(typeof res.json.status.provisioned, 'boolean');
});

test('T-1801 M6: the owner view carries the Claude hook drift state (codes only, no path)', async () => {
  const res = await call('GET', owner);
  assert.equal(res.status, 200);
  assert.ok(['ok', 'not_installed', 'drift', 'unknown'].includes(res.json.claudeHook.state));
  assert.ok(Array.isArray(res.json.claudeHook.problems));
  assert.equal(typeof res.json.claudeHook.byUser, 'object');
  assert.ok(res.json.claudeHook.problems.every((code: string) => /^[a-z_]+(?::[a-z_A-Z]+)?$/.test(code)));
});

test('T-2273: the owner view says since when Claude is refused on this server, or not yet', { skip: process.platform === 'win32' }, async () => {
  assert.deepEqual((await call('GET', owner)).json.claudeStart, { armedAt: null });
  modelRedactionDb.setArmedAt(Date.UTC(2026, 11, 23));
  assert.deepEqual((await call('GET', owner)).json.claudeStart, { armedAt: '2026-12-23T00:00:00.000Z' });
  assert.deepEqual((await call('PUT', owner, { enabled: false })).json.claudeStart, { armedAt: '2026-12-23T00:00:00.000Z' });
  // A damaged value must neither hide the switch from the owner nor read as "not yet".
  getConnection().prepare("UPDATE app_config SET value = 'damaged' WHERE key = 'model_redaction.armed_at'").run();
  const damaged = await call('GET', owner);
  assert.deepEqual([damaged.status, damaged.json.claudeStart], [200, null]);
});

test('admin, member, anonymous and an unverified platform principal are refused', async () => {
  for (const user of [admin, member, null, { ...owner, authenticationKind: 'platform_unverified' }]) {
    assert.equal((await call('GET', user)).status, 403, `GET as ${user?.role ?? 'anonymous'}`);
    assert.equal((await call('PUT', user, { enabled: false })).status, 403, `PUT as ${user?.role ?? 'anonymous'}`);
  }
  assert.equal(auditRows().length, 0);
  assert.equal((await call('GET', owner)).json.enabled, true, 'nothing changed');
});

test('a non-boolean body is a 400', async () => {
  for (const body of [{ enabled: 'false' }, {}, { enabled: 0 }]) {
    assert.equal((await call('PUT', owner, body)).status, 400);
  }
});

test('the owner turns it off: stored, audited, mirrored into host.fp; on again is audited too', async () => {
  const off = await call('PUT', owner, { enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.json.enabled, false);
  assert.equal((await call('GET', owner)).json.enabled, false);
  const rows = auditRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, owner.id);
  assert.deepEqual(JSON.parse(rows[0].metadata), { from: true, to: false });
  const read = readHostSet(defaultRedactionDir(sandboxHome));
  assert.equal(read.state, 'ok');
  assert.equal(read.enabled, false);

  assert.equal((await call('PUT', owner, { enabled: false })).status, 200);
  assert.equal(auditRows().length, 1, 'an unchanged value is not audited again');
  assert.equal((await call('PUT', owner, { enabled: true })).json.enabled, true);
  assert.deepEqual(JSON.parse(auditRows()[1].metadata), { from: false, to: true });
  assert.equal(readHostSet(defaultRedactionDir(sandboxHome)).enabled, true);
});

test('a tampered stored switch reads as ON and reports the bad MAC', async () => {
  await call('PUT', owner, { enabled: false });
  const raw = JSON.parse((getConnection().prepare('SELECT value FROM app_config WHERE key = ?')
    .get(MODEL_REDACTION_SWITCH_KEY) as { value: string }).value);
  raw.mac = '0'.repeat(raw.mac.length);
  getConnection().prepare('UPDATE app_config SET value = ? WHERE key = ?')
    .run(JSON.stringify(raw), MODEL_REDACTION_SWITCH_KEY);
  const res = await call('GET', owner);
  assert.equal(res.json.enabled, true);
  assert.equal(res.json.switchMacOk, false);
});

test('a forged OFF record without a MAC reads as ON', async () => {
  getConnection().prepare('INSERT INTO app_config (key, value) VALUES (?, ?)')
    .run(MODEL_REDACTION_SWITCH_KEY, JSON.stringify({ enabled: false, atMs: Date.now() }));
  const res = await call('GET', owner);
  assert.equal(res.json.enabled, true);
  assert.equal(res.json.switchMacOk, false);
});

// Kept last: it exhausts the owner's write budget for this process.
test('rate limited (M2-4): repeated PUTs from the owner get 429', async () => {
  let limited = false;
  for (let i = 0; i < 40 && !limited; i += 1) {
    limited = (await call('PUT', owner, { enabled: i % 2 === 0 })).status === 429;
  }
  assert.ok(limited);
});
