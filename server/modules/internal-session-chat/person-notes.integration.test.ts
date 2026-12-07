/**
 * ADR-243 Slice 1 acceptance, server half (real database, real routes): a
 * message addressed to a person is stored as a note, never as a provider turn;
 * the addressee is notified; readers see it; non-readers see nothing.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  closeConnection, getConnection, initializeDatabase, resetChatMentionsSchemaProbe, sessionsDb, stopReconcileScheduler,
  userDb,
} from '@/modules/database/index.js';
import { isSessionAccessibleByUser } from '@/modules/providers/index.js';

import { configureInternalChatSessionAccess } from './access.js';
import { resetUsernameIndexProbe } from './mentions.js';
import { createNotificationsRouter } from './notification.routes.js';
import { notificationRealtime } from './notification.realtime.js';
import { classifyPersonAddress } from './person-notes.classifier.js';
import {
  configurePersonNoteBroadcast, createPersonNotesRouter, isPersonNotesReady, personNotePromptRefusal,
} from './person-notes.js';

const OWNER = 1, MEMBER = 2, OUTSIDER = 3, AYAT = 4, GHOST = 5;
let projectPath = '';
const frames: Array<{ sessionId: string; frame: Record<string, unknown> }> = [];

async function withDatabase(run: () => void | Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp('/var/tmp/person-notes-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  projectPath = path.join(directory, 'project');
  await mkdir(projectPath, { recursive: true });
  await initializeDatabase();
  stopReconcileScheduler();
  resetChatMentionsSchemaProbe();
  configureInternalChatSessionAccess(isSessionAccessibleByUser);
  resetUsernameIndexProbe();
  configurePersonNoteBroadcast((sessionId, serialized) => { frames.push({ sessionId, frame: JSON.parse(serialized) }); });
  try { await run(); } finally {
    notificationRealtime.cancelAll();
    configurePersonNoteBroadcast(null);
    configureInternalChatSessionAccess(null);
    frames.length = 0;
    for (const key of ['PROJECT_MEMBERSHIP_ENFORCE', 'NASSAJ_CHAT_PERSON_NOTES_ENABLED']) delete process.env[key];
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

const projectIdOf = (sessionId: string) => (getConnection().prepare(`SELECT project_id FROM sessions s
  JOIN projects p ON p.project_path=s.project_path WHERE s.session_id=?`).get(sessionId) as { project_id: string }).project_id;

/** Session `chat-x` owned by OWNER; OWNER, MEMBER, AYAT, GHOST are project members; OUTSIDER is not. */
function seed() {
  const db = getConnection();
  for (const [id, username] of [[OWNER, 'nawras'], [MEMBER, 'member'], [OUTSIDER, 'salem'], [AYAT, 'ayat'],
    [GHOST, 'ghost']] as const) {
    db.prepare("INSERT INTO users(id,username,password_hash) VALUES(?,?,'test-hash')").run(id, username);
  }
  sessionsDb.createSession('chat-x', 'claude', projectPath);
  db.prepare("INSERT INTO session_participants(session_id,user_id,role,attribution) VALUES('chat-x',1,'owner','spawn')").run();
  for (const userId of [OWNER, MEMBER, AYAT, GHOST]) {
    db.prepare('INSERT INTO project_members(project_id,user_id) VALUES(?,?)').run(projectIdOf('chat-x'), userId);
  }
  userDb.setStatus(GHOST, 'disabled');
}

async function serverFor(userId: number) {
  const app = express(); app.use(express.json());
  app.use((req: any, _res, next) => { req.user = { id: userId }; next(); });
  app.use(createPersonNotesRouter());
  app.use('/api/notifications', createNotificationsRouter());
  const server = await new Promise<any>(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    get: async (url: string) => fetch(`${base}${url}`),
    post: async (url: string, body: unknown) => fetch(`${base}${url}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

const n = (sql: string, ...args: unknown[]) => (getConnection().prepare(sql).get(...args) as { n: number }).n;

test('classifier: the owner\'s acceptance table (a, f, g, h, i)', async () => withDatabase(() => {
  seed();
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
  const kind = (text: string, sessionId: string | null = 'chat-x') => classifyPersonAddress(text, OWNER, sessionId);
  assert.equal(kind('@ayat الصور كثيرة، راجعيها').kind, 'note', '(a) field incident text');
  assert.equal(kind('@ayatالصور كثيرة').kind, 'note', '(h) glued Arabic');
  assert.equal(kind('@AYAT hi').kind, 'note', 'N4: same lower() fold as usernameMatchSql');
  assert.equal(kind('راجع ما كتبته @ayat').kind, 'prompt', '(f) mid-text mention stays a prompt');
  assert.equal(kind('@nobody نص').kind, 'prompt', '(g) no such account');
  assert.equal(kind('@nawras note to self').kind, 'prompt', 'own name');
  assert.equal(kind('@ghost hi').kind, 'prompt', 'inactive account');
  assert.equal(kind('/review @ayat').kind, 'prompt', 'commands are never notes');
  assert.deepEqual(kind('@salem هل رأيت؟'), { kind: 'refused', code: 'addressee_cannot_read', names: ['salem'] }, '(i)');
  assert.deepEqual(kind('@ayat @nobody hi'), { kind: 'refused', code: 'addressee_cannot_read', names: ['nobody'] });
  assert.deepEqual(kind('@ayat hi', null), { kind: 'refused', code: 'note_needs_session', names: [] });
  const note = kind('@ayat, @member: راجعا');
  assert.equal(note.kind, 'note');
  assert.deepEqual(note.kind === 'note' && note.addressees.map(a => a.username), ['ayat', 'member']);
}));

test('POST stores a note, notifies the addressee, broadcasts it, and creates no provider turn (a, b, k)', async () =>
  withDatabase(async () => {
    seed();
    assert.equal(isPersonNotesReady(), true);
    const nawras = await serverFor(OWNER), ayat = await serverFor(AYAT);
    try {
      const response = await nawras.post('/api/sessions/chat-x/notes', { body: '@ayat الصور كثيرة', clientMsgId: 'n-1' });
      assert.equal(response.status, 201);
      const { note, notified } = await response.json() as any;
      assert.equal(notified, 1);
      assert.equal(note.sessionId, 'chat-x');
      assert.deepEqual(note.author, { userId: OWNER, username: 'nawras' });
      assert.deepEqual(note.addressees, [{ userId: AYAT, username: 'ayat' }]);
      assert.equal(n('SELECT count(*) n FROM message_coordination_ingress'), 0, 'no ingress row, no turn');
      assert.deepEqual(frames.map(f => [f.sessionId, f.frame.type]), [['chat-x', 'session.note.created']]);
      assert.equal((frames[0].frame.note as any).id, note.id);

      const again = await nawras.post('/api/sessions/chat-x/notes', { body: '@ayat الصور كثيرة', clientMsgId: 'n-1' });
      assert.equal(again.status, 200, 'same clientMsgId is idempotent');
      assert.equal(((await again.json()) as any).duplicate, true);
      assert.equal(n('SELECT count(*) n FROM session_chat_notes'), 1);

      const list = await (await ayat.get('/api/sessions/chat-x/notes')).json() as any;
      assert.deepEqual(list.items.map((item: any) => item.body), ['@ayat الصور كثيرة']);
      const inbox = await (await ayat.get('/api/notifications')).json() as any;
      const row = inbox.items.find((item: any) => item.kind === 'chat_note');
      assert.ok(row, 'chat_note row listed');
      assert.equal(row.noteId, note.id);
      assert.equal(row.sessionId, 'chat-x');
      assert.equal(((await (await ayat.get('/api/notifications/unread-count')).json()) as any).unreadCount, 1);
    } finally { await nawras.close(); await ayat.close(); }
  }));

test('POST refuses text that is not a note, and a non-reader addressee; nothing stored', async () => withDatabase(async () => {
  seed();
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
  const nawras = await serverFor(OWNER);
  try {
    const prompt = await nawras.post('/api/sessions/chat-x/notes', { body: 'راجع ما كتبته @ayat', clientMsgId: 'p-1' });
    assert.equal(prompt.status, 422);
    assert.deepEqual(await prompt.json(), { error: 'not_a_note' });
    const refused = await nawras.post('/api/sessions/chat-x/notes', { body: '@salem hi', clientMsgId: 'p-2' });
    assert.equal(refused.status, 422);
    const body = await refused.json() as any;
    assert.equal(body.error, 'addressee_cannot_read');
    assert.deepEqual(body.names, ['salem']);
    assert.equal((await nawras.post('/api/sessions/chat-x/notes', { body: '', clientMsgId: 'p-3' })).status, 400);
    assert.equal(n('SELECT count(*) n FROM session_chat_notes'), 0);
  } finally { await nawras.close(); }
}));

test('read and write gates: a non-member gets 404 for both; flag off is 404 (k, §7)', async () => withDatabase(async () => {
  seed();
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
  const nawras = await serverFor(OWNER), salem = await serverFor(OUTSIDER);
  try {
    assert.equal((await nawras.post('/api/sessions/chat-x/notes', { body: '@ayat hi', clientMsgId: 'k-1' })).status, 201);
    assert.equal((await salem.get('/api/sessions/chat-x/notes')).status, 404);
    assert.equal((await salem.post('/api/sessions/chat-x/notes', { body: '@ayat hi', clientMsgId: 'k-2' })).status, 404);
    assert.equal((await nawras.get('/api/sessions/nope/notes')).status, 404);
    process.env.NASSAJ_CHAT_PERSON_NOTES_ENABLED = '0';
    assert.equal(isPersonNotesReady(), false);
    assert.equal((await nawras.get('/api/sessions/chat-x/notes')).status, 404);
  } finally { await nawras.close(); await salem.close(); }
}));

test('GET pages with after/before/limit in ascending order', async () => withDatabase(async () => {
  seed();
  const nawras = await serverFor(OWNER);
  try {
    for (let index = 1; index <= 5; index += 1) {
      assert.equal((await nawras.post('/api/sessions/chat-x/notes', { body: `@ayat ${index}`, clientMsgId: `g-${index}` })).status, 201);
    }
    const latest = await (await nawras.get('/api/sessions/chat-x/notes?limit=2')).json() as any;
    assert.deepEqual(latest.items.map((item: any) => item.body), ['@ayat 4', '@ayat 5']);
    assert.equal(latest.hasMore, true);
    const after = await (await nawras.get(`/api/sessions/chat-x/notes?after=${latest.items[0].id}`)).json() as any;
    assert.deepEqual(after.items.map((item: any) => item.body), ['@ayat 5']);
    assert.equal(after.hasMore, false);
    assert.equal((await nawras.get('/api/sessions/chat-x/notes?limit=0')).status, 400);
  } finally { await nawras.close(); }
}));

test('H1: without the third notification shape a note is stored and shown, with no badge', async () => withDatabase(async () => {
  seed();
  const db = getConnection();
  db.pragma('foreign_keys = OFF');
  db.exec(`CREATE TABLE n2 AS SELECT id,user_id,kind,room_session_id,message_id,ingress_id,actor_user_id,created_at,read_at
    FROM session_internal_notifications; DROP TABLE session_internal_notifications;
    ALTER TABLE n2 RENAME TO session_internal_notifications;`);
  db.pragma('foreign_keys = ON');
  resetChatMentionsSchemaProbe();
  const nawras = await serverFor(OWNER);
  try {
    const response = await nawras.post('/api/sessions/chat-x/notes', { body: '@ayat hi', clientMsgId: 'h-1' });
    assert.equal(response.status, 201);
    assert.equal(((await response.json()) as any).notified, 0);
    assert.equal(n('SELECT count(*) n FROM session_chat_notes'), 1);
  } finally { await nawras.close(); }
}));

test('deleting the session removes notes and their notifications (k)', async () => withDatabase(async () => {
  seed();
  const nawras = await serverFor(OWNER);
  try {
    assert.equal((await nawras.post('/api/sessions/chat-x/notes', { body: '@ayat hi', clientMsgId: 'd-1' })).status, 201);
    assert.equal(n("SELECT count(*) n FROM session_internal_notifications WHERE kind='chat_note'"), 1);
    getConnection().prepare("DELETE FROM sessions WHERE session_id='chat-x'").run();
    assert.equal(n('SELECT count(*) n FROM session_chat_notes'), 0);
    assert.equal(n("SELECT count(*) n FROM session_internal_notifications WHERE kind='chat_note'"), 0);
  } finally { await nawras.close(); }
}));

test('guard port: refuses a note in every schema state, so the text never reaches a provider (H1)', async () =>
  withDatabase(() => {
    seed();
    const ask = (command: string) => personNotePromptRefusal({ command, userId: OWNER, sessionId: 'chat-x' });
    assert.equal(ask('@ayat الصور كثيرة')?.code, 'addressed_to_person');
    assert.deepEqual(ask('@ayat الصور كثيرة')?.addressees, ['ayat']);
    assert.equal(ask('راجع ما كتبته @ayat'), null, 'mid-text: a prompt');
    assert.equal(ask('@nobody hi'), null);
    process.env.NASSAJ_CHAT_PERSON_NOTES_ENABLED = '0';
    assert.equal(ask('@ayat hi'), null, '§7 flag off: ADR-239 behaviour, the text reaches the model');
    delete process.env.NASSAJ_CHAT_PERSON_NOTES_ENABLED;
    assert.equal(personNotePromptRefusal({ command: '@ayat hi', userId: OWNER, sessionId: null })?.code, 'note_needs_session');
    // Third-shape rebuild failed (notification table in the old shape): notes still refused from the provider.
    const db = getConnection();
    db.pragma('foreign_keys = OFF');
    db.exec(`CREATE TABLE n2 AS SELECT id,user_id,kind,room_session_id,message_id,ingress_id,actor_user_id,created_at,
      read_at FROM session_internal_notifications; DROP TABLE session_internal_notifications;
      ALTER TABLE n2 RENAME TO session_internal_notifications;`);
    resetChatMentionsSchemaProbe();
    assert.equal(ask('@ayat hi')?.code, 'addressed_to_person');
    // Notes table missing: still refused, never passed on.
    db.exec('DROP TABLE session_chat_notes');
    db.pragma('foreign_keys = ON');
    assert.equal(ask('@ayat hi')?.code, 'notes_unavailable');
    // Database failure inside the classifier: fail-closed.
    closeConnection();
    process.env.DATABASE_PATH = '/nonexistent-dir/x.db';
    assert.equal(ask('@ayat hi')?.code, 'notes_unavailable');
  }));

test('qa M2: a page resolves every addressee in one users query, with the lower() fold', async () => withDatabase(async () => {
  seed();
  const nawras = await serverFor(OWNER);
  try {
    for (const [index, body] of ['@ayat 1', '@MEMBER 2', '@Ayat, @member 3', '@ayat 4'].entries()) {
      assert.equal((await nawras.post('/api/sessions/chat-x/notes', { body, clientMsgId: `m2-${index}` })).status, 201);
    }
    const db = getConnection();
    const original = db.prepare.bind(db);
    let userQueries = 0;
    (db as any).prepare = (sql: string) => {
      if (/FROM users u WHERE/.test(sql)) userQueries += 1;
      return original(sql);
    };
    let list: any;
    try {
      list = await (await nawras.get('/api/sessions/chat-x/notes')).json();
    } finally { (db as any).prepare = original; }
    assert.equal(userQueries, 1, 'no N+1');
    assert.deepEqual(list.items.map((item: any) => item.addressees.map((a: any) => a.username)),
      [['ayat'], ['member'], ['ayat', 'member'], ['ayat']]);
  } finally { await nawras.close(); }
}));
