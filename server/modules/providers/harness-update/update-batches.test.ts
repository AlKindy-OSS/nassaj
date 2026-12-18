// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';

import { AppError } from '@/shared/utils.js';

import type { HarnessUpdateJob, HarnessVersionStatus } from '../../../../shared/harness-update.contract.js';
import { BATCH_HARNESS_IDS, batchSkipReason } from '../../../../shared/harness-update-batch.js';

import { HarnessBatches, type BatchDeps } from './update-batches.js';

// sandbox-home.js already moved HOME off the operator's home; nest a per-run dir (DB + TMPDIR)
// inside it before the dynamic imports of the Express router and DSH runtime.
const previous = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, DATABASE_PATH: process.env.DATABASE_PATH };
let sandbox: string;
before(() => {
  sandbox = mkdtempSync(join(homedir(), '.test-harness-batch-'));
  Object.assign(process.env, { HOME: sandbox, TMPDIR: sandbox, DATABASE_PATH: join(sandbox, 'test.sqlite') });
});
after(async () => {
  const { closeConnection } = await import('@/modules/database/index.js');
  closeConnection();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(sandbox, { recursive: true, force: true });
});

function version(provider: string, fields: Partial<HarnessVersionStatus> = {}): HarnessVersionStatus {
  return {
    provider, installedVersion: '1.0.0', latestVersion: '2.0.0', upToDate: false,
    checkedAt: '', state: 'updatable', updatable: true, updating: false, activeJobId: null,
    reason: 'update-available', ...fields,
  };
}

function job(provider: string, status: HarnessUpdateJob['status'] = 'succeeded'): HarnessUpdateJob {
  return {
    jobId: provider, provider, status, phase: 'preflight', percent: 0, log: ['private'],
    fromVersion: '1.0.0', toVersion: '2.0.0', error: null,
  };
}

function fixture(over: Partial<BatchDeps> = {}) {
  const calls: string[] = [];
  const deps: BatchDeps = {
    owner: () => true,
    inspect: async id => version(id),
    launch: async id => job(id),
    settle: async id => job(id),
    readJob: id => job(id, 'running'),
    installed: async () => '2.0.0',
    ...over,
  };
  const batches = new HarnessBatches({
    ...deps, launch: async (id, userId) => { calls.push(id); return deps.launch(id, userId); },
  });
  return { batches, calls };
}

const request = () => ({ requestId: randomUUID() });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('owner updates installed harnesses in order, without losing partial results on reload', async () => {
  const { batches, calls } = fixture({
    inspect: async id => version(id, id === 'dsh' ? { installedVersion: null }
      : id === 'codex' ? { upToDate: true } : {}),
    settle: async id => job(id, id === 'opencode' ? 'skipped_live_session'
      : id === 'antigravity' ? 'failed' : 'succeeded'),
  });
  const first = batches.start(1, request());
  assert.equal(first.status, 'running');
  await tick();
  const current = batches.current(1)!;
  assert.equal(current.status, 'finished');
  assert.deepEqual(calls, ['claude', 'opencode', 'antigravity']);
  assert.deepEqual(current.rows.map(r => r.status), ['updated', 'skipped', 'unchanged', 'failed', 'skipped']);
  assert.equal(JSON.stringify(current).includes('private'), false);
  assert.equal(batches.current(2), null);
  assert.throws(() => batches.start(2, { ...request(), retryOf: current.batchId }));
  batches.start(1, { ...request(), retryOf: current.batchId });
  await tick();
  assert.deepEqual(calls.slice(3), ['antigravity']);
});

test('mutual exclusion starts before the first await, lasts through settlement, and deduplicates requests', async () => {
  const gate = Promise.withResolvers<void>();
  const { batches, calls } = fixture({ settle: async id => { await gate.promise; return job(id); } });
  const body = request();
  const first = batches.start(1, body);
  assert.equal(batches.start(1, body).batchId, first.batchId);
  assert.throws(() => batches.start(1, request()));
  await assert.rejects(batches.individual(async () => job('dsh')));
  await tick();
  assert.deepEqual(calls, ['claude']);
  assert.equal(batches.current(1)!.rows[0].phase, 'preflight');
  gate.resolve();
  await tick();
  assert.equal(batches.start(1, body).batchId, first.batchId);
  assert.deepEqual(calls, BATCH_HARNESS_IDS);
});

test('an individual job blocks a batch before acceptance and after the 202', async () => {
  const gate = Promise.withResolvers<void>();
  const { batches } = fixture({ settle: async id => { await gate.promise; return job(id); } });
  const accepted = batches.individual(async () => job('codex'));
  assert.throws(() => batches.start(2, request()));
  await accepted;
  assert.throws(() => batches.start(2, request()));
  gate.resolve();
  await tick();
  assert.doesNotThrow(() => batches.start(2, request()));
});

test('lost owner, mandatory acknowledgement and failed verification never claim success', async () => {
  let owner = true;
  const { batches, calls } = fixture({
    owner: () => owner,
    launch: async id => {
      if (id === 'claude') throw new AppError('private', { code: 'CONFIRMATION_REQUIRED', statusCode: 409 });
      owner = false;
      return job(id);
    },
    installed: async () => '1.0.0',
  });
  batches.start(1, request());
  await tick();
  const rows = batches.current(1)!.rows;
  assert.equal(rows[0].status, 'confirmation_required');
  assert.equal(rows[1].reason, 'verification_failed');
  assert.equal(rows[2].reason, 'owner_lost');
  assert.equal(calls.length, 2);
});

test('only active bodies and fresh eligible installations are selected', () => {
  assert.deepEqual(BATCH_HARNESS_IDS, ['claude', 'opencode', 'codex', 'antigravity', 'dsh']);
  for (const override of [
    { reason: 'latest-stale' }, { reason: 'probe-failed' }, { updatable: false }, { updating: true },
    { integrationUpdate: { state: 'held' as const, clearable: true, code: null, candidateVersion: null } },
  ]) assert.ok(batchSkipReason(version('dsh', override)));
  assert.equal(batchSkipReason(version('antigravity', { reason: 'no-latest-probe', latestVersion: null, upToDate: null })), null);
});

test('reject free targets, forged acknowledgements, invalid ids and nonowners', () => {
  const { batches } = fixture();
  for (const body of [null, [], {}, { requestId: 'x' }, { ...request(), targets: ['cursor'] }, { ...request(), acks: {} }]) {
    assert.throws(() => batches.start(1, body));
  }
  assert.throws(() => fixture({ owner: () => false }).batches.start(1, request()));
});

async function requestRoute(method: string, url: string, role: string, body: unknown = { acks: [] }) {
  const { default: router } = await import('./harness-update.routes.js');
  return new Promise<number>((resolve, reject) => {
    const req = { method, url, user: { id: 1, role }, body, headers: {}, ip: '::1' };
    const res = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      setHeader() {}, set() { return this; },
      json() { resolve(this.statusCode); },
    };
    router(req as never, res as never, (e?: Error) => {
      if (e instanceof AppError) resolve(e.statusCode);
      else if (e) reject(e);
      else resolve(404);
    });
  });
}

test('owner-only current and start endpoints are mounted and reject forged requests', async () => {
  const { auditLogDb, userDb } = await import('@/modules/database/index.js');
  const record = auditLogDb.record;
  const getUser = userDb.getUserById;
  userDb.getUserById = (() => ({ role: 'owner' })) as typeof getUser;
  auditLogDb.record = (() => undefined) as typeof record;
  try {
    assert.equal(await requestRoute('GET', '/update-batches/current', 'user'), 403);
    assert.equal(await requestRoute('POST', '/update-batches', 'user'), 403);
    assert.equal(await requestRoute('GET', '/update-batches/current', 'owner'), 200);
    assert.equal(await requestRoute('POST', '/update-batches', 'owner'), 400);
  } finally {
    userDb.getUserById = getUser;
    auditLogDb.record = record;
  }
});

test('reload never replays work, and only recoverable failures can be retried', async () => {
  const outcomes: HarnessUpdateJob['status'][] = ['noop', 'rolled_back', 'rollback_failed', 'failed', 'refused_pinned'];
  const { batches, calls } = fixture({
    settle: async id => job(id, outcomes.shift()),
    installed: async () => '1.0.0',
  });
  const first = batches.start(1, request());
  await tick();
  const completed = batches.current(1)!;
  assert.deepEqual(completed.rows.map(r => r.retryable), [false, true, false, true, false]);
  assert.equal(completed.rows[0].status, 'unchanged');
  const retry = { ...request(), retryOf: first.batchId };
  const restarted = fixture();
  assert.equal(restarted.batches.current(1), null);
  assert.throws(() => restarted.batches.start(1, retry));
  assert.deepEqual(restarted.calls, []);
  batches.start(1, retry);
  await tick();
  assert.deepEqual(calls.slice(5), ['opencode', 'antigravity']);
  assert.throws(() => batches.start(1, { ...retry, ...request() }));
});

test('failed individual admission releases reservation and losing owner during inspection prevents launch', async () => {
  let owner = true;
  const { batches, calls } = fixture({
    owner: () => owner,
    inspect: async id => { owner = false; return version(id); },
  });
  await assert.rejects(batches.individual(async () => { throw new Error('denied'); }));
  batches.start(1, request());
  await tick();
  assert.deepEqual(calls, []);
  assert.ok(batches.current(1)!.rows.every(row => row.reason === 'owner_lost'));
});

test('DSH missing under lease never enters first install during a batch', async () => {
  const { getHarnessDescriptor } = await import('./descriptors.js');
  const { startNpmLockUpdate } = await import('./npm-lock/npm-lock-jobs.js');
  const { isHarnessLeased } = await import('./lease.js');
  const rt = {
    home: join(sandbox, 'missing'),
    now: Date.now,
    hasLiveSession: () => false,
    hasUnregisteredLaunch: async () => null,
    fence: { isSet: () => false },
    audit: () => assert.fail('no job should be started'),
  } as unknown as import('./snapshot-runtime.js').SnapshotRuntime;
  await assert.rejects(startNpmLockUpdate(getHarnessDescriptor('dsh')!, rt, {
    userId: 1, trigger: 'manual', installedOnly: true,
  }), { code: 'HARNESS_NOT_INSTALLED' });
  assert.equal(isHarnessLeased('dsh'), false);
});

test('installed DSH at or ahead of the reviewed lock checks its own channel without downgrading', async () => {
  for (const installedVersion of ['1.0.0', '2.0.0']) {
    const same = installedVersion === '1.0.0';
    const { batches, calls } = fixture({
      inspect: async id => version(id, id === 'dsh'
        ? { installedVersion, latestVersion: '1.0.0', upToDate: same, reason: same ? null : 'update-available' }
        : { upToDate: true }),
      settle: async id => ({ ...job(id, same ? 'noop' : 'succeeded'), toVersion: same ? '1.0.0' : '3.0.0' }),
      installed: async () => same ? '1.0.0' : '3.0.0',
    });
    batches.start(1, request());
    await tick();
    assert.deepEqual(calls, ['dsh']);
    assert.equal(batches.current(1)!.rows.at(-1)?.status, same ? 'unchanged' : 'updated');
  }
});

test('a no-job action releases admission immediately and never waits for an unrelated job', async () => {
  const { batches } = fixture({ settle: () => new Promise(() => {}) });
  await batches.individual(async () => ({ cleared: true }));
  batches.start(1, request());
  await assert.rejects(batches.individual(async () => ({ cleared: true })));
});

test('recovery failure is actionable even when the version is unreadable', () => {
  assert.equal(batchSkipReason(version('claude', {
    state: 'unknown', reason: 'recovery_failed', installedVersion: null, updatable: false,
  })), 'recovery_failed');
});

test('a nonzero CLI exit with the expected banner is display-only and cannot verify a batch', async t => {
  const { getHarnessDescriptor } = await import('./descriptors.js');
  const { invalidateInstalledVersion, readInstalledHarnessVersion } = await import('./version-status.service.js');
  const desc = getHarnessDescriptor('claude')!;
  t.mock.method(desc, 'resolveBinary', () => 'fixture-only');
  const fake = t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    queueMicrotask(() => {
      child.stdout.emit('data', '2.0.0');
      child.emit('close', 1);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    invalidateInstalledVersion('claude');
    assert.equal(await readInstalledHarnessVersion('claude'), '2.0.0');
    assert.equal(await readInstalledHarnessVersion('claude', { strict: true }), null);
    assert.equal(fake.mock.callCount(), 2);
  } finally {
    fake.mock.restore();
    syncBuiltinESMExports();
    invalidateInstalledVersion('claude');
  }
});

test('batch admission and individual install or rollback mutually exclude across providers until done', async t => {
  const { harnessBatches } = await import('./update-batch-runtime.js');
  let gate = Promise.withResolvers<void>();
  const { batches } = fixture({ settle: async id => { await gate.promise; return job(id); } });
  t.mock.method(harnessBatches, 'start', batches.start.bind(batches));
  // Drive the mounted router with real admission but replace every mutation with a deferred test job.
  t.mock.method(harnessBatches, 'individual', () => batches.individual(() => job('codex', 'running')));
  const post = (url: string) => requestRoute('POST', url, 'owner', request());
  assert.equal(await post('/codex/install'), 202);
  assert.equal(await post('/update-batches'), 409);
  assert.equal(await post('/opencode/rollback'), 202);
  assert.equal(await post('/update-batches'), 409);
  gate.resolve();
  await tick();
  gate = Promise.withResolvers<void>();
  assert.equal(await post('/update-batches'), 202);
  assert.equal(await post('/codex/install'), 409);
  assert.equal(await post('/opencode/rollback'), 409);
  gate.resolve();
  await tick();
});

test('ADR-258 C5 (A12): update all includes and updates a harness the owner turned off', async () => {
  const { getConnection } = await import('@/modules/database/index.js');
  const { launchAvailabilityRefusal } = await import('@/modules/harness-availability/index.js');
  const { HARNESS_AVAILABILITY_KEY, OWNER_TOGGLEABLE_HARNESS_IDS } = await import('../../../../shared/harness-availability.contract.js');
  const store = (value: string | null) => {
    if (value === null) getConnection().prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
    else getConnection().prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(HARNESS_AVAILABILITY_KEY, value);
  };
  assert.deepEqual([...OWNER_TOGGLEABLE_HARNESS_IDS], [...BATCH_HARNESS_IDS], 'the owner list is the update-all list');
  try {
    for (const harnessId of OWNER_TOGGLEABLE_HARNESS_IDS) {
      store(JSON.stringify({
        disabled: [harnessId], defaultHarness: OWNER_TOGGLEABLE_HARNESS_IDS.find(id => id !== harnessId), revision: 1,
      }));
      assert.equal(launchAvailabilityRefusal(harnessId)?.code, 'harness_disabled', `${harnessId} is really off`);
      assert.equal(batchSkipReason(version(harnessId)), null, 'no skip reason for a disabled harness');
      const { batches, calls } = fixture();
      batches.start(1, request());
      await tick();
      const row = batches.current(1)!.rows.find(candidate => candidate.provider === harnessId);
      assert.ok(calls.includes(harnessId), `${harnessId} is launched by update all`);
      assert.equal(row?.status, 'updated', harnessId);
    }
  } finally {
    store(null);
  }
});
