/**
 * harness-update.routes.test — the WIRE surface of the version-indicator routes
 * (T-1749 / ADR-159; B-1097 findings 9, 11, 12).
 *
 * Driven through a REAL express app over a REAL socket (no handler is called
 * directly), because the three things under test only exist at this layer:
 *
 *   1. the aggregate `GET /version-status` is RATE-LIMITED — it fans out to a
 *      `--version` probe per harness, and the client polls it;
 *   2. saving auto-update settings re-arms the scheduler with the saved interval;
 *   3. the owner gate answers 403 for a non-owner and the conflict answers 409
 *      with `{ activeJobId }` — the two codes the client maps to distinct states
 *      (`not-permitted`, `in-progress`) rather than to "update failed".
 */

// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import { appConfigDb, closeConnection, initializeDatabase, userDb } from '@/modules/database/index.js';
import { OPENCODE_GEN2_RELEASE } from '@/modules/providers/list/opencode/adapter/install-layout.js';
import { AppError } from '@/shared/utils.js';

import { historicalOpenCodeSnapshot } from './__tests__/historical-opencode.js';
import { installSingleFile, makeWorld } from './__tests__/harness-world.js';
import { acquireHarnessLease, _resetHarnessLeases } from './lease.js';
import { snapshotError } from './snapshot/errors.js';
import { loadManifest, writeManifest } from './snapshot/manifest.js';
import { removeFixture, writeFixtureFile } from './snapshot/__tests__/fixtures.js';
import { _setSnapshotRuntimeOverrides } from './snapshot-runtime.js';
import { _setCrossingDepsOverrides } from './opencode-crossing/crossing-deps.js';
import { isSchedulerRunning, stopHarnessSnapshotPruneScheduler } from './scheduler.js';
import router from './harness-update.routes.js';
import { _awaitHarnessJob } from './update.service.js';
import { _setVersionStatusTestDeps } from './version-status.service.js';

type TestUser = { id: number; role: string };

let currentUser: TestUser | null = { id: 1, role: 'owner' };
let server: Server;
let baseUrl = '';
let dbDir = '';

async function call(method: string, urlPath: string, user: TestUser | null, body?: unknown, clientIp = '192.0.2.1') {
  currentUser = user;
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { 'cf-connecting-ip': clientIp, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, json };
}

before(async () => {
  // Never spawn a real harness `--version` nor reach npm/GitHub from a route test.
  _setVersionStatusTestDeps({
    runVersion: async () => null,
    fetchNpmLatest: async () => null,
    fetchManifestVersion: async () => null,
  });
  closeConnection();
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-routes-db-'));
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (!currentUser) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    (req as unknown as { user: TestUser }).user = currentUser;
    next();
  });
  app.use('/api/providers', router);
  // The body of the global error middleware in server/index.js: `code` is nested, where the client does not look.
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      const details = err.details && typeof err.details === 'object' ? err.details : {};
      res.status(err.statusCode).json({ success: false, error: { ...details, code: err.code, message: err.message, details: err.details } });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  stopHarnessSnapshotPruneScheduler();
  _resetHarnessLeases();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeConnection();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

// First owner POST of the file: the owner action limiter (10/min) is still fresh.
test('ADR-275 C1: a 423 STORE_IN_USE body names its holders as { pid, comm } only', async () => {
  const savedHome = process.env.HOME;
  const w = makeWorld();
  try {
    installSingleFile(w, '.opencode/bin/opencode', 'opencode 1.18.32');
    const leaked = { pid: 21, comm: 'opencode', cmdline: 'opencode --secret=x', cwd: '/home/user' };
    _setSnapshotRuntimeOverrides({
      ...w.rt,
      assertNoHolders: () => { throw snapshotError('STORE_IN_USE', { storeHolders: [leaked] }); },
    });
    _setCrossingDepsOverrides({
      newestAsset: async () => OPENCODE_GEN2_RELEASE,
      bridgeReady: () => true, platformRefusal: () => null, dataHomeOverridden: () => false, installedContract: async () => ({ verdict: 'failed', check: 'store' }),
    });
    const url = '/api/providers/opencode/cross';
    const asked = await call('POST', url, { id: 1, role: 'owner' }, {});
    const acks = (asked.json as { required: { kind: string; token: string }[] }).required.map(({ kind, token }) => ({ kind, token }));
    const res = await call('POST', url, { id: 1, role: 'owner' }, { acks });
    assert.equal(res.status, 423);
    assert.deepEqual(res.json, {
      code: 'STORE_IN_USE',
      message: 'Harness action refused (STORE_IN_USE).',
      storeHolders: [{ pid: 21, comm: 'opencode' }],
    });
  } finally {
    _setSnapshotRuntimeOverrides(null);
    _setCrossingDepsOverrides(null);
    _resetHarnessLeases();
    process.env.HOME = savedHome;
    removeFixture(w.root);
  }
});

test('ADR-275 I3: a rollback to the other OpenCode generation answers its code on the wire', async () => {
  const savedHome = process.env.HOME;
  const w = makeWorld();
  try {
    const binary = installSingleFile(w, '.opencode/bin/opencode', 'opencode 1.18.32');
    _setSnapshotRuntimeOverrides(w.rt);
    const { jobId } = await historicalOpenCodeSnapshot();
    await _awaitHarnessJob(jobId);
    _setCrossingDepsOverrides({ installedContract: async () => ({ verdict: 'passed', check: null }) });
    fs.writeFileSync(binary, 'opencode v2.6.4');
    const res = await call('POST', '/api/providers/opencode/rollback', { id: 77, role: 'owner' }, { jobId, scope: 'binary' });
    assert.equal(res.status, 409);
    assert.deepEqual(res.json, {
      code: 'ROLLBACK_GENERATION_CHANGED', message: 'Harness action refused (ROLLBACK_GENERATION_CHANGED).',
    });
  } finally {
    _setSnapshotRuntimeOverrides(null);
    _setCrossingDepsOverrides(null);
    _resetHarnessLeases();
    process.env.HOME = savedHome;
    removeFixture(w.root);
  }
});

test('B-2104: every OpenCode generation refusal answers a top-level code, not the nested one', async () => {
  const savedHome = process.env.HOME;
  const w = makeWorld();
  const owner = { id: 78, role: 'owner' };
  const refused = async (action: string, body: unknown, code: string) => {
    const res = await call('POST', `/api/providers/opencode/${action}`, owner, body, '192.0.2.78');
    assert.equal(res.status, 409, code);
    assert.deepEqual(res.json, { code, message: `Harness action refused (${code}).` });
  };
  try {
    const binary = installSingleFile(w, '.opencode/bin/opencode', 'opencode v2.6.4');
    _setSnapshotRuntimeOverrides(w.rt);
    _setCrossingDepsOverrides({ installedContract: async () => ({ verdict: 'passed', check: null }) });
    await refused('restore-compatible', {}, 'RESTORE_COMPATIBLE_CROSSED');
    _setCrossingDepsOverrides({ bridgeReady: () => false });
    fs.writeFileSync(binary, 'opencode 1.18.32');
    await refused('cross', {}, 'CROSSING_UNAVAILABLE');
    // A finished crossing whose member store was converted: the program alone cannot go back.
    const { jobId } = await historicalOpenCodeSnapshot();
    await _awaitHarnessJob(jobId);
    const dir = path.join(w.snapshotRoot, 'opencode', jobId);
    writeManifest(dir, { ...loadManifest(dir), kind: 'crossing' });
    const db = path.join(w.home, '.local', 'share', 'opencode', 'opencode.db');
    writeFixtureFile(db, 'unreadable counts as converted');
    await refused('rollback', { jobId, scope: 'binary' }, 'CROSSING_ROLLBACK_NEEDS_DATA');
  } finally {
    _setSnapshotRuntimeOverrides(null);
    _setCrossingDepsOverrides(null);
    _resetHarnessLeases();
    process.env.HOME = savedHome;
    removeFixture(w.root);
  }
});

test('owner and admin have equal maintenance rights, members and anonymous are refused', async () => {
  // Separate simulated clients keep the true rate limiter independent of the budget tests.
  const owner = userDb.createUser('maintenance_owner', 'hash', 'owner');
  const admin = userDb.createUser('maintenance_admin', 'hash', 'admin');
  const member = userDb.createUser('maintenance_member', 'hash', 'user');
  const cases = [
    ['POST', 'not-a-harness/update', 404],
    ['POST', 'not-a-harness/install', 404],
    ['POST', 'not-a-harness/cross', 404],
    ['POST', 'claude/restore-compatible', 404],
    ['POST', 'codex/rollback', 404],
    ['POST', 'codex/recovery', 400],
    ['POST', 'codex/integration-hold/clear', 404],
    ['GET', 'codex/snapshots', 200],
    ['GET', 'update-jobs/absent', 404],
    ['GET', 'update-batches/current', 200],
    ['POST', 'update-batches', 400],
  ] as const;
  for (const [method, endpoint, expected] of cases) {
    const url = '/api/providers/' + endpoint;
    const body = method === 'POST' ? {} : undefined;
    for (const user of [owner, admin, member]) {
      const result = await call(method, url, user, body, '192.0.2.' + (10 + user.id));
      assert.equal(result.status, user === member ? 403 : expected, user.role + ' ' + url);
    }
  }
  const anonymous = await call('POST', '/api/providers/antigravity/update', null);
  assert.equal(anonymous.status, 401);
});

test('authenticated owner/admin/member may read status without host details', async () => {
  for (const user of [
    { id: 1, role: 'owner' }, { id: 2, role: 'admin' }, { id: 3, role: 'user' },
  ]) {
    const res = await call('GET', '/api/providers/antigravity/version-status', user);
    assert.equal(res.status, 200);
    const keys = Object.keys(res.json).sort();
    const required = [
      'activeJobId', 'checkedAt', 'installedVersion', 'latestVersion', 'provider',
      'reason', 'state', 'upToDate', 'updatable', 'updating',
    ];
    // T-1871 optional fields carry versions/verdicts only (no paths); their
    // presence depends on whether this host has a readable agy binary.
    const optional = ['drift', 'manualOnly', 'notices', 'restoreCompatible'];
    for (const key of required) assert.ok(keys.includes(key), `missing ${key}`);
    for (const key of keys) {
      assert.ok(required.includes(key) || optional.includes(key), `unexpected key ${key}`);
    }
  }
});

test('GET reflects a durable recovery fence after in-memory state is absent', async () => {
  appConfigDb.set('harness_update_recovery_failed:antigravity', '1');
  try {
    const res = await call('GET', '/api/providers/antigravity/version-status', { id: 1, role: 'owner' });
    assert.equal(res.status, 200);
    assert.equal(res.json.reason, 'recovery_failed');
    assert.equal(res.json.updatable, false);
    assert.equal(res.json.updating, false);
    assert.equal(res.json.activeJobId, null);
    assert.equal(res.json.installedVersion, null);
  } finally {
    appConfigDb.set('harness_update_recovery_failed:antigravity', '');
  }
});

test('a harness already updating answers 409 with { activeJobId }', async () => {
  // agy: a snapshot harness installed in a fixture world, so preflight passes and
  // the lease is the refusal (the npm-prefix qwen fixture left with ADR-229).
  const savedHome = process.env.HOME;
  const w = makeWorld();
  try {
    installSingleFile(w, '.local/bin/agy', 'agy 1.2.11');
    _setSnapshotRuntimeOverrides(w.rt);
    _resetHarnessLeases();
    acquireHarnessLease('antigravity', 'job-held-by-another-run', 'harness-update');
    const res = await call('POST', '/api/providers/antigravity/update', { id: 1, role: 'owner' });
    assert.equal(res.status, 409);
    assert.deepEqual(res.json, {
      code: 'HARNESS_UPDATE_IN_PROGRESS',
      message: 'Harness action refused (HARNESS_UPDATE_IN_PROGRESS).',
      activeJobId: 'job-held-by-another-run',
    });
  } finally {
    _setSnapshotRuntimeOverrides(null);
    _setCrossingDepsOverrides(null);
    _resetHarnessLeases();
    process.env.HOME = savedHome;
    removeFixture(w.root);
  }
});

test('an unknown harness id is a clean 404, never a crash', async () => {
  const res = await call('GET', '/api/providers/not-a-harness/version-status', { id: 1, role: 'owner' });
  assert.equal(res.status, 404);
});

test('a command-shaped provider id stays data and never reaches an updater', async () => {
  const injected = encodeURIComponent('kimi;touch /var/tmp/harness-owned');
  const res = await call('POST', `/api/providers/${injected}/update`, { id: 1, role: 'owner' });
  assert.equal(res.status, 404);
  assert.equal(res.json.code, 'UNKNOWN_HARNESS');
});

test('B-2036: the removed global auto-update settings routes are gone', async () => {
  const owner = { id: 1, role: 'owner' };
  const read = await call('GET', '/api/providers/autoupdate-settings', owner);
  assert.equal(read.status, 404);
  const write = await call('PUT', '/api/providers/autoupdate-settings', owner, {
    enabled: true, intervalMinutes: 60,
  });
  assert.equal(write.status, 404);
  assert.equal(isSchedulerRunning(), false, 'no route arms a timer');
});

test('T-1871 owner routes: non-owners refused; refusals always carry a code', async () => {
  const member = { id: 3, role: 'user' };
  for (const [method, url] of [
    ['POST', '/api/providers/codex/rollback'], ['POST', '/api/providers/opencode/restore-compatible'],
    ['POST', '/api/providers/codex/recovery'], ['GET', '/api/providers/codex/snapshots'],
  ] as const) {
    assert.equal((await call(method, url, member, method === 'POST' ? {} : undefined)).status, 403, url);
  }
  const owner = { id: 1, role: 'owner' };
  const notCompat = await call('POST', '/api/providers/claude/restore-compatible', owner, {});
  assert.equal(notCompat.status, 404);
  assert.equal(notCompat.json.code, 'NOT_RESTORE_COMPATIBLE');
  const badScope = await call('POST', '/api/providers/codex/rollback', owner, { jobId: 'x', scope: 'everything' });
  assert.equal(badScope.status, 400);
  assert.equal(badScope.json.code, 'INVALID_ROLLBACK_SCOPE');
  const unknownRun = await call('POST', '/api/providers/codex/rollback', owner, { jobId: '../../etc', scope: 'binary' });
  assert.equal(unknownRun.status, 404);
  assert.equal(unknownRun.json.code, 'SNAPSHOT_NOT_FOUND');
  const recovery = await call('POST', '/api/providers/codex/recovery', owner, { action: 'retry' });
  assert.equal(recovery.status, 409);
  assert.deepEqual(recovery.json, { code: 'NO_RECOVERY_PENDING', message: 'Harness action refused (NO_RECOVERY_PENDING).' });
  const list = await call('GET', '/api/providers/codex/snapshots', owner);
  assert.equal(list.status, 200);
  assert.deepEqual(list.json, []);
});

test('the snapshot listing has its own limiter; exhausting it never blocks the POSTs', async () => {
  const owner = { id: 1, role: 'owner' };
  let limited: Record<string, unknown> | null = null;
  for (let i = 0; i < 40 && !limited; i += 1) {
    const res = await call('GET', '/api/providers/codex/snapshots', owner);
    if (res.status === 429) limited = res.json;
  }
  assert.equal(limited?.code, 'HARNESS_SNAPSHOTS_RATE_LIMITED');
  const post = await call('POST', '/api/providers/codex/recovery', owner, { action: 'retry' });
  assert.equal(post.status, 409, 'the mutation budget is separate');
  let postLimited = false;
  for (let i = 0; i < 15 && !postLimited; i += 1) {
    postLimited = (await call('POST', '/api/providers/codex/recovery', owner, { action: 'retry' })).status === 429;
  }
  assert.ok(postLimited, 'owner mutations refuse an unbounded rate');
});

test('the aggregate version-status route is rate limited (429 + Retry-After)', async () => {
  const owner = { id: 1, role: 'owner' };
  let sawLimit = false;
  // The limiter window is 60s / 30 requests; the 31st call in the window is 429.
  for (let i = 0; i < 40 && !sawLimit; i += 1) {
    currentUser = owner;
    const response = await fetch(`${baseUrl}/api/providers/version-status`);
    if (response.status === 429) {
      sawLimit = true;
      assert.ok(response.headers.get('retry-after'), 'a 429 tells the client when to retry');
      const body = (await response.json()) as { code?: string };
      assert.equal(body.code, 'HARNESS_STATUS_RATE_LIMITED');
    } else {
      await response.json().catch(() => ({}));
    }
  }
  assert.ok(sawLimit, 'the aggregate route refuses an unbounded poll rate');
});
