import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import express from 'express';

import { closeConnection, getConnection, initializeDatabase, messageCoordinationDb, scheduledMessagesDb } from '@/modules/database/index.js';

import { createScheduledTurnDispatcher } from './scheduled-messages.dispatch.js';
import { createScheduledMessagesRouter } from './scheduled-messages.routes.js';
import { createScheduledMessagesService, ScheduledMessageError } from './scheduled-messages.service.js';

const USER_ID = 1919;
const SESSION_ID = 'scheduled-repository-session';
let previousDatabasePath: string | undefined;
let testDirectory: string;

before(async () => {
  previousDatabasePath = process.env.DATABASE_PATH;
  testDirectory = await mkdtemp(path.join(tmpdir(), 'nassaj-scheduled-messages-test-'));
  process.env.DATABASE_PATH = path.join(testDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  closeConnection();
  await initializeDatabase();
  const db = getConnection();
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (?, 'scheduled-test-user', 'x')").run(USER_ID);
  db.prepare("INSERT OR IGNORE INTO sessions (session_id, provider, isArchived) VALUES (?, 'codex', 0)").run(SESSION_ID);
});

after(async () => {
  closeConnection();
  if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabasePath;
  await rm(testDirectory, { recursive: true, force: true });
});

function insertDue(overrides: { id?: string; status?: string; attempts?: number; leaseToken?: string | null; leaseExpiresAt?: string | null } = {}) {
  const id = overrides.id ?? randomUUID();
  getConnection().prepare(`INSERT INTO scheduled_messages
    (id, user_id, session_id, content, options_json, scheduled_for, available_at, status, attempts,
     lease_token, lease_expires_at)
    VALUES (?, ?, ?, 'due', '{}', ?, ?, ?, ?, ?, ?)`)
    .run(id, USER_ID, SESSION_ID, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', overrides.status ?? 'pending',
      overrides.attempts ?? 0, overrides.leaseToken ?? null, overrides.leaseExpiresAt ?? null);
  return id;
}

async function legacyScheduleApi(provider: string) {
  const db = getConnection();
  db.prepare('DELETE FROM scheduled_messages').run();
  db.prepare('UPDATE sessions SET provider = ? WHERE session_id = ?').run(provider, SESSION_ID);
  const deliveries: unknown[] = [];
  const service = createScheduledMessagesService({
    repository: scheduledMessagesDb,
    getActiveUser: id => ({ id, role: 'user', authorization_generation: 1 }),
    getSessionProvider: () => provider,
    sessionExists: id => id === SESSION_ID,
    canWriteSession: (_, id) => id === USER_ID,
    audit() {},
    dispatch: createScheduledTurnDispatcher({
      getSession: () => ({ provider, project_path: '/fixture' }),
      createWriter: () => ({ send(_payload: unknown) {} }),
      isAcceptanceFrame: () => false,
      acquireWriterLease: async () => ({ release() {} }),
      async dispatchProviderCommand(_type, data, writer) {
        deliveries.push(data.options);
        writer.send({ kind: 'complete', success: true });
      },
    }),
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { user: { id: USER_ID } }); next(); });
  app.use('/api/scheduled-messages', createScheduledMessagesRouter(service));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/scheduled-messages`;
  const patch = (id: string, body: object) => fetch(`${url}/${id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const close = async () => {
    await service.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.prepare("UPDATE sessions SET provider = 'codex' WHERE session_id = ?").run(SESSION_ID);
  };
  return { url, patch, service, deliveries, close };
}

const preserved = { model: 'model-1', permissionMode: 'plan', mode: 'agent', excerptInclude: ['source-1'] };
for (const item of [
  { provider: 'opencode', old: { effort: 'medium', coordinationLevel: 'delegate_review' },
    fixed: { coordinationLevel: 'delegate_review' }, runtime: { coordinationLevel: 'delegate_review' } },
  { provider: 'antigravity', old: { effort: 'medium' }, fixed: {}, runtime: { coordinationLevel: 'delegate' } },
  { provider: 'dsh', old: { effort: 'high', coordinationLevel: 'delegate' },
    fixed: { effort: 'high', coordinationLevel: 'direct' }, runtime: { reasoningEffort: 'high', coordinationLevel: 'direct' } },
  // B-2043: Codex offers no plan mode, so the saved `plan` is refused first and repaired with the effort.
  { provider: 'codex', old: { effort: 'max', coordinationLevel: 'direct' }, code: 'unsupported_permission_mode',
    fixed: { effort: 'xhigh', coordinationLevel: 'direct', permissionMode: 'acceptEdits' },
    runtime: { reasoningEffort: 'xhigh', coordinationLevel: 'direct', permissionMode: 'acceptEdits' } },
]) {
  test(`B-2017: ${item.provider} legacy edit and retry need explicit correction before one delivery`, async t => {
    const api = await legacyScheduleApi(item.provider);
    t.after(api.close);
    const id = insertDue();
    const options = { ...preserved, ...item.old };
    getConnection().prepare('UPDATE scheduled_messages SET options_json = ? WHERE id = ?').run(JSON.stringify(options), id);
    const code = item.code ?? (item.provider === 'dsh' ? 'unsupported_coordination' : 'unsupported_effort');
    const edit = await api.patch(id, { content: 'edited' });
    assert.equal(edit.status, 400);
    assert.equal((await edit.json()).code, code);
    for (const suffix of ['?status=pending', `?sessionId=${SESSION_ID}&status=pending`]) {
      const list = await fetch(api.url + suffix);
      const [message] = (await list.json()).messages;
      assert.equal(message.provider, item.provider);
      assert.deepEqual(message.options, options);
      assert.equal(message.invalidOptions, undefined);
      assert.equal(message.content, 'due');
    }
    await api.service.tick();
    assert.deepEqual(api.deliveries, []);
    const failed = scheduledMessagesDb.getOwned(id, USER_ID);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.lastErrorCode, code);
    const retry = await api.patch(id, {});
    assert.equal(retry.status, 400);
    assert.equal((await retry.json()).code, code);
    assert.deepEqual(scheduledMessagesDb.getOwned(id, USER_ID), failed);
    const corrected = { ...preserved, ...item.fixed };
    const repaired = await api.patch(id, { options: corrected });
    assert.equal(repaired.status, 200);
    assert.deepEqual((await repaired.json()).message.options, corrected);
    await api.service.tick();
    await api.service.tick();
    assert.deepEqual(api.deliveries, [{ ...preserved, ...item.runtime, sessionId: SESSION_ID, cwd: '/fixture',
      clientMsgId: `scheduled:${id}` }]);
    assert.equal(scheduledMessagesDb.getOwned(id, USER_ID)?.status, 'sent');
  });
}

test('B-2017: a valid retry keeps all choices and a corrected edit keeps its new delivery time', async t => {
  const api = await legacyScheduleApi('dsh');
  t.after(api.close);
  const options = { ...preserved, coordinationLevel: 'direct', effort: 'max' };
  const valid = insertDue({ status: 'failed', attempts: 2 });
  const setOptions = getConnection().prepare('UPDATE scheduled_messages SET options_json = ? WHERE id = ?');
  setOptions.run(JSON.stringify(options), valid);
  const retry = await api.patch(valid, {});
  assert.equal(retry.status, 200);
  assert.deepEqual((await retry.json()).message.options, options);
  const legacy = insertDue();
  setOptions.run(JSON.stringify({ ...options, coordinationLevel: 'delegate', effort: 'medium' }), legacy);
  const scheduledFor = new Date(Date.now() + 120_000).toISOString();
  const edited = await api.patch(legacy, { content: 'updated', scheduledFor, options });
  assert.equal(edited.status, 200);
  const { message } = await edited.json();
  assert.equal(message.content, 'updated');
  assert.equal(message.scheduledFor, scheduledFor);
  assert.deepEqual(message.options, options);
  await api.service.tick();
  assert.deepEqual(api.deliveries, [{ ...preserved, coordinationLevel: 'direct', reasoningEffort: 'max',
    sessionId: SESSION_ID, cwd: '/fixture', clientMsgId: `scheduled:${valid}` }]);
  assert.equal(scheduledMessagesDb.getOwned(legacy, USER_ID)?.status, 'pending');
});

test('B-2017: unknown fields never reach the list, the retry queue or a provider', async t => {
  const api = await legacyScheduleApi('claude');
  t.after(api.close);
  const id = insertDue();
  getConnection().prepare('UPDATE scheduled_messages SET options_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...preserved, unrecognized: 'private' }), id);
  const list = await fetch(api.url);
  const [message] = (await list.json()).messages;
  assert.equal(message.invalidOptions, true);
  assert.deepEqual(message.options, {});
  await api.service.tick();
  const retry = await api.patch(id, {});
  assert.equal(retry.status, 400);
  assert.equal((await retry.json()).code, 'unsupported_option');
  assert.equal(scheduledMessagesDb.getOwned(id, USER_ID)?.status, 'failed');
  assert.deepEqual(api.deliveries, []);
});

test('CAS claim grants a due message to only one worker before lease expiry', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue();
  const now = '2026-09-03T09:00:00.000Z';

  const workerA = scheduledMessagesDb.claimDue(now, 60_000);
  const workerB = scheduledMessagesDb.claimDue(now, 60_000);

  assert.equal(workerA?.id, id);
  assert.ok(workerA?.leaseToken);
  assert.equal(workerA?.attempts, 1);
  assert.equal(workerB, null, 'a live lease was claimed by a second worker');
});

test('restart recovery reclaims only an expired lease and rejects stale settlement', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue({
    status: 'running', attempts: 1, leaseToken: 'lease-before-crash',
    leaseExpiresAt: '2026-09-03T08:59:59.000Z',
  });

  const recovered = scheduledMessagesDb.claimDue('2026-09-03T09:00:00.000Z', 60_000);
  assert.equal(recovered?.id, id);
  assert.equal(recovered?.attempts, 2);
  assert.notEqual(recovered?.leaseToken, 'lease-before-crash');
  assert.equal(scheduledMessagesDb.settle(id, 'lease-before-crash', { success: true, retryable: false }), false);
  assert.equal(scheduledMessagesDb.settle(id, recovered!.leaseToken!, { success: true, retryable: false }), true);
  assert.equal(scheduledMessagesDb.getOwned(id, USER_ID)?.status, 'sent');
});

test('restart recovery terminalizes an expired final attempt instead of leaving it running forever', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue({
    status: 'running', attempts: 3, leaseToken: 'final-attempt-before-crash',
    leaseExpiresAt: '2026-09-03T08:59:59.000Z',
  });

  const failed = scheduledMessagesDb.failExpiredExhausted('2026-09-03T09:00:00.000Z');

  assert.deepEqual(failed.map((message) => message.id), [id]);
  const stored = scheduledMessagesDb.getOwned(id, USER_ID);
  assert.equal(stored?.status, 'failed');
  assert.equal(stored?.lastErrorCode, 'lease_expired');
  assert.equal(stored?.leaseToken, null);
  assert.equal(scheduledMessagesDb.claimDue('2036-09-03T09:00:00.000Z', 60_000), null);
});

test('retryable settlement is not reclaimable before its persisted backoff expires', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue();
  const claimed = scheduledMessagesDb.claimDue('2026-09-03T09:00:00.000Z', 60_000);
  assert.equal(claimed?.id, id);
  assert.equal(scheduledMessagesDb.settle(id, claimed!.leaseToken!, {
    success: false,
    retryable: true,
    errorCode: 'provider_busy',
    retryAt: '2026-09-03T09:00:30.000Z',
  }), true);

  assert.equal(scheduledMessagesDb.claimDue('2026-09-03T09:00:29.999Z', 60_000), null);
  const retried = scheduledMessagesDb.claimDue('2026-09-03T09:00:30.000Z', 60_000);
  assert.equal(retried?.id, id);
  assert.equal(retried?.attempts, 2);
});

test('B-1390: a maintenance refusal gives back its attempt even on the last one', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue({ attempts: 2 });
  const claimed = scheduledMessagesDb.claimDue('2026-09-03T09:00:00.000Z', 60_000);
  assert.equal(claimed?.attempts, 3, 'this claim spends the final attempt');
  assert.equal(scheduledMessagesDb.settle(id, claimed!.leaseToken!, {
    success: false, retryable: true, errorCode: 'update_maintenance_active',
    retryAt: '2026-09-03T09:01:00.000Z', refundAttempt: true,
  }), true);

  const row = scheduledMessagesDb.getOwned(id, USER_ID);
  assert.equal(row?.status, 'pending', 'a maintenance refusal must not fail the row');
  assert.equal(row?.attempts, 2);
  assert.equal(row?.sentAt, null);
  const retried = scheduledMessagesDb.claimDue('2026-09-03T09:01:00.000Z', 60_000);
  assert.equal(retried?.id, id);
  assert.equal(retried?.attempts, 3);
});

test('B-1390: a pending row with exhausted attempts never blocks later rows of its session', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  // The state a non-atomic settle could leave behind: pending, attempts = max.
  insertDue({ attempts: 3 });
  const laterId = randomUUID();
  getConnection().prepare(`INSERT INTO scheduled_messages
    (id, user_id, session_id, content, options_json, scheduled_for, available_at)
    VALUES (?, ?, ?, 'later', '{}', ?, ?)`)
    .run(laterId, USER_ID, SESSION_ID, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');

  const claimed = scheduledMessagesDb.claimDue('2026-09-03T09:00:00.000Z', 60_000);

  assert.equal(claimed?.id, laterId, 'an exhausted pending row must not be the session head');
});

test('B-1390: a retryable refusal on the last attempt settles straight to failed', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue({ attempts: 2 });
  const claimed = scheduledMessagesDb.claimDue('2026-09-03T09:00:00.000Z', 60_000);
  assert.equal(scheduledMessagesDb.settle(id, claimed!.leaseToken!, {
    success: false, retryable: true, errorCode: 'provider_busy', retryAt: '2026-09-03T09:01:00.000Z',
  }), true);
  const row = scheduledMessagesDb.getOwned(id, USER_ID);
  assert.equal(row?.status, 'failed');
  assert.equal(row?.attempts, 3);
});

test('B-1390: refundAttempt is ignored unless the row goes back to pending', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue();
  const claimed = scheduledMessagesDb.claimDue('2026-09-03T09:00:00.000Z', 60_000);
  assert.equal(scheduledMessagesDb.settle(id, claimed!.leaseToken!, {
    success: true, retryable: false, refundAttempt: true,
  }), true);
  assert.equal(scheduledMessagesDb.getOwned(id, USER_ID)?.attempts, 1);
});

test('terminal failure leaves no path for a later worker to reclaim the row', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue();
  const claimed = scheduledMessagesDb.claimDue('2026-09-03T09:00:00.000Z', 60_000);
  assert.equal(claimed?.id, id);
  assert.equal(scheduledMessagesDb.settle(id, claimed!.leaseToken!, {
    success: false, retryable: false, errorCode: 'actor_revoked',
  }), true);

  assert.equal(scheduledMessagesDb.getOwned(id, USER_ID)?.status, 'failed');
  assert.equal(scheduledMessagesDb.claimDue('2036-09-03T09:00:00.000Z', 60_000), null);
});

test('cancel and update lose safely once a concurrent worker has claimed the row', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue();
  const claimed = scheduledMessagesDb.claimDue('2026-09-03T09:00:00.000Z', 60_000);
  assert.equal(claimed?.id, id);

  assert.equal(scheduledMessagesDb.cancelOwned(id, USER_ID), 'conflict');
  assert.equal(scheduledMessagesDb.updateOwned(id, USER_ID, {
    content: 'changed after claim', options: {}, scheduledFor: '2026-09-04T09:00:00.000Z',
  }), null);
  assert.equal(scheduledMessagesDb.getOwned(id, USER_ID)?.content, 'due');
  assert.equal(scheduledMessagesDb.settle(id, claimed!.leaseToken!, { success: true, retryable: false }), true);
});

test('repository ownership predicates prevent cross-user read, update, and cancel', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const id = insertDue();
  const otherUser = USER_ID + 1;

  assert.equal(scheduledMessagesDb.getOwned(id, otherUser), null);
  assert.deepEqual(scheduledMessagesDb.listOwned(otherUser), []);
  assert.equal(scheduledMessagesDb.updateOwned(id, otherUser, {
    content: 'cross-user overwrite', options: {}, scheduledFor: '2026-09-04T09:00:00.000Z',
  }), null);
  assert.equal(scheduledMessagesDb.cancelOwned(id, otherUser), 'not_found');
  assert.equal(scheduledMessagesDb.getOwned(id, USER_ID)?.content, 'due');
});

test('B-1390: claim skips a busy session so a later session is not head-of-line blocked', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const otherSession = 'scheduled-repository-session-b';
  getConnection().prepare("INSERT OR IGNORE INTO sessions (session_id, provider, isArchived) VALUES (?, 'codex', 0)")
    .run(otherSession);
  const busyRow = insertDue();
  const otherId = randomUUID();
  getConnection().prepare(`INSERT INTO scheduled_messages
    (id, user_id, session_id, content, options_json, scheduled_for, available_at, status, attempts)
    VALUES (?, ?, ?, 'due', '{}', ?, ?, 'pending', 0)`)
    .run(otherId, USER_ID, otherSession, '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z');
  const now = '2026-09-03T09:00:00.000Z';

  const claimed = scheduledMessagesDb.claimDue(now, 60_000, [SESSION_ID]);
  assert.equal(claimed?.id, otherId, 'the busy session\'s earlier row was claimed or blocked the queue');
  assert.equal(scheduledMessagesDb.claimDue(now, 60_000, [SESSION_ID, otherSession]), null);
  assert.equal(scheduledMessagesDb.getOwned(busyRow, USER_ID)?.status, 'pending');
  assert.equal(scheduledMessagesDb.claimDue(now, 60_000)?.id, busyRow);
});

function insertAt(sessionId: string, scheduledFor: string, userId = USER_ID): string {
  const id = randomUUID();
  getConnection().prepare(`INSERT INTO scheduled_messages
    (id, user_id, session_id, content, options_json, scheduled_for, available_at, status, attempts)
    VALUES (?, ?, ?, 'due', '{}', ?, ?, 'pending', 0)`)
    .run(id, userId, sessionId, scheduledFor, scheduledFor);
  return id;
}

test('B-1390: a retry backoff on the session head does not let a later same-session message overtake it', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const first = insertAt(SESSION_ID, '2026-01-01T00:00:00.000Z');
  const second = insertAt(SESSION_ID, '2026-01-01T00:05:00.000Z');
  const now = '2026-09-03T09:00:00.000Z';

  const claimed = scheduledMessagesDb.claimDue(now, 60_000);
  assert.equal(claimed?.id, first);
  assert.equal(scheduledMessagesDb.claimDue(now, 60_000), null, 'the next message ran beside the running head');
  assert.equal(scheduledMessagesDb.settle(first, claimed!.leaseToken!, {
    success: false, retryable: true, errorCode: 'session_busy', retryAt: '2026-09-03T09:10:00.000Z',
  }), true);

  assert.equal(scheduledMessagesDb.claimDue(now, 60_000), null, 'the later message overtook the retrying head');
  assert.equal(scheduledMessagesDb.claimDue('2026-09-03T09:10:00.000Z', 60_000)?.id, first);
  assert.equal(scheduledMessagesDb.getOwned(second, USER_ID)?.status, 'pending');
});

test('B-1390: equal scheduled_for rows keep insertion order, and a failed head no longer blocks', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const first = insertAt(SESSION_ID, '2026-01-01T00:00:00.000Z');
  const second = insertAt(SESSION_ID, '2026-01-01T00:00:00.000Z');
  const now = '2026-09-03T09:00:00.000Z';

  const claimed = scheduledMessagesDb.claimDue(now, 60_000);
  assert.equal(claimed?.id, first);
  assert.equal(scheduledMessagesDb.settle(first, claimed!.leaseToken!, {
    success: false, retryable: false, errorCode: 'provider_failed',
  }), true);
  assert.equal(scheduledMessagesDb.claimDue(now, 60_000)?.id, second);
});

test('B-1390: saturated users are excluded without blocking other users', () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  const otherUser = USER_ID + 7;
  const otherSession = 'scheduled-repository-session-user';
  getConnection().prepare("INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (?, 'scheduled-other-user', 'x')")
    .run(otherUser);
  getConnection().prepare("INSERT OR IGNORE INTO sessions (session_id, provider, isArchived) VALUES (?, 'codex', 0)")
    .run(otherSession);
  insertAt(SESSION_ID, '2026-01-01T00:00:00.000Z');
  const later = insertAt(otherSession, '2026-01-01T00:09:00.000Z', otherUser);
  const now = '2026-09-03T09:00:00.000Z';

  assert.equal(scheduledMessagesDb.claimDue(now, 60_000, [], [USER_ID])?.id, later);
  assert.equal(scheduledMessagesDb.claimDue(now, 60_000, [], [USER_ID, otherUser]), null);
});

test('damaged options remain listable, cannot dispatch or retry, and require explicit repair', async () => {
  const db = getConnection();
  const optionsById = db.prepare('UPDATE scheduled_messages SET options_json = ? WHERE id = ?');
  let launches = 0;
  const service = createScheduledMessagesService({
    repository: scheduledMessagesDb,
    getActiveUser: id => ({ id, role: 'user', authorization_generation: 1 }),
    getSessionProvider: () => 'codex',
    sessionExists: () => true,
    canWriteSession: () => true,
    audit() {},
    dispatch: async () => {
      launches++;
      return { success: true, retryable: false };
    },
  });
  for (const raw of ['{"coordinationLevel":"direct"', 'null', '[]', 'false', '"invalid"']) {
    db.prepare('DELETE FROM scheduled_messages').run();
    const id = insertDue();
    optionsById.run(raw, id);
    const listed = service.list(USER_ID, {}).messages[0];
    assert.equal(listed.id, id);
    assert.equal(listed.invalidOptions, true);
    const beforeRepair = launches;
    await service.tick();
    await service.tick();
    assert.equal(launches, beforeRepair, raw);
    const row = scheduledMessagesDb.getOwned(id, USER_ID)!;
    assert.equal(row.status, 'failed');
    assert.equal(row.lastErrorCode, 'invalid_options');
    assert.equal(row.attempts, 1);
    assert.throws(() => service.update(USER_ID, id, { content: 'edit' }),
      (error: unknown) => error instanceof ScheduledMessageError && error.code === 'invalid_options');
    const fixed = service.update(USER_ID, id, { options: { coordinationLevel: 'direct' } });
    assert.deepEqual(fixed.options, { coordinationLevel: 'direct' });
    await service.tick();
    assert.equal(launches, beforeRepair + 1);
  }
  db.prepare('DELETE FROM scheduled_messages').run();
  const valid = insertDue();
  const before = launches;
  await service.tick();
  assert.equal(launches, before + 1);
  assert.equal(scheduledMessagesDb.getOwned(valid, USER_ID)?.status, 'sent');
});

test('a new-session schedule is isolated, tracks only the created turn and cannot repeat after acceptance', async () => {
  getConnection().prepare('DELETE FROM scheduled_messages').run();
  let writable = true;
  let launches = 0;
  const bindings: Array<string | null> = [];
  let finishTurn!: () => void;
  const finish = new Promise<void>(resolve => { finishTurn = resolve; });
  const forwarded: unknown[] = [];
  const dispatch = createScheduledTurnDispatcher({
    getSession: () => ({ provider: 'codex', project_path: '/fixture' }),
    canWriteProject: (cwd, id) => writable && cwd === '/fixture' && id === USER_ID,
    createWriter: (_, id) => {
      bindings.push(id);
      return { send(frame: unknown) { forwarded.push(frame); }, setSessionId(value: string) { bindings.push(value); } };
    },
    isAcceptanceFrame: frame => frame.kind === 'stream_delta',
    acquireWriterLease: async () => ({ release() {} }),
    async dispatchProviderCommand(_type, data, writer, userId, _principal, source) {
      await service.guardTurnLaunch(source, async () => {
        assert.deepEqual(service.drainSessionTurnIds(), []);
        assert.equal(source, SESSION_ID);
        assert.equal(Object.hasOwn(data, 'sessionId'), false);
        const options = data.options as Record<string, string>;
        assert.equal(Object.hasOwn(options, 'sessionId'), false);
        assert.equal(Object.hasOwn(options, 'sessionTarget'), false);
        assert.equal(options.cwd, '/fixture');
        assert.equal(options.clientMsgId, 'scheduled:' + id);
        const claim = { userId, provider: 'codex', clientMsgId: options.clientMsgId, sessionId: null,
          canonicalContent: 'edited', coordinationLevel: 'direct' as const };
        assert.equal(messageCoordinationDb.claim(claim).action, 'dispatch');
        launches++;
        messageCoordinationDb.bindSession(claim.clientMsgId, userId, 'fresh', 'codex');
        assert.ok(messageCoordinationDb.markStarted({ ...claim, sessionId: 'fresh' }));
        writer.send({ kind: 'session_created', provider: 'codex', sessionId: source });
        writer.send({ kind: 'session_created', provider: 'codex', sessionId: 'fresh' });
        writer.send({ kind: 'stream_delta', sessionId: 'fresh' });
        assert.equal(messageCoordinationDb.claim(claim).action, 'ambiguous_started');
        await finish;
      });
    },
  });
  const service = createScheduledMessagesService({
    repository: scheduledMessagesDb, getActiveUser: id => ({ id, role: 'user', authorization_generation: 1 }),
    getSessionProvider: () => 'codex', sessionExists: () => true, canWriteSession: () => true,
    audit() {}, dispatch,
  });
  const id = insertDue();
  assert.throws(() => service.update(USER_ID, id, { options: { sessionTarget: 'other' } }), /invalid_sessionTarget/);
  service.update(USER_ID, id, { options: { sessionTarget: 'new' } });
  service.update(USER_ID, id, { content: 'edited' });
  assert.equal(scheduledMessagesDb.getOwned(id, USER_ID)?.options?.sessionTarget, 'new');
  await service.tick();
  assert.equal(scheduledMessagesDb.getOwned(id, USER_ID)?.status, 'sent');
  assert.deepEqual(bindings, [null, 'fresh']);
  assert.deepEqual(service.drainSessionTurnIds(), ['fresh']);
  finishTurn();
  assert.equal(forwarded.length, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(service.drainSessionTurnIds(), []);
  const revoked = insertDue();
  service.update(USER_ID, revoked, { options: { sessionTarget: 'new' } });
  writable = false;
  await service.tick();
  assert.equal(scheduledMessagesDb.getOwned(revoked, USER_ID)?.lastErrorCode, 'project_write_revoked');
  assert.equal(launches, 1);
  assert.deepEqual(bindings, [null, 'fresh']);
});
