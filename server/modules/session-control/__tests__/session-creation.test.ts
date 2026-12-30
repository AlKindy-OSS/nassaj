/** T-2294: one user invocation, six independent launches, same-key status across restarts. */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, getConnection, initializeDatabase, messageCoordinationDb, stopReconcileScheduler } from '@/modules/database/index.js';
import { createNormalizedMessage } from '@/shared/utils.js';
// eslint-disable-next-line boundaries/dependencies -- use the real migration on an isolated in-memory connection.
import { migrateSessionCreation } from '@/modules/database/session-creation.migration.js';
// eslint-disable-next-line boundaries/dependencies -- reopen the fixture using the real repository without the singleton.
import { createSessionCreationLedger } from '@/modules/database/repositories/session-creation.db.js';

import {
  configureCreation, handleCreation, type CreationDependencies, type CreationDispatch, type CreationRun,
} from '../session-creation.js';

const run: CreationRun = {
  userId: 7, principal: { id: 7, authenticationKind: 'session', authorizationGeneration: 1 },
  liveSessionId: () => 'source', originDenial: () => null, permissionMode: 'default',
};
const task = { provider: 'claude', model: 'opus', prompt: 'private text' };
const single = { request_id: 'first', task };
const six = { request_id: 'batch', tasks: Array.from({ length: 6 }, (_, i) => ({
  ...task, prompt: 'private text ' + i, ...(i % 2 ? { provider: 'codex', model: 'gpt' } : {}),
})) };

function boot(db: Database.Database, overrides: Partial<CreationDependencies> = {}) {
  migrateSessionCreation(db);
  configureCreation({
    ledger: createSessionCreationLedger(() => db), isPrincipalCurrent: () => true,
    authorize: () => true, validateModel: () => true, timeoutMs: 25, audit() {},
    readDelivery: scope => ({ ...scope, acceptedAt: 'proof', lifecycleStatus: 'started', verdictJson: null }),
    dispatch: async (job) => { job.onCreated('new'); job.onAccepted('new'); },
    ...overrides,
  });
}

async function call(input: unknown, context = run, name = 'create_session', error = false) {
  const reply = await handleCreation(name, input, context);
  assert.equal(reply.isError, error, reply.content[0].text);
  return JSON.parse(reply.content[0].text);
}

test('six launches overlap, isolate failures, and concurrent retries/restart never launch again', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const jobs: CreationDispatch[] = [];
  const dispatch = async (job: CreationDispatch) => { jobs.push(job); };
  let lateProof = false;
  boot(db, { dispatch, readDelivery: scope => (scope.sessionId === 'child-1' && !lateProof) ? undefined
    : { ...scope, acceptedAt: 'proof', lifecycleStatus: 'started', verdictJson: null } });
  const first = call(six, run, 'create_sessions');
  const replay = await call(six, run, 'create_sessions');
  assert.equal(jobs.length, 6);
  assert.equal(new Set(jobs.map(job => job.clientMsgId)).size, 6);
  assert.deepEqual(replay.results.map((r: any) => r.status), Array(6).fill('pending'));
  jobs[0].onFailed('model_unavailable');
  jobs[1].onCreated('child-1');
  for (let i = 2; i < jobs.length; i++) {
    jobs[i].onCreated('child-' + i);
    jobs[i].onAccepted('child-' + i);
  }
  const { results } = await first;
  assert.deepEqual(results.map((r: any) => r.status), ['failed', 'created', 'accepted', 'accepted', 'accepted', 'accepted']);
  assert.equal(results[0].code, 'model_unavailable');
  assert.equal(results[1].address, 'nassaj:child-1');
  jobs[1].onAccepted('wrong');
  jobs[1].onCompleted();
  assert.equal((await call(six, run, 'create_sessions')).results[1].status, 'created');
  lateProof = true;
  jobs[1].onAccepted('child-1');
  jobs[1].onCompleted();
  jobs[1].onFailed('dispatch_failed');
  const restarted = new Database(db.serialize());
  t.after(() => restarted.close());
  boot(restarted, { dispatch });
  const after = await call(six, run, 'create_sessions');
  assert.equal(after.results[1].status, 'completed');
  assert.equal(after.results[1].session_id, 'child-1');
  assert.equal(jobs.length, 6);
  assert.equal(restarted.serialize().includes(Buffer.from(task.prompt)), false);
});

test('request_id binds method, task count, order and every prompt, scoped by actor and source', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let starts = 0;
  boot(db, { dispatch: async (job) => { starts++; job.onCreated('c-' + starts); job.onAccepted('c-' + starts); } });
  const pair = { ...six, tasks: six.tasks.slice(0, 2) };
  await call(pair, run, 'create_sessions');
  for (const tasks of [six.tasks, pair.tasks.slice(0, 1), [...pair.tasks].reverse(), [task, pair.tasks[1]]]) {
    assert.equal((await call({ ...pair, tasks }, run, 'create_sessions', true)).code, 'request_conflict');
  }
  assert.equal((await call({ ...single, request_id: pair.request_id }, run, 'create_session', true)).code, 'request_conflict');
  await call(pair, { ...run, liveSessionId: () => 'other' }, 'create_sessions');
  await call(pair, { ...run, userId: 8, principal: { authenticationKind: 'session', id: 8, authorizationGeneration: 1 } }, 'create_sessions');
  assert.equal(starts, 6);
});

test('principal, origin, source, permission and strict schema fail closed before any reservation', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  boot(db);
  for (const principal of [null, {}, { id: 7, authenticationKind: 'session' },
    ...['internal_service', 'ck', 'device_session', 'platform_unverified'].map(authenticationKind =>
      ({ authenticationKind, id: 7, authorizationGeneration: 1 })),
    { id: 8, authenticationKind: 'session', authorizationGeneration: 1 }]) {
    await call(single, { ...run, principal }, 'create_session', true);
  }
  await call(single, { ...run, originDenial: () => 'hop_denied' }, 'create_session', true);
  await call(single, { ...run, liveSessionId: () => null }, 'create_session', true);
  for (const input of [{ ...single, userId: 8 }, { ...single, task: { ...task, cwd: '/' } },
    { ...single, request_id: '' }, { ...single, task: { ...task, prompt: '  ' } }]) {
    assert.equal((await call(input, run, 'create_session', true)).code, 'invalid_input');
  }
  await call({ ...six, tasks: [...six.tasks, task] }, run, 'create_sessions', true);
  boot(db, { authorize: () => false });
  await call(single, run, 'create_session', true);
  boot(db, { isPrincipalCurrent: () => { throw new Error('private'); } });
  await call(single, run, 'create_session', true);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM session_creation_ledger').get(), { n: 0 });
});

test('recheck current identity per item, inside dispatch and before returning any session id', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let current = true;
  let launches = 0;
  boot(db, { isPrincipalCurrent: () => current, dispatch: async (job) => {
    launches++;
    job.onCreated('new');
    current = false;
    await Promise.resolve();
    assert.equal(job.isAuthorized(), false);
    job.onFailed('identity_changed');
  } });
  const refused = await call(six, run, 'create_sessions', true);
  assert.equal(refused.code, 'identity_changed');
  assert.equal(launches, 1);
  current = true;
  const replay = await call(six, run, 'create_sessions');
  assert.equal(replay.results.every((item: any) => item.status === 'failed'), true);
  assert.equal(launches, 1);
});

test('timeout returns pending, records late receipt, handles exhausted capacity and does not relaunch', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const jobs: CreationDispatch[] = [];
  boot(db, { dispatch: async (job) => { jobs.push(job); await new Promise(() => {}); } });
  const initial = await call(six, run, 'create_sessions');
  assert.equal(initial.results[0].status, 'pending');
  assert.equal((await call(single, run, 'create_session', true)).code, 'rate_limited');
  jobs[0].onCreated('later');
  jobs[0].onAccepted('later');
  const repeated = await call(six, run, 'create_sessions');
  assert.equal(repeated.results[0].status, 'accepted');
  assert.equal(repeated.results[0].address, 'nassaj:later');
  assert.equal(jobs.length, 6);
  await call(single);
  assert.equal(jobs.length, 7);
});

test('a restarted service reconciles only the bound message and records terminal provider failure after acceptance', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let id = '';
  boot(db, { dispatch: async job => {
    id = job.clientMsgId;
    job.onCreated('child');
    job.onFailed('acceptance_unconfirmed');
  } });
  assert.equal((await call(single)).results[0].status, 'created');
  const reopened = new Database(db.serialize());
  t.after(() => reopened.close());
  const scope = { clientMsgId: id, provider: 'claude', sessionId: 'child', userId: 7 };
  const receipt = { ...scope, acceptedAt: new Date().toISOString(), lifecycleStatus: 'started', verdictJson: null as string | null };
  for (const wrong of [{ clientMsgId: 'wrong' }, { provider: 'codex' }, { sessionId: 'other' }, { steerStatus: 'queued' }]) {
    boot(reopened, { readDelivery: () => ({ ...receipt, ...wrong }) });
    assert.equal((await call(single)).results[0].status, 'created');
  }
  boot(reopened, { readDelivery: (query) => { assert.deepEqual(query, scope); return receipt; } });
  assert.equal((await call(single)).results[0].status, 'accepted');
  receipt.lifecycleStatus = 'terminal';
  receipt.verdictJson = JSON.stringify({ ...scope, kind: 'complete', exitCode: 2 });
  const failed = (await call(single)).results[0];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.accepted, true);
  assert.equal(failed.completed, false);
  assert.equal(failed.code, 'provider_failed');
});

test('device session actor, exact session binding, no unproven acceptance or completion', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const device = { ...run, principal: { authenticationKind: 'device_session', userId: 7,
    deviceSessionId: 'dev', slotId: 'slot', deviceGeneration: 1, authorizationGeneration: 1 } };
  boot(db, { readDelivery: () => undefined, dispatch: async job => {
    job.onCreated('source');
    job.onCreated('invalid/id');
    job.onCreated('valid');
    job.onAccepted('valid');
    job.onCompleted();
  } });
  const result = (await call(single, device)).results[0];
  assert.equal(result.session_id, 'valid');
  assert.equal(result.status, 'created');
  assert.equal(result.accepted, false);
});

test('replay needs explicit success and a clean exit on both providers, using real stored ingress verdicts', async t => {
  const dir = await mkdtemp(path.join(process.env.NASSAJ_TEST_TMP ?? tmpdir(), 'creation-verdict-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  t.after(async () => {
    stopReconcileScheduler();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.DATABASE_PATH = path.join(dir, 'db.sqlite');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  const db = getConnection();
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (7, 'fixture', 'hash', 'user')").run();
  const cases = [
    [{}, 'accepted'], [{ exitCode: 0 }, 'accepted'], [{ success: true }, 'accepted'],
    [{ success: false, exitCode: 1, hookStopped: true }, 'failed'], [{ kind: 'error' }, 'failed'],
    [{ success: true, exitCode: 0 }, 'completed'],
  ] as const;
  let launches = 0;
  for (const provider of ['claude', 'codex'] as const) {
    for (const [fields, expected] of cases) {
      const sessionId = 's-' + launches;
      const input = { request_id: sessionId, task: { ...task, provider } };
      let terminal: () => void = () => assert.fail('missing launch');
      boot(db, { readDelivery: scope => messageCoordinationDb.readDelivery(scope), dispatch: async job => {
        launches++;
        const scope = { clientMsgId: job.clientMsgId, userId: job.userId, provider, sessionId };
        messageCoordinationDb.claim({ ...scope, canonicalContent: task.prompt, coordinationLevel: 'direct' });
        messageCoordinationDb.markStarted(scope);
        job.onCreated(sessionId);
        job.onAccepted(sessionId);
        const frame = createNormalizedMessage({ kind: 'complete', sessionId, provider, ...fields,
          ...(provider === 'codex' ? { actualSessionId: sessionId } : {}) });
        terminal = () => messageCoordinationDb.recordVerdict(scope, 'terminal', {
          ...frame, coordinationLevel: 'direct', clientMsgId: job.clientMsgId, sameClientMsgIdRetryable: false,
        });
      } });
      assert.equal((await call(input)).results[0].status, 'accepted');
      assert.equal((await call(input)).results[0].status, 'accepted', 'EOF without a terminal frame is not success');
      terminal();
      assert.equal((await call(input)).results[0].status, expected, provider + ' ' + JSON.stringify(fields));
    }
  }
  assert.equal(launches, 12);
});
