/**
 * ADR-281 (T-2275), server side: a reminder an agent sets is due once, is shown by one tab, is
 * pushed only when no tab showed it, and is never another member's. Real migrated database, real
 * routes over HTTP; the clock, the sockets and the push queue are the seams.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import express from 'express';

import { closeConnection, getConnection, initializeDatabase, projectsDb, sessionsDb, uiPreferencesDb, userDb } from '@/modules/database/index.js';

import { callReminderTool, createRemindersRuntime, REMINDER_TOOLS, type ReminderCaller } from '../index.js';

const root = fs.mkdtempSync('/var/tmp/reminders-');
const project = path.join(root, 'project');
const previous = process.env.DATABASE_PATH;
const T0 = Date.parse('2026-12-23T09:00:00Z');
const MINUTE = 60_000;

let alice = 0;
let bob = 0;
let clock = T0;
let server: Server;
const frames: Array<[string, string]> = [];
const pushes: Array<{ userId: number; reminderId: number; text: string }> = [];
const socket = (name: string, readyState = 1) => ({ name, readyState, send: (frame: string) => { frames.push([name, frame]); } });
type TestSocket = ReturnType<typeof socket>;
const sockets = new Map<number, TestSocket[]>();
const pass = (_req: unknown, _res: unknown, next: () => void) => next();
const build = () => createRemindersRuntime({ socketsOfUser: (id) => sockets.get(id) ?? [],
  isChatSocket: (candidate) => !(candidate as TestSocket).name.startsWith('shell'),
  push: (reminder) => { pushes.push(reminder); }, now: () => clock, writeLimiter: pass, readLimiter: pass });
const runtime = build();

before(async () => {
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'db.sqlite');
  fs.mkdirSync(project);
  await initializeDatabase();
  alice = userDb.createUser('alice_reminders', 'hash', 'user').id;
  bob = userDb.createUser('bob_reminders', 'hash', 'user').id;
  projectsDb.createProjectPath(project, 'Contracts', alice);
  sessionsDb.createSession('chat-a', 'claude', project, 'Contract');
  const app = express();
  app.use((req, _res, next) => { (req as { user?: unknown }).user = { id: Number(req.headers['x-user']) }; next(); });
  app.use('/api/reminders', runtime.router);
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
});
after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  closeConnection();
  if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  getConnection().prepare('DELETE FROM reminders').run();
  uiPreferencesDb.updateUiPreferences(alice, { timeZone: 'Asia/Riyadh' });
  clock = T0;
  sockets.clear();
  frames.length = 0;
  pushes.length = 0;
});

const caller = (userId = alice): ReminderCaller => ({ userId, sessionId: 'chat-a', cwd: null });
const use = (tool: string, input: object, who = caller()) => callReminderTool(tool, who, input as Record<string, unknown>, clock);
const idOf = (text: string) => Number(/^Reminder (\d+) set for/u.exec(text)?.[1]);
/** Sets a reminder due a minute from now and returns its id. */
const remind = (text = 'review the contract', userId = alice) => idOf(use('set_reminder', { text, in_minutes: 1 }, caller(userId)).text);
const advance = async (ms: number) => { clock += ms; await runtime.tick(); };

async function api(method: 'GET' | 'POST', route = '', userId = alice) {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/api/reminders${route}`, { method, headers: { 'x-user': String(userId) } });
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  return { status: response.status, body: await response.json() as Record<string, any> };
}

test('set answers the member\'s local time; list and cancel see only what waits, and only their own', () => {
  const set = use('set_reminder', { text: '  راجع العقد ', time: '09:00', date: 'tomorrow' });
  const id = idOf(set.text);
  assert.equal(set.text, `Reminder ${id} set for Thursday 2026-12-24 09:00 (Asia/Riyadh), in 21 h. Tell the user this time.`);
  assert.equal(use('list_reminders', {}).text,
    `It is now Wednesday 2026-12-23 12:00 (Asia/Riyadh).\n1 waiting:\n${id} | Thursday 2026-12-24 09:00 | "راجع العقد"`);
  assert.match(use('list_reminders', {}, caller(bob)).text, /No reminder is waiting/u);
  assert.match(use('cancel_reminder', { id }, caller(bob)).text, /^refused: no reminder with that number/u);
  assert.equal(use('cancel_reminder', { id }).text, `Reminder ${id} cancelled. Its text was: "راجع العقد"`);
  assert.equal(use('cancel_reminder', { id }).isError, true);
});

test('without a known zone the server\'s is used, and the answer says so', () => {
  for (const timeZone of [null, 'Mars/Base']) {
    uiPreferencesDb.updateUiPreferences(alice, { timeZone });
    assert.match(use('set_reminder', { text: 'x', in_minutes: 5 }).text, /own time zone is not known yet/u);
  }
});

test('a refusal states the local time; the text and the number of waiting reminders are bounded', () => {
  assert.equal(use('set_reminder', { text: 'x', time: '11:00' }).text, 'refused: that time has passed. It is now Wednesday 2026-12-23 12:00 (Asia/Riyadh).');
  for (const text of ['', '  ', '\0', 5, undefined, 'x'.repeat(1001)]) assert.match(use('set_reminder', { text, in_minutes: 1 }).text, /^refused: "text"/u);
  assert.equal(use('set_reminder', { text: '😀'.repeat(1000), in_minutes: 1 }).isError, false, 'characters, not code units');
  for (let n = 1; n < 100; n += 1) remind(`n${n}`);
  assert.match(use('set_reminder', { text: 'x', in_minutes: 1 }).text, /already has 100 reminders/u);
  assert.equal(use('set_reminder', { text: 'x', in_minutes: 1 }, caller(bob)).isError, false, 'the cap is each member\'s own');
});

test('a reminder never repeats, and says so; a field no tool has is refused by name, not ignored', () => {
  assert.match(REMINDER_TOOLS[0]!.description, /fires once and cannot repeat/u);
  const id = remind();
  const refusals = [
    use('set_reminder', { text: 'drink water', time: '09:00', date: 'tomorrow', repeat: 'daily' }),
    use('list_reminders', { user_id: bob }),
    use('cancel_reminder', { id, all: true }),
  ].map(({ text, isError }) => [isError, text.split('. It is now')[0]]);
  assert.deepEqual(refusals, [
    [true, 'refused: set_reminder takes only text, in_minutes, time, date; a reminder fires once and cannot repeat'],
    [true, 'refused: list_reminders takes no fields'],
    [true, 'refused: cancel_reminder takes only id'],
  ]);
  assert.match(use('list_reminders', {}).text, /\n1 waiting:/u, 'nothing was set or cancelled');
});

test('it is due once, told to the member\'s chat tabs alone, and shown by one of two tabs', async () => {
  sockets.set(alice, [socket('tab1'), socket('tab2'), socket('shell'), socket('closing', 2)]);
  sockets.set(bob, [socket('bob')]);
  const id = remind();
  await advance(MINUTE - 1);
  assert.deepEqual((await api('GET')).body, { items: [], unreadCount: 0, timeZone: 'Asia/Riyadh' });
  assert.deepEqual(frames, []);

  await advance(1);
  await build().tick(); // a second process at the same moment
  assert.deepEqual(frames, ['tab1', 'tab2'].map((name) => [name, '{"type":"reminders.changed"}']));
  const at = new Date(T0 + MINUTE).toISOString();
  const projectId = projectsDb.getProjectPath(project)!.project_id;
  const view = { id, text: 'review the contract', dueAt: at, firedAt: at, readAt: null, toastPending: true, projectId };
  assert.deepEqual((await api('GET')).body, { items: [view], unreadCount: 1, timeZone: 'Asia/Riyadh' });

  assert.deepEqual((await api('POST', '/claim-toasts', bob)).body, { items: [] });
  const claims = await Promise.all([api('POST', '/claim-toasts'), api('POST', '/claim-toasts')]);
  assert.deepEqual(claims.map(({ body }) => body.items.length).sort(), [0, 1], 'one winner');
  assert.equal(frames.length, 4, 'only the claim that took something is told');
  assert.deepEqual((await api('POST', '/claim-toasts')).body, { items: [] }, 'nor after a reload');
  await advance(MINUTE);
  assert.deepEqual(pushes, [], 'a tab showed it');
  assert.equal((await api('GET')).body.unreadCount, 1, 'the bell keeps it');
});

test('a server that was down fires what it missed; nobody online means one push, and the toast stays for the next visit', async () => {
  const id = remind();
  clock += 3 * 24 * 60 * MINUTE;
  const restarted = build();
  await restarted.tick();
  assert.deepEqual(pushes, []);
  clock += 15_000;
  await restarted.tick();
  await restarted.tick();
  assert.deepEqual(pushes, [{ userId: alice, reminderId: id, text: 'review the contract' }]);
  assert.deepEqual((await api('POST', '/claim-toasts')).body.items.map((item: { id: number }) => item.id), [id]);
});

test('waiting toasts come the oldest due first', async () => {
  const later = idOf(use('set_reminder', { text: 'later', in_minutes: 3 }).text);
  const sooner = idOf(use('set_reminder', { text: 'sooner', in_minutes: 2 }).text);
  await advance(5 * MINUTE);
  assert.deepEqual((await api('POST', '/claim-toasts')).body.items.map((item: { id: number }) => item.id), [sooner, later]);
});

test('read is idempotent, ends the toast and the push, and answers one 404 for anything not the member\'s', async () => {
  sockets.set(alice, [socket('tab')]);
  const id = remind();
  assert.equal((await api('POST', `/${id}/read`)).status, 404, 'not due yet');
  await advance(MINUTE);
  for (const [route, userId] of [[`/${id}/read`, bob], ['/999999/read', alice], ['/0/read', alice], ['/1e3/read', alice], ['/x/read', alice]] as const) {
    assert.deepEqual(await api('POST', route, userId), { status: 404, body: { error: 'Not found' } }, route);
  }
  frames.length = 0;
  const first = await api('POST', `/${id}/read`);
  assert.deepEqual([first.body.reminder.id, first.body.reminder.toastPending, first.body.unreadCount], [id, false, 0]);
  assert.deepEqual((await api('POST', `/${id}/read`)).body, first.body);
  assert.equal(frames.length, 1, 'told once');
  await advance(15_000);
  assert.deepEqual([pushes, (await api('POST', '/claim-toasts')).body.items], [[], []]);
});

test('read-all reads the member\'s own, and the list puts unread first', async () => {
  const old = remind('old');
  remind('bob\'s', bob);
  await advance(MINUTE);
  await api('POST', `/${old}/read`);
  const early = remind('early');
  await advance(MINUTE);
  const late = remind('late');
  await advance(MINUTE);
  assert.deepEqual((await api('GET')).body.items.map((item: { id: number }) => item.id), [late, early, old]);
  assert.deepEqual((await api('POST', '/read-all')).body, { unreadCount: 0 });
  assert.equal((await api('GET')).body.unreadCount, 0);
  assert.equal((await api('GET', '', bob)).body.unreadCount, 1);
});

test('a project the member can no longer open, or that is gone, is not named', async () => {
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
  try {
    remind('mine');
    remind('not a member', bob);
    await advance(MINUTE);
    assert.ok((await api('GET')).body.items[0].projectId);
    assert.equal((await api('GET', '', bob)).body.items[0].projectId, null);
  } finally {
    delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  }
  getConnection().prepare("UPDATE reminders SET origin_project = 'gone'").run();
  assert.equal((await api('GET')).body.items[0].projectId, null);
});

test('the project is the chat\'s, else the folder\'s, else none', () => {
  const originOf = (who: ReminderCaller) => getConnection().prepare('SELECT origin_project AS origin FROM reminders WHERE id = ?')
    .get(idOf(use('set_reminder', { text: 'x', in_minutes: 1 }, who).text)) as { origin: string | null };
  const projectId = projectsDb.getProjectPath(project)!.project_id;
  assert.equal(originOf({ userId: alice, sessionId: 'chat-a', cwd: '/elsewhere' }).origin, projectId);
  assert.equal(originOf({ userId: alice, sessionId: 'unknown', cwd: project }).origin, projectId);
  assert.equal(originOf({ userId: alice, sessionId: null, cwd: '/elsewhere' }).origin, null);
});

test('firing drops the member\'s rows read more than 90 days ago; deleting the member drops theirs', async () => {
  const old = remind('old');
  const unread = remind('unread');
  await advance(MINUTE);
  await api('POST', `/${old}/read`);
  getConnection().prepare('UPDATE reminders SET read_at = ? WHERE id = ?').run(clock, old);
  clock += 91 * 24 * 60 * MINUTE;
  const fresh = remind('fresh');
  await advance(MINUTE);
  assert.deepEqual((await api('GET')).body.items.map((item: { id: number }) => item.id), [fresh, unread]);
  const gone = userDb.createUser('gone_reminders', 'hash', 'user').id;
  remind('theirs', gone);
  getConnection().prepare('DELETE FROM users WHERE id = ?').run(gone);
  assert.equal(getConnection().prepare('SELECT COUNT(*) AS n FROM reminders WHERE user_id = ?').pluck().get(gone), 0);
});

test('a failing round logs no reminder text and the next one works', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined);
  remind('secret plan');
  clock += MINUTE;
  getConnection().exec("CREATE TRIGGER refuse BEFORE UPDATE ON reminders BEGIN SELECT RAISE(ABORT, 'no secret plan'); END");
  await runtime.tick();
  getConnection().exec('DROP TRIGGER refuse');
  assert.equal(logged.mock.callCount(), 1);
  assert.doesNotMatch(String(logged.mock.calls[0]!.arguments[0]), /secret/u);
  await runtime.tick();
  assert.equal((await api('GET')).body.unreadCount, 1);
});
