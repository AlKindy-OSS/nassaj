/**
 * T-2166 acceptance (owner decision 2026-12-10): the private team room is
 * retired for writing. Every write route is gone, stored messages stay readable
 * for current members, and old `internal_mention` notifications still list and
 * deep-link. Person notes and the bell keep their own suites.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  closeConnection, getConnection, initializeDatabase, sessionsDb, stopReconcileScheduler,
} from '@/modules/database/index.js';
import { isSessionAccessibleByUser } from '@/modules/providers/index.js';

import { seedRoom, storeRoomMessage } from './__tests__/room-fixtures.js';
import { configureInternalChatSessionAccess } from './access.js';
import { createNotificationsRouter } from './notification.routes.js';
import { internalSessionChatDb } from './repository.js';
import { createInternalSessionChatRouter } from './routes.js';

const OWNER = 1, MEMBER = 2, OUTSIDER = 3;

async function withRoom(run: () => Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp('/var/tmp/room-retirement-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '1';
  const projectPath = path.join(directory, 'project');
  await mkdir(projectPath, { recursive: true });
  await initializeDatabase();
  stopReconcileScheduler();
  configureInternalChatSessionAccess(isSessionAccessibleByUser);
  const db = getConnection();
  for (const [id, username] of [[OWNER, 'owner'], [MEMBER, 'member'], [OUTSIDER, 'outsider']] as const) {
    db.prepare("INSERT INTO users(id,username,password_hash) VALUES(?,?,'test-hash')").run(id, username);
  }
  for (const sessionId of ['room', 'fresh']) {
    sessionsDb.createSession(sessionId, 'claude', projectPath);
    db.prepare("INSERT INTO session_participants(session_id,user_id,role,attribution) VALUES(?,?,'owner','spawn')")
      .run(sessionId, OWNER);
  }
  const { project_id: projectId } = db.prepare(`SELECT project_id FROM sessions s JOIN projects p
    ON p.project_path=s.project_path WHERE s.session_id='room'`).get() as { project_id: string };
  for (const userId of [OWNER, MEMBER]) db.prepare('INSERT INTO project_members(project_id,user_id) VALUES(?,?)').run(projectId, userId);
  seedRoom('room', OWNER, [[MEMBER, 'member']]);
  try { await run(); } finally {
    configureInternalChatSessionAccess(null);
    delete process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED;
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

async function apiFor(userId: number) {
  const app = express(); app.use(express.json());
  app.use((req: any, _res, next) => { req.user = { id: userId }; next(); });
  app.use('/api/sessions', createInternalSessionChatRouter());
  app.use('/api/notifications', createNotificationsRouter());
  const server = await new Promise<any>(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    get: (url: string) => fetch(`${base}${url}`),
    send: (method: string, url: string, body?: unknown) => fetch(`${base}${url}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

const count = (table: string) => (getConnection().prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
const TABLES = ['session_internal_rooms', 'session_internal_room_members', 'session_internal_messages',
  'session_internal_message_mentions', 'session_internal_notifications'];

test('T-2166: every room write route is gone and leaves the tables untouched', async () => {
  await withRoom(async () => {
    storeRoomMessage('room', OWNER, 'before retirement');
    const before = TABLES.map(count);
    const owner = await apiFor(OWNER);
    try {
      for (const [method, url, body] of [
        ['POST', '/api/sessions/fresh/internal-room', {}],
        ['POST', '/api/sessions/room/internal-room/revalidate', { members: [{ userId: OWNER, role: 'owner' }] }],
        ['POST', '/api/sessions/room/internal-room/members', { userId: OUTSIDER, role: 'member' }],
        ['DELETE', '/api/sessions/room/internal-room/members/2', undefined],
        ['POST', '/api/sessions/room/internal-messages', { body: '@member hi', clientMessageId: 'gone-1' }],
        ['POST', '/api/sessions/room/internal-read', { sequence: 1 }],
      ] as const) {
        assert.equal((await owner.send(method, url, body)).status, 404, `${method} ${url}`);
      }
      assert.deepEqual(TABLES.map(count), before, 'no row created, changed or removed');
    } finally { await owner.close(); }
  });
});

test('T-2166: the repository exposes no write path', () => {
  for (const method of ['createRoom', 'revalidateRoom', 'addMember', 'removeMember', 'send', 'markRead',
    'markReadWithNotifications']) {
    assert.equal(method in internalSessionChatDb, false, method);
  }
});

test('T-2166: stored messages stay readable for a member and stay hidden from an outsider', async () => {
  await withRoom(async () => {
    const stored = storeRoomMessage('room', OWNER, 'hello @member', { mentions: [MEMBER] });
    const member = await apiFor(MEMBER), outsider = await apiFor(OUTSIDER);
    try {
      const room = await member.get('/api/sessions/room/internal-room');
      assert.equal(room.status, 200);
      assert.equal((await room.json()).unreadMentionCount, 1);
      const listed = await (await member.get('/api/sessions/room/internal-messages')).json();
      assert.deepEqual(listed.messages.map((message: any) => [message.body, message.authorName]), [['hello @member', 'owner']]);
      const found = await member.get(`/api/sessions/room/internal-messages/${stored.id}`);
      assert.equal(found.status, 200);
      assert.equal((await found.json()).sequence, stored.sequence);
      for (const url of ['/api/sessions/room/internal-room', '/api/sessions/room/internal-messages',
        `/api/sessions/room/internal-messages/${stored.id}`]) {
        const refused = await outsider.get(url);
        assert.equal(refused.status, 404, url);
        assert.deepEqual(await refused.json(), { error: 'Not found' });
      }
    } finally { await Promise.all([member.close(), outsider.close()]); }
  });
});

test('T-2166: an old internal_mention notification still lists, deep-links and marks read', async () => {
  await withRoom(async () => {
    const stored = storeRoomMessage('room', OWNER, '@member old mention', { mentions: [MEMBER] });
    const member = await apiFor(MEMBER);
    try {
      const listed = await (await member.get('/api/notifications')).json();
      assert.equal(listed.unreadCount, 1);
      const [item] = listed.items;
      assert.deepEqual([item.kind, item.sessionId, item.messageId], ['internal_mention', 'room', stored.id]);
      assert.equal((await member.get(`/api/sessions/${item.sessionId}/internal-messages/${item.messageId}`)).status, 200);
      assert.deepEqual(await (await member.send('POST', `/api/notifications/${item.id}/read`)).json(), { unreadCount: 0 });
    } finally { await member.close(); }
  });
});
