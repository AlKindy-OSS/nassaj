/**
 * ADR-239 Slice 1 acceptance (server half, real database and real routes):
 * a person mentioned in the MAIN chat gets the ADR-238 notification once the
 * turn is proven started, never for a refused, scheduled or relayed turn, and
 * only while they can read the session.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  chatMentionIngressDb, closeConnection, createStartedTurnAcceptor, getConnection, initializeDatabase, mentionOriginForPrincipal,
  messageCoordinationDb, sessionsDb, stopReconcileScheduler, userDb,
} from '@/modules/database/index.js';
import { isSessionAccessibleByUser } from '@/modules/providers/index.js';
import { connectedClients } from '@/modules/websocket/index.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-210 test hook: install a known secret for the masked excerpt.
import { configureDisplayMaskForTests } from '@/services/display-secret-mask.js';

import { seedRoom, storeRoomMessage } from './__tests__/room-fixtures.js';
import { configureInternalChatSessionAccess, isMentionNotificationsReady } from './access.js';
import {
  cancelChatMentionRetries, installChatMentionHooks, isMainChatMentionsReady, resolveChatMentions,
  sweepUnresolvedChatMentions,
} from './chat-mentions.js';
import { createMentionableRouter } from './mentionable.routes.js';
import { resetUsernameIndexProbe } from './mentions.js';
import { configureNotificationSockets, notificationRealtime, type NotificationSocket } from './notification.realtime.js';
import { createNotificationsRouter } from './notification.routes.js';

const OWNER = 1, MEMBER = 2, OUTSIDER = 3, SARA = 4, GHOST = 5;
let projectPath = '';
const tracked = new Map<number, Set<NotificationSocket>>();
const tick = () => new Promise(resolve => setImmediate(resolve));
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function withDatabase(run: () => void | Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp('/var/tmp/chat-mentions-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '1';
  projectPath = path.join(directory, 'project');
  await mkdir(projectPath, { recursive: true });
  await initializeDatabase();
  stopReconcileScheduler();
  configureInternalChatSessionAccess(isSessionAccessibleByUser);
  resetUsernameIndexProbe();
  installChatMentionHooks();
  configureNotificationSockets({
    socketsOfUser: userId => tracked.get(userId) ?? [],
    isChatSocket: socket => connectedClients.has(socket as never),
  });
  try { await run(); } finally {
    cancelChatMentionRetries();
    notificationRealtime.cancelAll();
    configureNotificationSockets(null);
    tracked.clear();
    configureInternalChatSessionAccess(null);
    configureDisplayMaskForTests(null);
    for (const key of ['PROJECT_MEMBERSHIP_ENFORCE', 'NASSAJ_INTERNAL_SESSION_CHAT_ENABLED',
      'NASSAJ_MAIN_CHAT_MENTIONS_ENABLED', 'NASSAJ_MENTION_NOTIFICATIONS_ENABLED']) delete process.env[key];
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

const projectIdOf = (sessionId: string) => (getConnection().prepare(`SELECT project_id FROM sessions s
  JOIN projects p ON p.project_path=s.project_path WHERE s.session_id=?`).get(sessionId) as { project_id: string }).project_id;

/** Session `chat-x` owned by OWNER; OWNER, MEMBER, SARA, GHOST are project members; OUTSIDER is not. */
function seed() {
  const db = getConnection();
  for (const [id, username] of [[OWNER, 'owner'], [MEMBER, 'member'], [OUTSIDER, 'outsider'], [SARA, 'Sara'],
    [GHOST, 'ghost']] as const) {
    db.prepare("INSERT INTO users(id,username,password_hash) VALUES(?,?,'test-hash')").run(id, username);
  }
  for (const sessionId of ['chat-x', 'chat-y']) {
    sessionsDb.createSession(sessionId, 'claude', projectPath);
    db.prepare("INSERT INTO session_participants(session_id,user_id,role,attribution) VALUES(?,1,'owner','spawn')").run(sessionId);
  }
  for (const userId of [OWNER, MEMBER, SARA, GHOST]) {
    db.prepare('INSERT INTO project_members(project_id,user_id) VALUES(?,?)').run(projectIdOf('chat-x'), userId);
  }
  userDb.setStatus(GHOST, 'disabled');
}

type Turn = { id: string; author?: number; sessionId?: string | null; text: string; kind?: string; provider?: string };

/** Claims the turn the way dispatchProviderCommand does, under the given authentication kind. */
function claim(turn: Turn) {
  const result = messageCoordinationDb.claim({
    sessionId: turn.sessionId === undefined ? 'chat-x' : turn.sessionId, clientMsgId: turn.id,
    userId: turn.author ?? OWNER, provider: turn.provider ?? 'claude', canonicalContent: turn.text,
    coordinationLevel: 'direct',
    mentionOrigin: mentionOriginForPrincipal({ id: turn.author ?? OWNER, authenticationKind: turn.kind ?? 'session' }),
  });
  assert.equal(result.action, 'dispatch', turn.id);
}

/** Claims, then delivers `frames` activity frames through one per-turn acceptor. */
async function startTurn(turn: Turn, frames = 1) {
  claim(turn);
  const acceptor = createStartedTurnAcceptor();
  for (let index = 0; index < frames; index += 1) {
    acceptor.accept({ clientMsgId: turn.id, userId: turn.author ?? OWNER, provider: turn.provider ?? 'claude',
      sessionId: (turn.sessionId ?? 'chat-x') as string });
  }
  await tick(); await tick();
  return acceptor;
}

const count = (sql: string, ...args: unknown[]) => (getConnection().prepare(sql).get(...args) as { n: number }).n;
const chatRowsOf = (userId: number) => count(`SELECT count(*) n FROM session_internal_notifications
  WHERE user_id=? AND kind='chat_mention'`, userId);
const ingressIdOf = (clientMsgId: string) => count('SELECT id n FROM message_coordination_ingress WHERE client_msg_id=?', clientMsgId);

async function serverFor(userId: number) {
  const app = express(); app.use(express.json());
  app.use((req: any, _res, next) => { req.user = { id: userId }; next(); });
  app.use(createMentionableRouter());
  app.use('/api/notifications', createNotificationsRouter());
  const server = await new Promise<any>(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    get: async (url: string) => fetch(`${base}${url}`),
    post: async (url: string) => fetch(`${base}${url}`, { method: 'POST' }),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function socketOf(userId: number) {
  const frames: any[] = [];
  const socket = { readyState: 1, userId, send: (frame: string) => frames.push(JSON.parse(frame)) };
  connectedClients.add(socket as never);
  if (!tracked.has(userId)) tracked.set(userId, new Set());
  tracked.get(userId)!.add(socket);
  return { frames, close: () => { connectedClients.delete(socket as never); tracked.get(userId)?.delete(socket); } };
}

test('(a) B mentions A in the main chat of X: A gets a count frame within 2 s, the row and its link target', async () => {
  await withDatabase(async () => {
    seed();
    const member = socketOf(MEMBER);
    const reader = await serverFor(MEMBER);
    try {
      assert.equal(isMainChatMentionsReady(), true);
      const started = Date.now();
      await startTurn({ id: 'a-1', text: 'please review @member, thanks' });
      while (member.frames.length === 0 && Date.now() - started < 2000) await wait(20);
      assert.deepEqual(member.frames, [{ type: 'notifications.count', unreadCount: 1 }]);
      const listed = await (await reader.get('/api/notifications')).json();
      assert.equal(listed.unreadCount, 1);
      const [item] = listed.items;
      assert.equal(item.kind, 'chat_mention');
      assert.equal(item.sessionId, 'chat-x');
      assert.equal(item.messageId, null);
      assert.equal(item.sequence, null);
      assert.deepEqual(item.actor, { userId: OWNER, username: 'owner' });
      assert.equal(item.excerpt, 'please review @member, thanks');
      assert.deepEqual(await (await reader.post(`/api/notifications/${item.id}/read`)).json(), { unreadCount: 0 });
    } finally {
      member.close();
      await reader.close();
    }
  });
});

test('the transition fires once across many activity frames; the text reaches the store verbatim', async () => {
  await withDatabase(async () => {
    seed();
    await startTurn({ id: 'once-1', text: '@member @Sara hi' }, 25);
    assert.equal(chatRowsOf(MEMBER), 1);
    assert.equal(chatRowsOf(SARA), 1, 'case-insensitive match through idx_users_username_lower');
    const row = getConnection().prepare(`SELECT canonical_content text, lifecycle_status status
      FROM message_coordination_ingress WHERE client_msg_id='once-1'`).get() as { text: string; status: string };
    assert.deepEqual(row, { text: '@member @Sara hi', status: 'started' });
  });
});

test('(e) a turn refused as session_busy notifies nobody; the same turn re-sent later notifies once', async () => {
  await withDatabase(async () => {
    seed();
    claim({ id: 'busy-1', text: '@member now' });
    messageCoordinationDb.recordVerdict({ clientMsgId: 'busy-1', userId: OWNER, provider: 'claude', sessionId: 'chat-x' },
      'not_started', { kind: 'complete', code: 'session_busy', notStarted: true });
    await tick();
    assert.equal(chatRowsOf(MEMBER), 0);
    await startTurn({ id: 'busy-1', text: '@member now' }, 3);
    assert.equal(chatRowsOf(MEMBER), 1);
  });
});

test('(i) scheduled and peer-relay turns never notify, even with an interactive-looking clientMsgId', async () => {
  await withDatabase(async () => {
    seed();
    for (const id of ['scheduled:9', 'peer:7', 'msg-looks-human']) {
      await startTurn({ id, text: `@member from ${id}`, kind: 'internal_service' });
    }
    for (const kind of ['platform_unverified', 'password_change', undefined]) {
      assert.equal(mentionOriginForPrincipal({ id: OWNER, authenticationKind: kind }), null, String(kind));
    }
    assert.equal(mentionOriginForPrincipal(null), null);
    assert.equal(mentionOriginForPrincipal({ id: OWNER, authenticationKind: 'device_session' }), 'interactive');
    await sweepUnresolvedChatMentions();
    assert.equal(chatRowsOf(MEMBER), 0);
  });
});

test('N2: a frame before the session is bound does not use up the transition', async () => {
  await withDatabase(async () => {
    seed();
    claim({ id: 'new-1', sessionId: null, text: 'hello @member' });
    const acceptor = createStartedTurnAcceptor();
    const frame = { clientMsgId: 'new-1', userId: OWNER, provider: 'claude', sessionId: 'chat-x' };
    assert.equal(acceptor.accept(frame), false, 'unbound row: nothing transitions');
    assert.equal(messageCoordinationDb.bindSession('new-1', OWNER, 'chat-x', 'claude'), true);
    assert.equal(acceptor.accept(frame), true);
    await tick(); await tick();
    assert.equal(chatRowsOf(MEMBER), 1);
  });
});

test('N1: a turn started while main-chat mentions are off never notifies after they are switched back on', async () => {
  await withDatabase(async () => {
    seed();
    process.env.NASSAJ_MAIN_CHAT_MENTIONS_ENABLED = 'false';
    assert.equal(isMainChatMentionsReady(), false);
    await startTurn({ id: 'off-1', text: '@member while off' });
    delete process.env.NASSAJ_MAIN_CHAT_MENTIONS_ENABLED;
    await sweepUnresolvedChatMentions();
    assert.equal(resolveChatMentions(ingressIdOf('off-1')), 'already_resolved');
    assert.equal(chatRowsOf(MEMBER), 0);
  });
});

test('(h) kill switch off: no chat row, mentionable 404, chat rows hidden; stored room mentions still count', async () => {
  await withDatabase(async () => {
    seed();
    await startTurn({ id: 'h-1', text: '@member before' });
    const reader = await serverFor(MEMBER);
    try {
      process.env.NASSAJ_MAIN_CHAT_MENTIONS_ENABLED = '0';
      assert.equal(isMentionNotificationsReady(), true, 'ADR-238 is independent of the new switch');
      await startTurn({ id: 'h-2', text: '@member during' });
      assert.equal(chatRowsOf(MEMBER), 1, 'only the row written before the switch');
      assert.equal((await reader.get('/api/sessions/chat-x/mentionable?q=')).status, 404);
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 0 });
      seedRoom('chat-x', OWNER, [[MEMBER, 'member']]);
      storeRoomMessage('chat-x', OWNER, '@member in the room', { mentions: [MEMBER] });
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 1 },
        'a stored room mention is independent of the new switch');
    } finally { await reader.close(); }
  });
});

test('(f) A loses project access: the row and its count disappear; restored access brings them back', async () => {
  await withDatabase(async () => {
    seed();
    process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
    await startTurn({ id: 'f-1', text: '@member look' });
    const reader = await serverFor(MEMBER);
    try {
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 1 });
      getConnection().prepare('DELETE FROM project_members WHERE user_id=?').run(MEMBER);
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 0 });
      assert.equal((await (await reader.get('/api/notifications')).json()).items.length, 0);
      getConnection().prepare('INSERT INTO project_members(project_id,user_id) VALUES(?,?)').run(projectIdOf('chat-x'), MEMBER);
      assert.deepEqual(await (await reader.get('/api/notifications/unread-count')).json(), { unreadCount: 1 });
    } finally { await reader.close(); }
  });
});

test('(g) deleting the session\'s ingress rows (session delete) removes the chat rows through the FK', async () => {
  await withDatabase(async () => {
    seed();
    await startTurn({ id: 'g-1', text: '@member x' });
    assert.equal(chatRowsOf(MEMBER), 1);
    getConnection().prepare("DELETE FROM message_coordination_ingress WHERE session_id='chat-x'").run();
    assert.equal(chatRowsOf(MEMBER), 0);
    await startTurn({ id: 'g-2', text: '@member y' });
    getConnection().prepare('DELETE FROM users WHERE id=?').run(MEMBER);
    assert.equal(chatRowsOf(MEMBER), 0, 'user delete cascades too');
  });
});

test('who is notified: readers only, author dropped, inactive dropped, `all` reaches a non-member', async () => {
  await withDatabase(async () => {
    seed();
    await startTurn({ id: 'w-1', text: '@owner @ghost @outsider @nobody @member' });
    assert.equal(chatRowsOf(OWNER), 0, 'self-mention');
    assert.equal(chatRowsOf(GHOST), 0, 'inactive account');
    assert.equal(chatRowsOf(OUTSIDER), 1, 'visibility all: anyone who can read the session');
    process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
    await startTurn({ id: 'w-2', text: '@outsider again' });
    assert.equal(chatRowsOf(OUTSIDER), 1, 'visibility members: a non-reader is plain text');
  });
});

test('code is excluded: fences, inline spans and an unclosed fence notify nobody', async () => {
  await withDatabase(async () => {
    seed();
    await startTurn({ id: 'c-1', text: '```\n@member\n```\n`@member` and @types/member' });
    await startTurn({ id: 'c-2', text: 'log:\n~~~\nERROR @member failed' });
    assert.equal(chatRowsOf(MEMBER), 0);
  });
});

test('a missing sessions row defers resolution; the sweep notifies once it appears and gives up after 24 h', async () => {
  await withDatabase(async () => {
    seed();
    await startTurn({ id: 'late-1', sessionId: 'late-x', text: '@member brand new' });
    assert.equal(chatRowsOf(MEMBER), 0);
    assert.equal(resolveChatMentions(ingressIdOf('late-1')), 'deferred');
    sessionsDb.createSession('late-x', 'kimi', projectPath);
    await sweepUnresolvedChatMentions();
    assert.equal(chatRowsOf(MEMBER), 1);
    await startTurn({ id: 'late-2', sessionId: 'never-x', text: '@member lost' });
    getConnection().prepare(`UPDATE message_coordination_ingress SET accepted_at=? WHERE client_msg_id='late-2'`)
      .run(new Date(Date.now() - 25 * 3600_000).toISOString());
    await sweepUnresolvedChatMentions();
    assert.equal(count(`SELECT count(*) n FROM message_coordination_ingress WHERE client_msg_id='late-2'
      AND mention_resolved_at IS NOT NULL`), 1, 'given up and stamped');
  });
});

test('exactly once: a second resolver of the same turn writes nothing', async () => {
  await withDatabase(async () => {
    seed();
    process.env.NASSAJ_MAIN_CHAT_MENTIONS_ENABLED = '1';
    claim({ id: 'x-1', text: '@member twice' });
    getConnection().prepare(`UPDATE message_coordination_ingress SET lifecycle_status='started',
      accepted_at=? WHERE client_msg_id='x-1'`).run(new Date().toISOString());
    const id = ingressIdOf('x-1');
    assert.deepEqual([resolveChatMentions(id), resolveChatMentions(id)], ['resolved', 'already_resolved']);
    assert.equal(chatRowsOf(MEMBER), 1);
  });
});

test('caps are shared across kinds: 20 stored room mentions in an hour suppress the next chat mention', async () => {
  await withDatabase(async () => {
    seed();
    seedRoom('chat-x', OWNER, [[MEMBER, 'member']]);
    for (let index = 0; index < 20; index += 1) storeRoomMessage('chat-x', OWNER, `@member ${index}`, { mentions: [MEMBER] });
    await startTurn({ id: 'cap-chat', text: '@member one more' });
    assert.equal(chatRowsOf(MEMBER), 0);
  });
});

test('caps: 50 rows from one sender in a day suppress the next; another sender pair is unaffected', async () => {
  await withDatabase(async () => {
    seed();
    seedRoom('chat-x', OWNER, [[MEMBER, 'member']]);
    for (let index = 0; index < 50; index += 1) storeRoomMessage('chat-x', OWNER, `@member ${index}`, { mentions: [MEMBER] });
    getConnection().exec("UPDATE session_internal_notifications SET created_at=datetime('now','-3 hours')");
    await startTurn({ id: 'cap-daily', text: '@member over daily cap' });
    assert.equal(chatRowsOf(MEMBER), 0);
  });
});

test('the excerpt is masked before the 140-grapheme cut', async () => {
  await withDatabase(async () => {
    seed();
    const secret = 'sk-' + 'live-ZXCVBNMASDFGHJKLQWERTYUIOP1234567890';
    configureDisplayMaskForTests({
      env: () => undefined, readSetting: () => null, serviceLiterals: () => [],
      allUserIds: () => [OWNER], vendorLiterals: () => [secret], sharedVendorLiterals: () => [],
    });
    await startTurn({ id: 'm-1', text: `@member ${'x'.repeat(125)} ${secret} tail` });
    const reader = await serverFor(MEMBER);
    try {
      const [item] = (await (await reader.get('/api/notifications')).json()).items;
      assert.ok(!item.excerpt.includes(secret.slice(0, 10)), item.excerpt);
    } finally { await reader.close(); }
  });
});

test('mentionable: participants and project members only, caller excluded, N3 read gate, 404 for non-readers', async () => {
  await withDatabase(async () => {
    seed();
    getConnection().prepare("INSERT INTO session_participants(session_id,user_id,role,attribution) VALUES('chat-x',?,'participant','spawn')")
      .run(OUTSIDER);
    const owner = await serverFor(OWNER), outsider = await serverFor(OUTSIDER);
    try {
      const names = async (url: string, server = owner) => (await (await server.get(url)).json()).items
        .map((item: { username: string }) => item.username).sort();
      assert.deepEqual(await names('/api/sessions/chat-x/mentionable?q='), ['Sara', 'member', 'outsider']);
      assert.deepEqual(await names('/api/sessions/chat-x/mentionable?q=SA'), ['Sara']);
      assert.deepEqual(await names(`/api/projects/${projectIdOf('chat-x')}/mentionable?q=`), ['Sara', 'member']);
      process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
      assert.deepEqual(await names('/api/sessions/chat-x/mentionable?q='), ['Sara', 'member'], 'N3: lost read access');
      assert.equal((await outsider.get('/api/sessions/chat-x/mentionable?q=')).status, 404);
      assert.equal((await owner.get('/api/sessions/nope/mentionable?q=')).status, 404);
      assert.equal((await owner.get(`/api/sessions/chat-x/mentionable?q=${'a'.repeat(200)}`)).status, 404);
    } finally { await Promise.all([owner.close(), outsider.close()]); }
  });
});

test('M-1: the boot sweep never notifies a turn older than 24 h, even when its session exists', async () => {
  await withDatabase(async () => {
    seed();
    process.env.NASSAJ_MAIN_CHAT_MENTIONS_ENABLED = '0';
    claim({ id: 'old-1', text: '@member from yesterday' });
    claim({ id: 'old-2', text: '@Sara from yesterday' });
    delete process.env.NASSAJ_MAIN_CHAT_MENTIONS_ENABLED;
    const old = new Date(Date.now() - 25 * 3600_000).toISOString();
    getConnection().prepare(`UPDATE message_coordination_ingress SET lifecycle_status='started', accepted_at=?
      WHERE client_msg_id IN ('old-1','old-2')`).run(old);
    assert.equal(sweepUnresolvedChatMentions(), 0);
    assert.equal(chatRowsOf(MEMBER) + chatRowsOf(SARA), 0, 'stale turns never notify');
    assert.equal(count(`SELECT count(*) n FROM message_coordination_ingress WHERE client_msg_id IN ('old-1','old-2')
      AND mention_resolved_at IS NOT NULL`), 2, 'stamped resolved with nobody');
    assert.equal(resolveChatMentions(ingressIdOf('old-1')), 'already_resolved');
  });
});

test('M-1: a direct resolution of a turn older than 24 h gives up, whatever the reason', async () => {
  await withDatabase(async () => {
    seed();
    claim({ id: 'old-3', text: '@member stale' });
    getConnection().prepare(`UPDATE message_coordination_ingress SET lifecycle_status='started', accepted_at=?
      WHERE client_msg_id='old-3'`).run(new Date(Date.now() - 25 * 3600_000).toISOString());
    assert.equal(resolveChatMentions(ingressIdOf('old-3')), 'gave_up');
    assert.equal(chatRowsOf(MEMBER), 0);
  });
});

test('M-1: a row whose resolution throws does not block the rest of the sweep', async () => {
  await withDatabase(async () => {
    seed();
    process.env.NASSAJ_MAIN_CHAT_MENTIONS_ENABLED = '0';
    claim({ id: 'bad-1', text: '@Sara first' });
    claim({ id: 'good-1', text: '@member second' });
    delete process.env.NASSAJ_MAIN_CHAT_MENTIONS_ENABLED;
    getConnection().prepare(`UPDATE message_coordination_ingress SET lifecycle_status='started', accepted_at=?
      WHERE client_msg_id IN ('bad-1','good-1')`).run(new Date().toISOString());
    const bad = ingressIdOf('bad-1');
    const original = chatMentionIngressDb.read;
    chatMentionIngressDb.read = (id: number) => {
      if (id === bad) throw new Error('injected');
      return original(id);
    };
    try {
      assert.equal(sweepUnresolvedChatMentions(), 1);
    } finally { chatMentionIngressDb.read = original; }
    assert.equal(chatRowsOf(MEMBER), 1);
    assert.equal(chatRowsOf(SARA), 0);
  });
});

test('ADR-241: deleting a session (user delete, purge with FKs on) removes its chat-mention rows by cascade', async () => {
  await withDatabase(async () => {
    seed();
    await startTurn({ id: 'p-1', text: '@member in x' });
    await startTurn({ id: 'p-2', sessionId: 'chat-y', text: '@member in y' });
    assert.equal(chatRowsOf(MEMBER), 2);
    assert.equal(sessionsDb.deleteSessionById('chat-x',
      { reason: 'user_session', actorUserId: OWNER, projectId: projectIdOf('chat-x') }), true);
    assert.equal(count("SELECT count(*) n FROM message_coordination_ingress WHERE session_id='chat-x'"), 0);
    assert.equal(chatRowsOf(MEMBER), 1, 'only the deleted session\'s row is gone');
    assert.equal(count(`SELECT count(*) n FROM session_internal_notifications n JOIN message_coordination_ingress i
      ON i.id=n.ingress_id WHERE i.session_id='chat-y'`), 1);
    assert.deepEqual(getConnection().pragma('foreign_key_check'), []);
  });
});
