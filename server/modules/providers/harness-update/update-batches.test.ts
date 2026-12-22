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
import { sortByHarnessOrder } from '../../../../shared/harnessOrder.js';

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
    parallel: () => BATCH_HARNESS_IDS.length,
    ...over,
  };
  const batches = new HarnessBatches({
    ...deps, launch: async (id, userId) => { calls.push(id); return deps.launch(id, userId); },
  });
  return { batches, calls };
}

const request = () => ({ requestId: randomUUID() });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('owner updates installed harnesses with admission in order, without losing partial results on reload', async () => {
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
  // Rows and admission follow the one harness order (shared/harnessOrder.ts).
  assert.deepEqual(calls, ['antigravity', 'claude', 'opencode']);
  assert.deepEqual(current.rows.map(r => r.status), ['failed', 'unchanged', 'updated', 'skipped', 'skipped']);
  assert.equal(JSON.stringify(current).includes('private'), false);
  assert.equal(batches.current(2), null);
  assert.throws(() => batches.start(2, { ...request(), retryOf: current.batchId }));
  batches.start(1, { ...request(), retryOf: current.batchId });
  await tick();
  assert.deepEqual(calls.slice(3), ['antigravity']);
});

// B-2076 (owner 2026-12-19): OpenCode moved 1.19.5 -> 1.19.6 while 2.6.4 was advertised.
test('a job that lands below the advertised target is not reported as a plain success', async () => {
  const { batches } = fixture({
    inspect: async id => version(id, id === 'opencode'
      ? { installedVersion: '1.19.5', latestVersion: '2.6.4' } : { upToDate: true }),
    settle: async id => ({ ...job(id), fromVersion: '1.19.5', toVersion: '1.19.6' }),
    installed: async () => '1.19.6',
  });
  batches.start(1, request());
  await tick();
  const row = batches.current(1)!.rows.find(r => r.provider === 'opencode')!;
  assert.equal(row.status, 'updated');
  assert.equal(row.reason, 'target_not_reached');
  assert.equal(row.toVersion, '1.19.6');
  assert.equal(row.targetVersion, '2.6.4');
});

test('a job that reaches the advertised target is a plain success with its target recorded', async () => {
  const { batches } = fixture({ inspect: async id => version(id, id === 'claude' ? {} : { upToDate: true }) });
  batches.start(1, request());
  await tick();
  const row = batches.current(1)!.rows.find(r => r.provider === 'claude')!;
  assert.deepEqual([row.status, row.reason, row.targetVersion], ['updated', null, '2.0.0']);
});

// B-2038 G4b: the target comes from the descriptor cell `batchTargetsLatest`, not a dsh literal.
test('every row records the probed latest as its target, except dsh whose latest is a reference', async () => {
  const expected: Record<string, string | null> = {
    claude: '3.0.0', opencode: '3.0.0', codex: '3.0.0', antigravity: '3.0.0', cursor: '3.0.0', dsh: null,
  };
  const { batches } = fixture({ inspect: async id => version(id, { latestVersion: '3.0.0', upToDate: true }) });
  batches.start(1, request());
  await tick();
  const rows = batches.current(1)!.rows;
  assert.deepEqual(rows.map(r => r.provider), [...BATCH_HARNESS_IDS]);
  for (const row of rows) {
    assert.ok(row.provider in expected, `${row.provider}: list its expected target`);
    assert.equal(row.targetVersion, expected[row.provider], row.provider);
  }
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
  assert.deepEqual(calls, BATCH_HARNESS_IDS);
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
      if (id === BATCH_HARNESS_IDS[0]) throw new AppError('private', { code: 'CONFIRMATION_REQUIRED', statusCode: 409 });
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
  assert.deepEqual(BATCH_HARNESS_IDS, ['antigravity', 'codex', 'claude', 'dsh', 'opencode']);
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

test('maintenance current and start endpoints are mounted and reject forged requests', async () => {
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
  assert.deepEqual(calls.slice(5), [BATCH_HARNESS_IDS[1], BATCH_HARNESS_IDS[3]]);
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
    assert.equal(batches.current(1)!.rows.find(r => r.provider === 'dsh')?.status, same ? 'unchanged' : 'updated');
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
  assert.deepEqual(sortByHarnessOrder(OWNER_TOGGLEABLE_HARNESS_IDS), [...BATCH_HARNESS_IDS], 'the owner list is the update-all list');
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

/** Per-provider deferred settlement so a test decides when each row finishes. */
function gates() {
  const map = new Map(BATCH_HARNESS_IDS.map(id => [id, Promise.withResolvers<void>()]));
  return { open: (id: string) => map.get(id)!.resolve(), wait: (id: string) => map.get(id)!.promise };
}

test('owner 2026-12-19: every eligible row runs together, admitted one at a time in fixed order', async () => {
  const g = gates();
  const inspected = gates();
  let inFlight = 0;
  let peak = 0;
  const { batches, calls } = fixture({
    // Inspections finish in reverse order; admission order must still follow the fixed list.
    inspect: async id => { await inspected.wait(id); return version(id); },
    launch: async id => {
      peak = Math.max(peak, ++inFlight);
      await tick();
      inFlight--;
      return job(id);
    },
    settle: async id => { await g.wait(id); return job(id); },
  });
  batches.start(1, request());
  for (const id of [...BATCH_HARNESS_IDS].reverse()) { inspected.open(id); await tick(); }
  for (let i = 0; i < 12; i++) await tick();
  assert.deepEqual(calls, BATCH_HARNESS_IDS, 'admission in the fixed order');
  assert.equal(peak, 1, 'launch never overlaps');
  const running = batches.current(1)!;
  assert.deepEqual(running.rows.map(r => r.status), BATCH_HARNESS_IDS.map(() => 'running'));
  assert.equal(running.status, 'running');
  for (const id of BATCH_HARNESS_IDS) g.open(id);
  await tick();
  assert.equal(batches.current(1)!.status, 'finished');
});

test('parallel=1 keeps the old one-by-one behaviour; parallel=2 keeps the rest queued', async () => {
  for (const width of [1, 2]) {
    const g = gates();
    const { batches, calls } = fixture({
      parallel: () => width, settle: async id => { await g.wait(id); return job(id); },
    });
    batches.start(1, request());
    await tick();
    assert.deepEqual(calls, BATCH_HARNESS_IDS.slice(0, width));
    const statuses = batches.current(1)!.rows.map(r => r.status);
    assert.deepEqual(statuses.slice(width), BATCH_HARNESS_IDS.slice(width).map(() => 'queued'));
    g.open(BATCH_HARNESS_IDS[0]);
    await tick();
    assert.deepEqual(calls, BATCH_HARNESS_IDS.slice(0, width + 1));
    for (const id of BATCH_HARNESS_IDS) g.open(id);
    await tick();
    assert.equal(batches.current(1)!.status, 'finished');
    assert.ok(batches.current(1)!.rows.every(r => r.status === 'updated'));
  }
});

test('a row throwing in inspect, launch or settle never cancels the others nor leaves the batch running', async () => {
  const { batches, calls } = fixture({
    inspect: async id => { if (id === 'opencode') throw new Error('probe'); return version(id); },
    launch: async id => { if (id === 'codex') throw new Error('launch'); return job(id); },
    settle: async id => { if (id === 'antigravity') throw new Error('settle'); return job(id); },
  });
  batches.start(1, request());
  await tick();
  const done = batches.current(1)!;
  assert.equal(done.status, 'finished');
  assert.deepEqual(done.rows.map(r => r.status), ['failed', 'failed', 'updated', 'updated', 'failed']);
  assert.deepEqual(calls, ['antigravity', 'codex', 'claude', 'dsh']);
  assert.doesNotThrow(() => batches.start(1, request()));
});

test('losing the owner mid-admission stops only the later launches', async () => {
  let owner = true;
  const { batches, calls } = fixture({
    owner: () => owner,
    launch: async id => { owner = false; return job(id); },
  });
  batches.start(1, request());
  await tick();
  const rows = batches.current(1)!.rows;
  assert.deepEqual(calls, [BATCH_HARNESS_IDS[0]]);
  assert.equal(rows[0].status, 'updated');
  assert.ok(rows.slice(1).every(r => r.reason === 'owner_lost'));
});

test('individual updates stay refused until the last parallel row settles', async () => {
  const g = gates();
  const { batches } = fixture({ settle: async id => { await g.wait(id); return job(id); } });
  batches.start(1, request());
  await tick();
  for (const id of BATCH_HARNESS_IDS.slice(0, -1)) g.open(id);
  await tick();
  await assert.rejects(batches.individual(async () => job('codex')));
  assert.equal(batches.current(1)!.status, 'running');
  g.open(BATCH_HARNESS_IDS.at(-1)!);
  await tick();
  await batches.individual(async () => ({ cleared: true }));
});

test('NASSAJ_HARNESS_BATCH_PARALLEL: unset is all rows, valid is capped, invalid falls back to 1 with a warning', async () => {
  const { batchParallelism } = await import('./update-batch-runtime.js');
  const all = BATCH_HARNESS_IDS.length;
  for (const [raw, want, warned] of [[undefined, all, false], ['', all, false], ['1', 1, false], ['3', 3, false],
    ['99', all, false], ['0', 1, true], ['-2', 1, true], ['2.5', 1, true], ['two', 1, true]] as const) {
    const warnings: object[] = [];
    assert.equal(batchParallelism(raw, (_tag, detail) => warnings.push(detail)), want, String(raw));
    assert.equal(warnings.length, warned ? 1 : 0, String(raw));
    if (warned) assert.equal(JSON.stringify(warnings).includes(String(raw)), false, 'value never logged');
  }
});

test('an active admin starts a batch under their own identity and demotion stops all later launches', async () => {
  const { initializeDatabase, userDb } = await import('@/modules/database/index.js');
  const { canManageHarnessBatch } = await import('./update-batch-runtime.js');
  await initializeDatabase();
  const admin = userDb.createUser('batch_admin', 'hash', 'admin');
  const actors: number[] = [];
  const { batches, calls } = fixture({
    owner: canManageHarnessBatch,
    launch: async (id, actor) => {
      actors.push(actor);
      userDb.setRole(admin.id, 'user');
      return job(id);
    },
  });
  assert.equal(batches.start(admin.id, request()).status, 'running');
  await tick();
  const result = batches.current(admin.id)!;
  assert.equal(result.status, 'finished');
  assert.deepEqual(actors, [admin.id]);
  assert.deepEqual(calls, [BATCH_HARNESS_IDS[0]]);
  assert.equal(result.rows[0].status, 'updated');
  assert.equal(result.rows.length, BATCH_HARNESS_IDS.length);
  assert.ok(result.rows.slice(1).every(row => row.status === 'skipped' && row.reason === 'owner_lost'));
  assert.throws(() => batches.start(admin.id, request()), { code: 'FORBIDDEN' });
});

test('update all reports an unverified store at admission and backup without exposing process details', async () => {
  const code = 'STORE_ACCESS_UNPROVABLE';
  const details = { uncheckedProcesses: [{ pid: 123, comm: 'private', reason: 'fd_unreadable' as const }] };
  const { batches, calls } = fixture({
    launch: async id => {
      if (id === 'codex') throw new AppError('private', { code, statusCode: 423, details });
      return job(id);
    },
    settle: async id => id === 'opencode'
      ? { ...job(id, 'failed'), error: { code, message: 'private', uncheckedProcessCount: 2 } }
      : job(id),
  });
  batches.start(1, request());
  await tick();
  const batch = batches.current(1)!;
  assert.equal(JSON.stringify(batch).includes('private'), false);
  const failed = batch.rows.filter(row => row.status === 'failed');
  assert.deepEqual(failed.map(row => row.reason), ['store_processes_unchecked', 'store_processes_unchecked']);
  batches.start(1, { ...request(), retryOf: batch.batchId });
  await tick();
  assert.deepEqual(calls.slice(BATCH_HARNESS_IDS.length), ['codex', 'opencode']);
});

test('store privacy refusals stay distinct from unknown failures and rollback outcomes', async () => {
  const error = { code: 'STORE_ACCESS_UNPROVABLE', message: 'private' };
  const { batches } = fixture({
    launch: async id => {
      if (id === 'codex') throw new AppError('private', { code: error.code, statusCode: 423 });
      if (id === 'claude') throw new AppError('private', { code: 'unknown' });
      return job(id);
    },
    settle: async id => ({
      ...job(id, id === 'dsh' ? 'rollback_failed' : id === 'antigravity' ? 'rolled_back' : 'failed'), error,
    }),
  });
  batches.start(1, request());
  await tick();
  assert.deepEqual(Object.fromEntries(batches.current(1)!.rows.map(r => [r.provider, r.reason])), {
    codex: 'store_access_unprovable', opencode: 'store_access_unprovable', claude: 'failed',
    antigravity: 'rolled_back', dsh: 'rollback_failed',
  });
});
