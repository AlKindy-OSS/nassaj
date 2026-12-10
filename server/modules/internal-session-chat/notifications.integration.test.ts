/**
 * ADR-238 notification inbox over stored team-room mentions (T-2166: the room
 * is read-only, so rows are seeded as they exist in an existing install): the REST
 * surface, retention, the deep-link lookup and the count-only /ws frame.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  closeConnection, getConnection, initializeDatabase, sessionsDb, stopReconcileScheduler, userDb,
} from '@/modules/database/index.js';
import { isSessionAccessibleByUser } from '@/modules/providers/index.js';
import { connectedClients } from '@/modules/websocket/index.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-210 test hook: install a known secret for the masked-title check.
import { configureDisplayMaskForTests } from '@/services/display-secret-mask.js';

import { seedRoom, storeRoomMessage } from './__tests__/room-fixtures.js';
import { configureInternalChatSessionAccess, isInternalChatReady, isMentionNotificationsReady } from './access.js';
import { configureNotificationSockets, notificationRealtime, type NotificationSocket } from './notification.realtime.js';
import { createNotificationsRouter } from './notification.routes.js';
import { internalNotificationsDb } from './notifications.js';
import { internalSessionChatDb } from './repository.js';
import { createInternalSessionChatRouter } from './routes.js';

const OWNER = 1, MEMBER = 2, OUTSIDER = 3, SARA = 4, GHOST = 5, SPACED = 6;
let projectPath = '';
/** Stand-in for trackedSocketsOfUser: every authenticated socket, /ws or not. */
const tracked = new Map<number, Set<NotificationSocket>>();

async function withDatabase(run: () => void | Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp('/var/tmp/internal-notifications-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '1';
  projectPath = path.join(directory, 'project');
  await mkdir(projectPath, { recursive: true });
  await initializeDatabase();
  stopReconcileScheduler();
  configureInternalChatSessionAccess(isSessionAccessibleByUser);
  configureNotificationSockets({
    socketsOfUser: userId => tracked.get(userId) ?? [],
    isChatSocket: socket => connectedClients.has(socket as never),
  });
  try { await run(); } finally {
    notificationRealtime.cancelAll();
    configureNotificationSockets(null);
    tracked.clear();
    configureInternalChatSessionAccess(null);
    configureDisplayMaskForTests(null);
    delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
    delete process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED;
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

const projectIdOf = (sessionId: string) => (getConnection().prepare(`SELECT project_id FROM sessions s
  JOIN projects p ON p.project_path=s.project_path WHERE s.session_id=?`).get(sessionId) as { project_id: string }).project_id;

/** Owner, member and viewer Sara in rooms `room` and `room2`; outsider has no project access. */
function seed() {
  const db = getConnection();
  for (const [id, username] of [[OWNER, 'owner'], [MEMBER, 'member'], [OUTSIDER, 'outsider'], [SARA, 'Sara'],
    [GHOST, 'ghost'], [SPACED, 'sara x']] as const) {
    db.prepare("INSERT INTO users(id,username,password_hash) VALUES(?,?,'test-hash')").run(id, username);
  }
  for (const sessionId of ['room', 'room2']) {
    sessionsDb.createSession(sessionId, 'claude', projectPath);
    db.prepare("INSERT INTO session_participants(session_id,user_id,role,attribution) VALUES(?,1,'owner','spawn')").run(sessionId);
  }
  const projectId = projectIdOf('room');
  for (const userId of [OWNER, MEMBER, SARA, GHOST, SPACED]) {
    db.prepare('INSERT INTO project_members(project_id,user_id) VALUES(?,?)').run(projectId, userId);
  }
  seedRoom('room', OWNER, [[MEMBER, 'member'], [SARA, 'viewer'], [GHOST, 'member'], [SPACED, 'member']]);
  seedRoom('room2', OWNER, [[MEMBER, 'member']]);
  userDb.setStatus(GHOST, 'disabled');
}

async function serverFor(userId: number) {
  const app = express(); app.use(express.json());
  app.use((req: any, _res, next) => { req.user = { id: userId }; next(); });
  app.use('/api/sessions', createInternalSessionChatRouter());
  app.use('/api/notifications', createNotificationsRouter());
  const server = await new Promise<any>(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    get: async (url: string) => fetch(`${base}${url}`),
    post: async (url: string, body: unknown = {}) => fetch(`${base}${url}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

/** A /ws socket (tracked AND in connectedClients) or a /shell one (tracked only). */
function socketOf(userId: number, kind: 'ws' | 'shell' = 'ws') {
  const frames: any[] = [];
  const socket = { readyState: 1, userId, send: (frame: string) => frames.push(JSON.parse(frame)) };
  if (kind === 'ws') connectedClients.add(socket as never);
  if (!tracked.has(userId)) tracked.set(userId, new Set());
  tracked.get(userId)!.add(socket);
  return { frames, close: () => { connectedClients.delete(socket as never); tracked.get(userId)?.delete(socket); } };
}

/** A stored room message that mentions (and notified) `mentions`. */
const send = (sessionId: string, author: number, body: string, mentions: number[] = []) =>
  storeRoomMessage(sessionId, author, body, { mentions });
const count = (sql: string, ...args: unknown[]) => (getConnection().prepare(sql).get(...args) as { n: number }).n;
const notificationsOf = (userId: number) => count('SELECT count(*) n FROM session_internal_notifications WHERE user_id=?', userId);
/** ADR-238 H1: every team-chat and notification time is `YYYY-MM-DDTHH:MM:SSZ`. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Inserts `total` messages in `sessionId` and one notification each for `userId`, aged `age`. */
function bulkNotifications(sessionId: string, userId: number, actor: number, total: number, age = '-1 minutes', read = false) {
  const db = getConnection();
  const start = count('SELECT COALESCE(max(sequence),0) n FROM session_internal_messages WHERE session_id=?', sessionId);
  const message = db.prepare(`INSERT INTO session_internal_messages(id,session_id,sequence,author_user_id,body,
    client_message_id,request_fingerprint) VALUES(?,?,?,?,?,?,'f')`);
  const notification = db.prepare(`INSERT INTO session_internal_notifications(user_id,kind,room_session_id,message_id,
    actor_user_id,created_at,read_at) VALUES(?,'internal_mention',?,?,?,datetime('now',?),?)`);
  db.transaction(() => {
    for (let index = 1; index <= total; index += 1) {
      const id = crypto.randomUUID();
      message.run(id, sessionId, start + index, actor, `bulk ${index}`, `bulk-${sessionId}-${start + index}`);
      notification.run(userId, sessionId, id, actor, age, read ? '2026-01-01 00:00:00' : null);
    }
  })();
  db.prepare('UPDATE session_internal_rooms SET next_sequence=? WHERE session_id=?').run(start + total + 1, sessionId);
}

test('(a) a stored room mention of A lists in her panel, counts, marks read and frames /ws only', async () => {
  await withDatabase(async () => {
    seed();
    const sara = socketOf(SARA), saraShell = socketOf(SARA, 'shell');
    const reader = await serverFor(SARA);
    try {
      send('room', MEMBER, 'hi @sara, look', [SARA]);
      const listed = await (await reader.get('/api/notifications')).json();
      assert.equal(listed.unreadCount, 1);
      assert.equal(listed.nextCursor, null);
      const [item] = listed.items;
      assert.deepEqual(Object.keys(item).sort(), ['actor', 'createdAt', 'excerpt', 'id', 'kind', 'messageId',
        'noteId', 'readAt', 'sequence', 'sessionId', 'sessionTitle'].sort());
      assert.equal(item.kind, 'internal_mention');
      assert.equal(item.sessionId, 'room');
      assert.equal(item.sequence, 1);
      assert.deepEqual(item.actor, { userId: MEMBER, username: 'member' });
      assert.equal(item.excerpt, 'hi @sara, look');
      assert.equal(item.readAt, null);
      assert.match(item.createdAt, ISO_UTC, 'notification times are ISO UTC with Z');
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 1 });

      const read = await reader.post(`/api/notifications/${item.id}/read`);
      assert.deepEqual(await read.json(), { unreadCount: 0 });
      assert.deepEqual(await (await reader.post(`/api/notifications/${item.id}/read`)).json(), { unreadCount: 0 }, 'idempotent');
      notificationRealtime.flush();
      assert.deepEqual(sara.frames.at(-1), { type: 'notifications.count', unreadCount: 0 });
      assert.deepEqual(saraShell.frames, [], 'a /shell or /terminal socket never receives the JSON frame');
    } finally {
      sara.close(); saraShell.close();
      await reader.close();
    }
  });
});
test('a burst of mentions is coalesced into one frame per user', async () => {
  await withDatabase(async () => {
    seed();
    const sara = socketOf(SARA);
    try {
      for (let index = 0; index < 5; index += 1) {
        send('room', MEMBER, `@Sara ${index}`, [SARA]);
        notificationRealtime.publishCount(SARA);
      }
      await wait(250);
      assert.deepEqual(sara.frames, [{ type: 'notifications.count', unreadCount: 5 }]);
    } finally { sara.close(); }
  });
});

test('a viewer-role member sees a stored mention', async () => {
  await withDatabase(() => {
    seed();
    assert.equal(internalSessionChatDb.activeMember('room', SARA), 'viewer');
    send('room', MEMBER, '@sara', [SARA]);
    assert.equal(internalNotificationsDb.unreadCount(SARA), 1);
  });
});
test('(c) removal from the room or the project hides row and count; restored access brings them back', async () => {
  await withDatabase(async () => {
    seed();
    const reader = await serverFor(MEMBER);
    const db = getConnection();
    try {
      send('room', OWNER, '@member one', [MEMBER]);
      assert.equal(internalNotificationsDb.unreadCount(MEMBER), 1);
      db.prepare("DELETE FROM session_internal_room_members WHERE session_id='room' AND user_id=?").run(MEMBER);
      const hidden = await (await reader.get('/api/notifications')).json();
      assert.deepEqual(hidden, { items: [], nextCursor: null, unreadCount: 0 });
      assert.equal(notificationsOf(MEMBER), 1, 'the row is kept, not deleted');

      db.prepare(`INSERT INTO session_internal_room_members(session_id,user_id,role,added_by)
        VALUES('room',?,'member',?)`).run(MEMBER, OWNER);
      assert.equal((await (await reader.get('/api/notifications')).json()).items.length, 1);

      process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
      db.prepare('DELETE FROM project_members WHERE user_id=?').run(MEMBER);
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 0 });
      assert.equal((await (await reader.get('/api/notifications')).json()).items.length, 0);
      db.prepare('INSERT INTO project_members(project_id,user_id) VALUES(?,?)').run(projectIdOf('room'), MEMBER);
      assert.equal((await (await reader.get('/api/notifications')).json()).items.length, 1);
    } finally { await reader.close(); }
  });
});
test('cross-room isolation: deep-link lookup is session-bound and a mismatched row is invisible', async () => {
  await withDatabase(async () => {
    seed();
    const inRoom = send('room', OWNER, 'in room');
    const inRoom2 = send('room2', OWNER, 'in room2');
    const api = await serverFor(MEMBER), outsider = await serverFor(OUTSIDER);
    try {
      const found = await api.get(`/api/sessions/room/internal-messages/${inRoom.id}`);
      assert.equal(found.status, 200);
      assert.deepEqual(await found.json(), internalSessionChatDb.findInRoom('room', MEMBER, inRoom.id));
      for (const response of [
        await api.get(`/api/sessions/room/internal-messages/${inRoom2.id}`),
        await api.get('/api/sessions/room/internal-messages/bad%20id'),
        await outsider.get(`/api/sessions/room/internal-messages/${inRoom.id}`),
      ]) {
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: 'Not found' });
      }
      getConnection().prepare(`INSERT INTO session_internal_notifications(user_id,kind,room_session_id,message_id,actor_user_id)
        VALUES(?,'internal_mention','room',?,?)`).run(MEMBER, inRoom2.id, OWNER);
      assert.deepEqual(await (await api.get('/api/notifications')).json(), { items: [], nextCursor: null, unreadCount: 0 });
      const forged = count('SELECT max(id) n FROM session_internal_notifications');
      assert.equal((await api.post(`/api/notifications/${forged}/read`)).status, 404);
    } finally { await Promise.all([api.close(), outsider.close()]); }
  });
});

test('uniform 404 for another user\'s row, bad parameters and the flag off', async () => {
  await withDatabase(async () => {
    seed();
    send('room', OWNER, '@member hi', [MEMBER]);
    const id = count('SELECT max(id) n FROM session_internal_notifications');
    const other = await serverFor(SARA), owner = await serverFor(MEMBER);
    try {
      for (const response of [
        await other.post(`/api/notifications/${id}/read`),
        await other.post('/api/notifications/abc/read'),
        await other.post('/api/notifications/0/read'),
        await other.get('/api/notifications?limit=51'),
        await other.get('/api/notifications?limit=0'),
        await other.get('/api/notifications?before=x'),
      ]) {
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: 'Not found' });
      }
      assert.equal(internalNotificationsDb.unreadCount(MEMBER), 1, 'another user cannot mark it read');
      process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '0';
      for (const response of [
        await owner.get('/api/notifications'),
        await owner.get('/api/notifications/unread-count'),
        await owner.post(`/api/notifications/${id}/read`),
        await owner.post('/api/notifications/read-all'),
        await owner.get('/api/sessions/room/internal-messages/whatever'),
      ]) {
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: 'Not found' });
      }
      const sockets = socketOf(MEMBER);
      notificationRealtime.publishCount(MEMBER);
      notificationRealtime.flush();
      assert.deepEqual(sockets.frames, [], 'no frame while the flag is off');
      sockets.close();
    } finally {
      process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '1';
      await Promise.all([other.close(), owner.close()]);
    }
  });
});

test('readiness requires the notifications table too', async () => {
  await withDatabase(() => {
    assert.equal(isInternalChatReady(), true);
    getConnection().exec('DROP TABLE session_internal_notifications');
    assert.equal(isInternalChatReady(), false);
  });
});

test('read-all marks every unread row of the caller read', async () => {
  await withDatabase(async () => {
    seed();
    const api = await serverFor(MEMBER);
    try {
      for (const index of [1, 2, 3]) send('room', OWNER, `@member ${index}`, [MEMBER]);
      assert.equal(internalSessionChatDb.findInRoom('room', MEMBER, 'nope'), undefined);
      assert.deepEqual(await (await api.post('/api/notifications/read-all')).json(), { unreadCount: 0 });
      assert.equal(count('SELECT count(*) n FROM session_internal_notifications WHERE read_at IS NULL'), 0);
    } finally { await api.close(); }
  });
});
test('the list paginates newest first with a cursor and shows the masked session title only', async () => {
  await withDatabase(async () => {
    seed();
    const secret = ['abc__def*ghi', 'jkl-0123456789ABCDEFGHIJ'].join('_');
    configureDisplayMaskForTests({
      env: () => undefined, readSetting: () => null, serviceLiterals: () => [],
      allUserIds: () => [OWNER], vendorLiterals: () => [secret], sharedVendorLiterals: () => [],
    });
    getConnection().prepare('UPDATE sessions SET custom_name=? WHERE session_id=?').run(`deploy ${secret} now`, 'room');
    for (let index = 1; index <= 3; index += 1) send('room', OWNER, `@member page ${index}`, [MEMBER]);
    const api = await serverFor(MEMBER);
    try {
      const first = await (await api.get('/api/notifications?limit=2')).json();
      assert.deepEqual(first.items.map((item: any) => item.excerpt), ['@member page 3', '@member page 2']);
      assert.equal(first.nextCursor, first.items[1].id);
      assert.equal(first.unreadCount, 3);
      const second = await (await api.get(`/api/notifications?limit=2&before=${first.nextCursor}`)).json();
      assert.deepEqual(second.items.map((item: any) => item.excerpt), ['@member page 1']);
      assert.equal(second.nextCursor, null);
      const title = first.items[0].sessionTitle as string;
      assert.ok(title.includes('[masked:'), title);
      assert.equal(JSON.stringify([first, second]).includes('0123456789'), false, 'the raw custom_name never leaves');
      getConnection().prepare('UPDATE sessions SET custom_name=NULL WHERE session_id=?').run('room');
      assert.equal((await (await api.get('/api/notifications?limit=1')).json()).items[0].sessionTitle, null);
    } finally { await api.close(); }
  });
});

test('retention: 501 unread kept, read beyond 500 oldest first, unread above 2000 and >90 days dropped', async () => {
  await withDatabase(() => {
    seed();
    const db = getConnection();
    bulkNotifications('room', MEMBER, SARA, 501);
    internalNotificationsDb.prune(MEMBER);
    assert.equal(notificationsOf(MEMBER), 501, 'unread is never traded for new');

    db.exec('DELETE FROM session_internal_notifications');
    bulkNotifications('room', MEMBER, SARA, 520, '-1 minutes', true);
    bulkNotifications('room', MEMBER, SARA, 10);
    const oldestKeptRead = db.prepare(`SELECT id FROM session_internal_notifications WHERE user_id=? AND read_at IS NOT NULL
      ORDER BY id LIMIT 1 OFFSET 30`).get(MEMBER) as { id: number };
    internalNotificationsDb.prune(MEMBER);
    assert.equal(notificationsOf(MEMBER), 500);
    assert.equal(count('SELECT min(id) n FROM session_internal_notifications WHERE read_at IS NOT NULL'), oldestKeptRead.id);
    assert.equal(count('SELECT count(*) n FROM session_internal_notifications WHERE read_at IS NULL'), 10);

    db.exec('DELETE FROM session_internal_notifications');
    bulkNotifications('room', MEMBER, SARA, 2001);
    const oldestUnread = count('SELECT min(id) n FROM session_internal_notifications');
    internalNotificationsDb.prune(MEMBER);
    assert.equal(notificationsOf(MEMBER), 2000);
    assert.equal(count('SELECT count(*) n FROM session_internal_notifications WHERE id=?', oldestUnread), 0);

    db.exec('DELETE FROM session_internal_notifications');
    bulkNotifications('room', MEMBER, SARA, 2, '-91 days');
    assert.equal(internalNotificationsDb.unreadCount(MEMBER), 0, 'rows past 90 days are hidden before any prune');
    assert.deepEqual(internalNotificationsDb.list(MEMBER, undefined, 20).items, []);
    internalNotificationsDb.prune(MEMBER);
    assert.equal(notificationsOf(MEMBER), 0);
  });
});

test('cascades on message, session and user delete; a deleted actor leaves actor null', async () => {
  await withDatabase(() => {
    seed();
    const db = getConnection(); db.pragma('foreign_keys = ON');
    const message = send('room', OWNER, '@member @sara', [MEMBER, SARA]);
    send('room2', OWNER, '@member', [MEMBER]);
    assert.equal(userDb.deleteUser(OWNER), true);
    assert.equal(count('SELECT count(*) n FROM session_internal_notifications WHERE actor_user_id IS NULL'), 3);
    assert.equal(internalNotificationsDb.list(SARA, undefined, 20).items[0].actor, null);
    assert.equal(userDb.deleteUser(SARA), true);
    assert.equal(notificationsOf(SARA), 0);
    db.prepare('DELETE FROM session_internal_messages WHERE id=?').run(message.id);
    assert.equal(count("SELECT count(*) n FROM session_internal_notifications WHERE room_session_id='room'"), 0);
    assert.equal(sessionsDb.deleteSessionById('room2', { reason: 'user_session', actorUserId: null, projectId: null }), true);
    assert.equal(count('SELECT count(*) n FROM session_internal_notifications'), 0);
  });
});

test('count over 500 rows in 50 sessions stays under 50 ms and calls the predicate at most 50 times', async () => {
  await withDatabase(() => {
    seed();
    const db = getConnection();
    for (let index = 0; index < 50; index += 1) {
      const sessionId = `perf-${index}`;
      sessionsDb.createSession(sessionId, 'claude', projectPath);
      db.prepare("INSERT INTO session_internal_rooms(session_id,created_by) VALUES(?,?)").run(sessionId, OWNER);
      db.prepare("INSERT INTO session_internal_room_members(session_id,user_id,role,added_by) VALUES(?,?,'member',?)")
        .run(sessionId, MEMBER, OWNER);
      bulkNotifications(sessionId, MEMBER, OWNER, 10);
    }
    let calls = 0;
    configureInternalChatSessionAccess((...args) => { calls += 1; return isSessionAccessibleByUser(...args); });
    internalNotificationsDb.unreadCount(MEMBER);
    calls = 0;
    const started = performance.now();
    const total = internalNotificationsDb.unreadCount(MEMBER);
    const elapsed = performance.now() - started;
    assert.equal(total, 500);
    assert.ok(calls <= 50, `predicate called ${calls} times`);
    assert.ok(elapsed < 50, `count took ${elapsed.toFixed(1)} ms`);
  });
});

test('times are ISO UTC with Z in the deep-link DTO, the room members and a read notification', async () => {
  await withDatabase(async () => {
    seed();
    const message = internalSessionChatDb.findInRoom('room', MEMBER, send('room', OWNER, '@member hi', [MEMBER]).id)!;
    assert.match(message.createdAt, ISO_UTC);
    assert.equal(message.editedAt, null);
    const stored = getConnection().prepare('SELECT created_at c FROM session_internal_messages WHERE id=?').get(message.id) as { c: string };
    assert.equal(message.createdAt, `${stored.c.replace(' ', 'T')}Z`, 'same instant, UTC, no local shift');
    const api = await serverFor(MEMBER);
    try {
      assert.match((await (await api.get(`/api/sessions/room/internal-messages/${message.id}`)).json()).createdAt, ISO_UTC);
      const room = await (await api.get('/api/sessions/room/internal-room')).json();
      for (const member of room.members) assert.match(member.addedAt, ISO_UTC);
      const { items: [item] } = await (await api.get('/api/notifications')).json();
      await api.post(`/api/notifications/${item.id}/read`);
      const { items: [read] } = await (await api.get('/api/notifications')).json();
      assert.match(read.readAt, ISO_UTC);
    } finally { await api.close(); }
  });
});

test('NASSAJ_MENTION_NOTIFICATIONS_ENABLED off: notification routes 404 and no frame; the deep link still reads', async () => {
  await withDatabase(async () => {
    seed();
    const member = socketOf(MEMBER);
    const reader = await serverFor(MEMBER);
    try {
      const message = send('room', OWNER, '@member stored', [MEMBER]);
      for (const value of ['0', 'false', ' FALSE ']) {
        process.env.NASSAJ_MENTION_NOTIFICATIONS_ENABLED = value;
        assert.equal(isMentionNotificationsReady(), false, value);
      }
      for (const response of [
        await reader.get('/api/notifications'),
        await reader.get('/api/notifications/unread-count'),
        await reader.post('/api/notifications/read-all'),
        await reader.post('/api/notifications/1/read'),
      ]) {
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: 'Not found' });
      }
      assert.equal((await reader.get(`/api/sessions/room/internal-messages/${message.id}`)).status, 200, 'deep link is team chat');
      notificationRealtime.publishCount(MEMBER);
      notificationRealtime.flush();
      assert.deepEqual(member.frames, [], 'no frame while off');

      process.env.NASSAJ_MENTION_NOTIFICATIONS_ENABLED = '1';
      assert.equal(isMentionNotificationsReady(), true);
      delete process.env.NASSAJ_MENTION_NOTIFICATIONS_ENABLED;
      assert.equal(isMentionNotificationsReady(), true, 'default on');
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 1 });
    } finally {
      delete process.env.NASSAJ_MENTION_NOTIFICATIONS_ENABLED;
      member.close();
      await reader.close();
    }
  });
});
