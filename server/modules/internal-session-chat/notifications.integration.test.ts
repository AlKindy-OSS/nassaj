/**
 * ADR-238 Phase 1 acceptance and integration tests: server-authoritative mention
 * resolution, the notification inbox REST surface, retention, caps, the deep-link
 * lookup and the count-only /ws frame.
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

import { configureInternalChatSessionAccess, isInternalChatReady, isMentionNotificationsReady } from './access.js';
import { resetUsernameIndexProbe } from './mentions.js';
import { configureNotificationSockets, notificationRealtime, type NotificationSocket } from './notification.realtime.js';
import { createNotificationsRouter } from './notification.routes.js';
import { internalNotificationsDb } from './notifications.js';
import { internalSessionChatDb } from './repository.js';
import { createInternalSessionChatRouter } from './routes.js';

const OWNER = 1, MEMBER = 2, OUTSIDER = 3, SARA = 4, GHOST = 5, SPACED = 6;
let projectPath = '';
/** Stand-in for trackedSocketsOfUser: every authenticated socket, /ws or not. */
const tracked = new Map<number, Set<NotificationSocket>>();
const USERNAME_LOWER_INDEX_SQL = 'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users(lower(username))';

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
  resetUsernameIndexProbe();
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
  for (const sessionId of ['room', 'room2']) {
    assert.ok(internalSessionChatDb.createRoom(sessionId, OWNER));
    assert.equal(internalSessionChatDb.addMember(sessionId, OWNER, MEMBER, 'member'), true);
  }
  assert.equal(internalSessionChatDb.addMember('room', OWNER, SARA, 'viewer'), true);
  assert.equal(internalSessionChatDb.addMember('room', OWNER, GHOST, 'member'), true);
  assert.equal(internalSessionChatDb.addMember('room', OWNER, SPACED, 'member'), true);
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

const send = (sessionId: string, author: number, body: string, clientMessageId: string) => {
  const result = internalSessionChatDb.send(sessionId, author, body, clientMessageId);
  assert.equal(result.kind, 'created', `${clientMessageId} must be created`);
  return result as Extract<typeof result, { kind: 'created' }>;
};
const count = (sql: string, ...args: unknown[]) => (getConnection().prepare(sql).get(...args) as { n: number }).n;
const notificationsOf = (userId: number) => count('SELECT count(*) n FROM session_internal_notifications WHERE user_id=?', userId);
const mentionsOf = (messageId: string) => count('SELECT count(*) n FROM session_internal_message_mentions WHERE message_id=?', messageId);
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

test('(a) B mentions A in room X: A gets a count frame on /ws within 2 s and the row lists in her panel', async () => {
  await withDatabase(async () => {
    seed();
    const sara = socketOf(SARA), saraShell = socketOf(SARA, 'shell');
    const author = await serverFor(MEMBER), reader = await serverFor(SARA);
    try {
      const sent = await author.post('/api/sessions/room/internal-messages', { body: 'hi @sara, look', clientMessageId: 'a-1' });
      assert.equal(sent.status, 201);
      const started = Date.now();
      while (sara.frames.length === 0 && Date.now() - started < 2000) await wait(20);
      assert.deepEqual(sara.frames, [{ type: 'notifications.count', unreadCount: 1 }]);
      assert.deepEqual(saraShell.frames, [], 'a /shell or /terminal socket never receives the JSON frame');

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
    } finally {
      sara.close(); saraShell.close();
      await Promise.all([author.close(), reader.close()]);
    }
  });
});

test('a burst of mentions is coalesced into one frame per user', async () => {
  await withDatabase(async () => {
    seed();
    const sara = socketOf(SARA);
    try {
      for (let index = 0; index < 5; index += 1) {
        send('room', MEMBER, `@Sara ${index}`, `burst-${index}`);
        notificationRealtime.publishCount(SARA);
      }
      await wait(250);
      assert.deepEqual(sara.frames, [{ type: 'notifications.count', unreadCount: 5 }]);
    } finally { sara.close(); }
  });
});

test('(d) a forged mentionUserIds list creates no mention, no notification and no frame; the message is sent', async () => {
  await withDatabase(async () => {
    seed();
    const member = socketOf(MEMBER);
    const api = await serverFor(OWNER);
    try {
      const sent = await api.post('/api/sessions/room/internal-messages', { body: 'no names here', clientMessageId: 'd-1', mentionUserIds: [MEMBER, 999] });
      assert.equal(sent.status, 201, 'an unknown id no longer refuses the send');
      const message = await sent.json();
      assert.equal(mentionsOf(message.id), 0);
      assert.equal(notificationsOf(MEMBER), 0);
      notificationRealtime.flush();
      assert.deepEqual(member.frames, []);
      const malformed = await api.post('/api/sessions/room/internal-messages', { body: 'x', clientMessageId: 'd-2', mentionUserIds: ['2'] });
      assert.equal(malformed.status, 404, 'malformed list keeps the uniform 404');
    } finally {
      member.close();
      await api.close();
    }
  });
});

test('(e) a message naming its own author notifies nobody', async () => {
  await withDatabase(() => {
    seed();
    const result = send('room', OWNER, '@owner remember this', 'e-1');
    assert.deepEqual(result.mentionedUserIds, []);
    assert.equal(notificationsOf(OWNER), 0);
  });
});

test('resolution table: punctuation, unknown, non-member, inactive, a spaced name, case and the 50 cap', async () => {
  await withDatabase(() => {
    seed();
    const resolved = send('room', OWNER,
      '@member, @MEMBER mail@Sara @outsider @ghost @nobody @owner @sara x', 'r-1');
    assert.deepEqual(resolved.mentionedUserIds.sort(), [MEMBER, SARA]);
    assert.deepEqual(resolved.notifiedUserIds.sort(), [MEMBER, SARA]);
    assert.equal(mentionsOf(resolved.message!.id), 2);

    const filler = Array.from({ length: 50 }, (_, index) => `@nobody${index}`).join(' ');
    assert.deepEqual(send('room', OWNER, `${filler} @member`, 'r-2').mentionedUserIds, [], 'the 51st name is not read');
    assert.deepEqual(send('room', OWNER, `@member ${filler}`, 'r-3').mentionedUserIds, [MEMBER]);
    const punctuated = Array.from({ length: 49 }, (_, index) => `@nobody${index},`).join(' ');
    assert.deepEqual(send('room', OWNER, `${punctuated} @member,`, 'r-3b').mentionedUserIds, [MEMBER],
      'B-1873: the 50th token is read although its 49 predecessors yielded 98 names');

    const db = getConnection();
    db.exec('DROP INDEX idx_users_username_lower');
    resetUsernameIndexProbe();
    try {
      assert.deepEqual(send('room', OWNER, '@MEMBER @Sara', 'r-4').mentionedUserIds, [SARA],
        'without the index matching is exact');
    } finally {
      db.exec(USERNAME_LOWER_INDEX_SQL);
      resetUsernameIndexProbe();
    }
  });
});

test('a viewer-role member is mentioned and notified', async () => {
  await withDatabase(() => {
    seed();
    assert.equal(internalSessionChatDb.activeMember('room', SARA), 'viewer');
    assert.deepEqual(send('room', MEMBER, '@sara', 'v-1').notifiedUserIds, [SARA]);
    assert.equal(internalNotificationsDb.unreadCount(SARA), 1);
  });
});

test('a resend with the same clientMessageId keeps one row and a mention-free fingerprint', async () => {
  await withDatabase(() => {
    seed();
    send('room', OWNER, '@member hi', 'u-1');
    assert.equal(internalSessionChatDb.send('room', OWNER, '@member hi', 'u-1').kind, 'existing');
    assert.equal(notificationsOf(MEMBER), 1);
    const stored = getConnection().prepare("SELECT request_fingerprint f FROM session_internal_messages WHERE client_message_id='u-1'")
      .get() as { f: string };
    const expected = crypto.createHash('sha256').update(JSON.stringify({ body: '@member hi', mentions: [] })).digest('hex');
    assert.equal(stored.f, expected);
  });
});

test('(c) removal from the room or the project hides row and count; restored access brings them back', async () => {
  await withDatabase(async () => {
    seed();
    const member = socketOf(MEMBER);
    const owner = await serverFor(OWNER), reader = await serverFor(MEMBER);
    try {
      send('room', OWNER, '@member one', 'c-1');
      assert.equal(internalNotificationsDb.unreadCount(MEMBER), 1);
      assert.equal((await owner.get('/api/notifications')).status, 200);
      const removed = await fetch(`${owner.base}/api/sessions/room/internal-room/members/${MEMBER}`, { method: 'DELETE' });
      assert.equal(removed.status, 204);
      notificationRealtime.flush();
      assert.deepEqual(member.frames.at(-1), { type: 'notifications.count', unreadCount: 0 }, 'removed user gets a frame');
      const hidden = await (await reader.get('/api/notifications')).json();
      assert.deepEqual(hidden, { items: [], nextCursor: null, unreadCount: 0 });
      assert.equal(notificationsOf(MEMBER), 1, 'the row is kept, not deleted');

      assert.equal(internalSessionChatDb.addMember('room', OWNER, MEMBER, 'member'), true);
      assert.equal((await (await reader.get('/api/notifications')).json()).items.length, 1);

      process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
      getConnection().prepare('DELETE FROM project_members WHERE user_id=?').run(MEMBER);
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 0 });
      assert.equal((await (await reader.get('/api/notifications')).json()).items.length, 0);
      getConnection().prepare('INSERT INTO project_members(project_id,user_id) VALUES(?,?)').run(projectIdOf('room'), MEMBER);
      assert.equal((await (await reader.get('/api/notifications')).json()).items.length, 1);
    } finally {
      member.close();
      await Promise.all([owner.close(), reader.close()]);
    }
  });
});

test('cross-room isolation: deep-link lookup is session-bound and a mismatched row is invisible', async () => {
  await withDatabase(async () => {
    seed();
    const inRoom = send('room', OWNER, 'in room', 'x-1').message!;
    const inRoom2 = send('room2', OWNER, 'in room2', 'x-2').message!;
    const api = await serverFor(MEMBER), outsider = await serverFor(OUTSIDER);
    try {
      const found = await api.get(`/api/sessions/room/internal-messages/${inRoom.id}`);
      assert.equal(found.status, 200);
      assert.deepEqual(await found.json(), inRoom);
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
    send('room', OWNER, '@member hi', 'f-1');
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

test('read-all and room markRead: the room cursor marks only rows at or below its sequence', async () => {
  await withDatabase(async () => {
    seed();
    const api = await serverFor(MEMBER);
    try {
      for (const index of [1, 2, 3]) send('room', OWNER, `@member ${index}`, `m-${index}`);
      const marked = await api.post('/api/sessions/room/internal-read', { sequence: 2 });
      assert.equal(marked.status, 200);
      assert.equal((await marked.json()).lastReadSequence, 2, 'the room DTO is unchanged');
      const rows = getConnection().prepare(`SELECT x.sequence, n.read_at IS NOT NULL read FROM session_internal_notifications n
        JOIN session_internal_messages x ON x.id=n.message_id WHERE n.user_id=? ORDER BY x.sequence`).all(MEMBER);
      assert.deepEqual(rows, [{ sequence: 1, read: 1 }, { sequence: 2, read: 1 }, { sequence: 3, read: 0 }]);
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
    for (let index = 1; index <= 3; index += 1) send('room', OWNER, `@member page ${index}`, `p-${index}`);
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
    send('room', OWNER, '@member trigger prune', 'ret-1');
    assert.equal(notificationsOf(MEMBER), 502, 'unread is never traded for new');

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

test('sender caps: the 21st in an hour and the 51st in a day create no row; message and mention still stored', async () => {
  await withDatabase(() => {
    seed();
    bulkNotifications('room', MEMBER, OWNER, 20);
    const hourly = send('room', OWNER, '@member over hourly cap', 'cap-1');
    assert.deepEqual(hourly.mentionedUserIds, [MEMBER]);
    assert.deepEqual(hourly.notifiedUserIds, []);
    assert.equal(mentionsOf(hourly.message!.id), 1, 'the room badge still counts it');
    assert.equal(notificationsOf(MEMBER), 20);

    getConnection().exec('DELETE FROM session_internal_notifications');
    bulkNotifications('room', MEMBER, OWNER, 50, '-3 hours');
    assert.deepEqual(send('room', OWNER, '@member over daily cap', 'cap-2').notifiedUserIds, []);
    assert.equal(notificationsOf(MEMBER), 50);
    assert.deepEqual(send('room', MEMBER, '@Sara other pair', 'cap-3').notifiedUserIds, [SARA],
      'caps are per sender and recipient pair');
  });
});

test('one content-free log line per send that resolved mentions', async () => {
  await withDatabase(() => {
    seed();
    const lines: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: unknown, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return (original as any)(chunk, ...rest);
    };
    try {
      send('room', OWNER, '@member top-secret-body', 'log-1');
      send('room', OWNER, 'no mention here', 'log-2');
    } finally { (process.stdout as any).write = original; }
    const logged = lines.filter(line => line.includes('internal_chat_mentions'));
    assert.equal(logged.length, 1);
    const entry = JSON.parse(logged[0]);
    assert.deepEqual({ mentioned: entry.mentioned, notified: entry.notified, suppressed: entry.suppressed }, { mentioned: 1, notified: 1, suppressed: 0 });
    assert.equal(logged[0].includes('top-secret-body'), false);
    assert.equal(logged[0].includes('member'), false, 'no username in the log line');
  });
});

test('cascades on message, session and user delete; a deleted actor leaves actor null', async () => {
  await withDatabase(() => {
    seed();
    const db = getConnection(); db.pragma('foreign_keys = ON');
    const message = send('room', OWNER, '@member @sara', 'del-1').message!;
    send('room2', OWNER, '@member', 'del-2');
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
    const message = send('room', OWNER, '@member hi', 'z-1').message!;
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

test('NASSAJ_MENTION_NOTIFICATIONS_ENABLED off: chat and mention rows work, no notification row, 404, no frame', async () => {
  await withDatabase(async () => {
    seed();
    const member = socketOf(MEMBER);
    const author = await serverFor(OWNER), reader = await serverFor(MEMBER);
    try {
      for (const value of ['0', 'false', ' FALSE ']) {
        process.env.NASSAJ_MENTION_NOTIFICATIONS_ENABLED = value;
        assert.equal(isMentionNotificationsReady(), false, value);
      }
      const sent = await author.post('/api/sessions/room/internal-messages', { body: '@member while off', clientMessageId: 'k-1' });
      assert.equal(sent.status, 201, 'team chat keeps working');
      const message = await sent.json();
      assert.equal(mentionsOf(message.id), 1, 'the room mention badge still counts it');
      assert.equal(notificationsOf(MEMBER), 0, 'no notification row while off');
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
      assert.equal((await author.post('/api/sessions/room/internal-messages', { body: '@member on', clientMessageId: 'k-2' })).status, 201);
      assert.equal(notificationsOf(MEMBER), 1);
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 1 });
    } finally {
      delete process.env.NASSAJ_MENTION_NOTIFICATIONS_ENABLED;
      member.close();
      await Promise.all([author.close(), reader.close()]);
    }
  });
});
