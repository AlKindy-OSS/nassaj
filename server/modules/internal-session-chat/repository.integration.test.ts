/** ADR-187 read-side tests (T-2166: the room is read-only): authorization, cascades and revocation. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  closeConnection, getConnection, initializeDatabase, sessionsDb, stopReconcileScheduler, userDb,
} from '@/modules/database/index.js';
import { isSessionAccessibleByUser } from '@/modules/providers/index.js';

import { FINGERPRINT, seedRoom, storeRoomMessage } from './__tests__/room-fixtures.js';
import { configureInternalChatSessionAccess } from './access.js';
import { internalSessionChatDb } from './repository.js';
import { createInternalSessionChatRouter } from './routes.js';

let projectPath = '';

async function withDatabase(run: () => void | Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  // B-1373: os.tmpdir() may sit under a hidden entry of the passwd home, which
  // is refused as a project root; use a fixed non-hidden on-disk root.
  const directory = await mkdtemp('/var/tmp/internal-session-chat-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '1';
  projectPath = await mkdir(path.join(directory, 'project'), { recursive: true }).then(() => path.join(directory, 'project'));
  await initializeDatabase();
  stopReconcileScheduler();
  // The same platform predicate server/index.js injects.
  configureInternalChatSessionAccess(isSessionAccessibleByUser);
  try { await run(); } finally {
    configureInternalChatSessionAccess(null);
    delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
    delete process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED;
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

function seed() {
  const db = getConnection();
  for (const [id, username] of [[1, 'owner'], [2, 'member'], [3, 'outsider']]) {
    db.prepare("INSERT INTO users(id,username,password_hash) VALUES(?,?,'test-hash')").run(id, username);
  }
  sessionsDb.createSession('room', 'claude', projectPath);
  const { project_id: projectId } = db.prepare('SELECT project_id FROM sessions s JOIN projects p ON p.project_path=s.project_path WHERE s.session_id=?')
    .get('room') as { project_id: string };
  // Owner and member belong to the project; user 3 is outside it.
  for (const userId of [1, 2]) db.prepare('INSERT INTO project_members(project_id,user_id) VALUES(?,?)').run(projectId, userId);
  db.prepare("INSERT INTO session_participants(session_id,user_id,role,attribution) VALUES('room',1,'owner','spawn')").run();
  seedRoom('room', 1, [[2, 'member']]);
}

async function serverFor(userId: number) {
  const app = express(); app.use(express.json());
  app.use((req: any, _res, next) => { req.user = { id: userId }; next(); });
  app.use('/api/sessions', createInternalSessionChatRouter());
  const server = await new Promise<any>(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  const address = server.address();
  return { base: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

test('IDOR returns the same 404 for an outsider, a missing room, and a missing session', async () => {
  await withDatabase(async () => {
    seed();
    const api = await serverFor(3);
    try {
      const responses = await Promise.all([
        fetch(`${api.base}/api/sessions/room/internal-room`),
        fetch(`${api.base}/api/sessions/missing/internal-room`),
        fetch(`${api.base}/api/sessions/room/internal-messages`),
      ]);
      for (const response of responses) {
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: 'Not found' });
      }
    } finally { await api.close(); }
  });
});

test('non-active rooms return the uniform 404 to every reader', async () => {
  await withDatabase(async () => {
    seed();
    getConnection().prepare("UPDATE session_internal_rooms SET membership_state='revalidation_required' WHERE session_id='room'").run();
    const owner = await serverFor(1);
    try {
      for (const suffix of ['internal-room', 'internal-messages']) {
        const response = await fetch(`${owner.base}/api/sessions/room/${suffix}`);
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: 'Not found' });
      }
    } finally { await owner.close(); }
  });
});
test('a project transfer invalidates every prior member until explicit revalidation', async () => {
  await withDatabase(() => {
    seed();
    // ADR-201 A2: discovery may only move a row to the canonical form of its stored
    // project path, so arrange a stored non-canonical spelling and let it canonicalise.
    const db = getConnection();
    db.prepare("INSERT INTO projects(project_id, project_path) VALUES('legacy-spelling', '/project-after-transfer/./')").run();
    db.prepare("UPDATE sessions SET project_path = '/project-after-transfer/./' WHERE session_id = 'room'").run();
    sessionsDb.createSession('room', 'claude', '/project-after-transfer');
    assert.equal(internalSessionChatDb.roomFor('room', 1), undefined);
    assert.equal(internalSessionChatDb.roomFor('room', 2), undefined);
    assert.equal(internalSessionChatDb.list('room', 2, undefined, 10), undefined);
  });
});

test('real session deletion cascades the room, memberships, messages and mentions with foreign keys enabled', async () => {
  await withDatabase(() => {
    seed();
    storeRoomMessage('room', 1, '@member private', { mentions: [2] });
    const db = getConnection(); db.pragma('foreign_keys = ON');
    assert.equal(sessionsDb.deleteSessionById('room', { reason: 'user_session', actorUserId: null, projectId: null }), true);
    for (const table of ['session_internal_rooms', 'session_internal_room_members', 'session_internal_messages', 'session_internal_message_mentions', 'session_internal_notifications']) {
      assert.equal((db.prepare(`SELECT count(*) count FROM ${table}`).get() as any).count, 0, `${table} must cascade`);
    }
  });
});

test('an unconfigured session predicate fails closed for every member', async () => {
  await withDatabase(() => {
    seed();
    configureInternalChatSessionAccess(null);
    assert.equal(internalSessionChatDb.roomFor('room', 1), undefined);
    assert.equal(internalSessionChatDb.list('room', 1, undefined, 10), undefined);
  });
});

test('ADR-172 enforcement: a member removed from the project loses every room read', async () => {
  await withDatabase(async () => {
    seed();
    process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
    const stored = storeRoomMessage('room', 1, 'before removal');
    assert.equal(internalSessionChatDb.findInRoom('room', 2, stored.id)?.id, stored.id);
    getConnection().prepare('DELETE FROM project_members WHERE user_id=2').run();
    assert.equal(internalSessionChatDb.roomFor('room', 2), undefined);
    assert.equal(internalSessionChatDb.list('room', 2, undefined, 10), undefined);
    assert.equal(internalSessionChatDb.findInRoom('room', 2, stored.id), undefined);
    const api = await serverFor(2);
    try {
      assert.equal((await fetch(`${api.base}/api/sessions/room/internal-messages`)).status, 404);
    } finally { await api.close(); }
  });
});
test('a disabled account loses room access immediately', async () => {
  await withDatabase(() => {
    seed();
    userDb.setStatus(2, 'disabled');
    assert.equal(internalSessionChatDb.roomFor('room', 2), undefined);
    assert.equal(internalSessionChatDb.list('room', 2, undefined, 10), undefined);
    const members = (internalSessionChatDb.roomFor('room', 1) as any).members.map((row: any) => row.userId);
    assert.deepEqual(members, [1], 'a disabled account is not listed as a room member');
  });
});

test('deleting an account that authored, created or granted is not blocked by the chat tables', async () => {
  await withDatabase(() => {
    seed();
    const db = getConnection();
    storeRoomMessage('room', 2, '@owner from member', { mentions: [1] });
    storeRoomMessage('room', 1, '@member from owner', { mentions: [2] });
    assert.equal(userDb.deleteUser(2), true);
    assert.equal(userDb.deleteUser(1), true, 'room creator and granter can be deleted');
    const authors = db.prepare('SELECT author_user_id a FROM session_internal_messages ORDER BY sequence').all();
    assert.deepEqual(authors, [{ a: null }, { a: null }]);
    assert.equal((db.prepare('SELECT count(*) n FROM session_internal_room_members').get() as any).n, 0);
    assert.equal((db.prepare('SELECT created_by c FROM session_internal_rooms').get() as any).c, null);
  });
});

const MESSAGE_DTO_KEYS = ['authorName', 'authorUserId', 'body', 'clientMessageId', 'createdAt', 'editedAt', 'id', 'sequence'];

test('list and deep link share one camelCase DTO with the author name and no fingerprint', async () => {
  await withDatabase(async () => {
    seed();
    const stored = storeRoomMessage('room', 1, 'hello');
    const api = await serverFor(2);
    try {
      const listed = await (await fetch(`${api.base}/api/sessions/room/internal-messages`)).json();
      const [message] = listed.messages;
      assert.deepEqual(Object.keys(message).sort(), MESSAGE_DTO_KEYS);
      assert.equal(message.authorName, 'owner');
      assert.match(message.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, 'ISO UTC with Z (ADR-238 H1)');
      const found = await (await fetch(`${api.base}/api/sessions/room/internal-messages/${stored.id}`)).json();
      assert.deepEqual(found, message);
      assert.equal(JSON.stringify([listed, found]).includes(FINGERPRINT), false, 'the fingerprint never leaves');
    } finally { await api.close(); }
  });
});
test('enabled HTTP validation refuses malformed reads with the uniform 404', async () => {
  await withDatabase(async () => {
    seed();
    const api = await serverFor(1);
    const url = (suffix: string) => `${api.base}/api/sessions/room/${suffix}`;
    try {
      for (const response of [
        await fetch(url('internal-messages?beforeSequence=0')),
        await fetch(url('internal-messages?beforeSequence=x')),
        await fetch(url('internal-messages?limit=x')),
        await fetch(url('internal-messages/bad%20id')),
      ]) {
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: 'Not found' });
      }
    } finally { await api.close(); }
  });
});
test('the sessionId param check refuses before the readiness gate or any repository call', async () => {
  await withDatabase(async () => {
    seed();
    const original = internalSessionChatDb.roomFor;
    let calls = 0;
    (internalSessionChatDb as any).roomFor = (...args: [string, number]) => { calls += 1; return original.apply(internalSessionChatDb, args); };
    const api = await serverFor(1);
    try {
      const invalid = await fetch(`${api.base}/api/sessions/bad%20id/internal-room`);
      assert.equal(invalid.status, 404);
      assert.equal(calls, 0);
      process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '0';
      assert.equal((await fetch(`${api.base}/api/sessions/room/internal-room`)).status, 404);
      assert.equal(calls, 0, 'the gate refuses before the repository when the flag is off');
    } finally {
      process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '1';
      (internalSessionChatDb as any).roomFor = original;
      await api.close();
    }
  });
});

test('the disabled feature never shadows sibling /api/sessions routes', async () => {
  const app = express();
  app.use('/api/sessions', createInternalSessionChatRouter());
  app.get('/api/sessions/:sessionId/participants', (_req, res) => { res.json({ ok: true }); });
  const server = await new Promise<any>(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${base}/api/sessions/room/participants`)).status, 200);
    assert.equal((await fetch(`${base}/api/sessions/room/internal-room`)).status, 404);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
