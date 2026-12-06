/**
 * ADR-241 D9 (stage 7): absence deletes queue the content, a re-index removes the
 * id from the queue, the sweep waits while hard delete is not ready, and the sweep
 * re-checks at delete time that the `sessions` row is still absent.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import { closeConnection, getConnection } from './connection.js';
import { initializeDatabase } from './init-db.js';
import { stopReconcileScheduler } from './project-reconcile.service.js';
import { sessionsDb } from './repositories/sessions.db.js';
import { ABSENCE_PURGE_GRACE_MS } from './session-purge-queue.js';
import {
  evaluateHardDeleteReadiness, flushSessionDeletionEffects, onSessionContentPurged, runSessionPurgeSweep,
  stopSessionPurgeSweepScheduler,
} from './session-row-deletion.js';

const UNLINKED = { reason: 'transcript_unlinked', actorUserId: null, projectId: null } as const;
let directory = '';

const queued = (id: string) => Boolean(getConnection().prepare('SELECT 1 FROM session_purge_queue WHERE queued_session_ref = ?').get(id));

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'b1880-queue-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'db.sqlite');
  await initializeDatabase();
  stopReconcileScheduler();
  stopSessionPurgeSweepScheduler();
});

after(async () => {
  closeConnection();
  delete process.env.DATABASE_PATH;
  await rm(directory, { recursive: true, force: true });
});

test('the grace is 24 h (owner decision Q1, one constant)', () => {
  assert.equal(ABSENCE_PURGE_GRACE_MS, 24 * 60 * 60 * 1000);
});

test('an absence delete queues the id; re-indexing the transcript un-queues it', () => {
  sessionsDb.createSession('q-back', 'claude', '/b1880/q', 'back', undefined, undefined, '/b1880/q/back.jsonl');
  assert.deepEqual(sessionsDb.deleteSessionsByJsonlPath('/b1880/q/back.jsonl', UNLINKED), ['q-back']);
  assert.equal(queued('q-back'), true);
  sessionsDb.createSession('q-back', 'claude', '/b1880/q', 'back', undefined, undefined, '/b1880/q/back.jsonl');
  assert.equal(queued('q-back'), false, 're-index removes it from the queue');
});

test('the sweep waits while hard delete is not ready, then purges what is still absent', () => {
  sessionsDb.createSession('q-gone', 'claude', '/b1880/q', 'gone', undefined, undefined, '/b1880/q/gone.jsonl');
  sessionsDb.deleteSessionsByJsonlPath('/b1880/q/gone.jsonl', UNLINKED);
  const db = getConnection();
  db.exec('CREATE TABLE zz_queue_unclassified (session_id TEXT)');
  evaluateHardDeleteReadiness(db);
  assert.deepEqual(runSessionPurgeSweep(Date.now() + 2 * ABSENCE_PURGE_GRACE_MS), { purged: 0, reconnected: 0, waiting: true });
  assert.equal(queued('q-gone'), true, 'the queue drains once the column is classified');
  db.exec('DROP TABLE zz_queue_unclassified');
  evaluateHardDeleteReadiness(db);
  const swept = runSessionPurgeSweep(Date.now() + 2 * ABSENCE_PURGE_GRACE_MS);
  assert.equal(swept.purged, 1);
  assert.equal(queued('q-gone'), false);
});

test('the sweep re-checks at delete time: a row that reappeared is not purged', () => {
  sessionsDb.createSession('q-race', 'claude', '/b1880/q', 'race', undefined, undefined, '/b1880/q/race.jsonl');
  sessionsDb.deleteSessionsByJsonlPath('/b1880/q/race.jsonl', UNLINKED);
  // A writer outside discovery re-created the row without un-queueing it.
  getConnection().prepare("INSERT INTO sessions (session_id, provider, project_path) VALUES ('q-race', 'claude', '/b1880/q')").run();
  const swept = runSessionPurgeSweep(Date.now() + 2 * ABSENCE_PURGE_GRACE_MS);
  assert.deepEqual([swept.purged, swept.reconnected], [0, 1]);
  assert.notEqual(sessionsDb.getSessionById('q-race'), null);
  assert.equal(queued('q-race'), false);
});

test('a busy queued id never stalls the sweep: the others purge, it stays queued (qa 2)', () => {
  const db = getConnection();
  for (const id of ['q-stuck', 'q-free']) {
    sessionsDb.createSession(id, 'claude', '/b1880/q', id, undefined, undefined, `/b1880/q/${id}.jsonl`);
  }
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (901, 'q-user', 'h')").run();
  db.prepare(`INSERT INTO turn_supervisor_turns (turn_id, user_id, client_msg_id, request_fingerprint, session_id, state,
    terminal_outcome, created_at, updated_at) VALUES ('turn-stuck', 901, 'c-stuck', 'f', 'q-stuck', 'terminal', 'failed', 'now', 'now')`).run();
  // Queue the stuck id first so it sits at the head of the queue.
  sessionsDb.deleteSessionsByJsonlPath('/b1880/q/q-stuck.jsonl', UNLINKED);
  db.prepare(`INSERT INTO turn_resource_leases (lease_id, turn_id, user_id, owner_id, owner_pid, cpu_reserved, memory_reserved,
    status, created_at_ms, heartbeat_at_ms) VALUES ('lease-stuck', 'turn-stuck', 901, 'gone', 4242, 0, 0, 'active', 1, 1)`).run();
  sessionsDb.deleteSessionsByJsonlPath('/b1880/q/q-free.jsonl', UNLINKED);
  const swept = runSessionPurgeSweep(Date.now() + 2 * ABSENCE_PURGE_GRACE_MS);
  assert.equal(swept.purged, 1, 'the free id is purged despite the stuck head');
  assert.equal(queued('q-free'), false);
  assert.equal(queued('q-stuck'), true, 'the busy id waits for a later sweep');
});

test('an outer transaction that rolls back emits no purge event (qa cheap)', () => {
  const events: string[][] = [];
  const unsubscribe = onSessionContentPurged((event) => { events.push(event.sessionIds); });
  sessionsDb.createSession('q-rolled', 'claude', '/b1880/q', 'rolled');
  const db = getConnection();
  try {
    assert.throws(() => db.transaction(() => {
      sessionsDb.deleteSessionById('q-rolled', { reason: 'user_session', actorUserId: null, projectId: null });
      throw new Error('outer failure');
    })(), /outer failure/);
    flushSessionDeletionEffects(db);
    assert.deepEqual(events, [], 'no frame for a delete that never committed');
    assert.notEqual(sessionsDb.getSessionById('q-rolled'), null);
  } finally {
    unsubscribe();
  }
});
