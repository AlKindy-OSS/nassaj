/**
 * T-2202 acceptance: the durable push outbox and per-device event levels.
 *
 * Owner terms: a notification decided before a server restart still reaches the
 * phone after it; a device set to "none" gets nothing; a device set to
 * "important" gets a failed run but not a plain completion; a dead endpoint
 * (410) is removed. Runs against a REAL throwaway SQLite database; the web-push
 * transport is the only injected dependency (no network).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
import { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
import { userDb } from '@/modules/database/repositories/users.js';

import { hashPassword } from './password.service.js';
import { createNotificationOrchestrator } from './notification-orchestrator.js';

type Sent = { endpoint: string; payload: { protectedPush: { data: { code: string } } } };
type PushError = Error & { statusCode?: number };

let dbDir = '';
let clock = 1_800_000_000_000;
const now = () => clock;

before(async () => {
  closeConnection();
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-push-outbox-db-'));
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();
});

after(() => {
  closeConnection();
  if (dbDir) fs.rmSync(dbDir, { recursive: true, force: true });
});

let userSeq = 0;
async function userWithDevices(...endpoints: string[]): Promise<number> {
  userSeq += 1;
  const id = userDb.createUser(`outbox_user_${userSeq}`, await hashPassword('password1234'), 'user').id;
  notificationPreferencesDb.updatePreferences(id, {
    channels: { inApp: false, webPush: true, sound: true },
    events: { actionRequired: true, stop: true, error: true },
  });
  for (const endpoint of endpoints) pushSubscriptionsDb.saveSubscription(id, endpoint, 'p256dh', 'auth');
  return id;
}

function recorder(fail?: (endpoint: string) => PushError | null) {
  const sent: Sent[] = [];
  const sendNotification = async (sub: { endpoint: string }, payload: string) => {
    const error = fail?.(sub.endpoint) ?? null;
    if (error) throw error;
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
  };
  return { sent, sendNotification };
}

function pushError(statusCode: number): PushError {
  return Object.assign(new Error(`push ${statusCode}`), { statusCode });
}

const outboxRows = () => getConnection().prepare('SELECT * FROM push_outbox').all() as Array<{
  attempts: number; next_attempt_at: number; expires_at: number;
}>;

const orchestrator = (sendNotification: ReturnType<typeof recorder>['sendNotification']) =>
  createNotificationOrchestrator({ sendNotification, now, autoDrain: false });

test('a notification enqueued before a restart is delivered after it', async () => {
  const userId = await userWithDevices('https://push.example/restart-phone');
  const beforeRestart = orchestrator(async () => { throw new Error('process died before sending'); });
  beforeRestart.notifyRunFailed({ userId, provider: 'claude', sessionId: 's-restart', error: 'boom' });
  assert.equal(outboxRows().length, 1, 'persisted before any send');
  const stored = getConnection().prepare("SELECT payload_json FROM push_outbox").get() as { payload_json: string };
  assert.doesNotMatch(stored.payload_json, /s-restart|boom/);

  const afterRestart = recorder();
  await orchestrator(afterRestart.sendNotification).drainOutbox();

  assert.deepEqual(afterRestart.sent.map((s) => [s.endpoint, s.payload.protectedPush.data.code]),
    [['https://push.example/restart-phone', 'run.failed']]);
  assert.equal(outboxRows().length, 0, 'delivered rows are removed');
});

test('per-device levels: none gets nothing, important gets failures not completions', async () => {
  const [all, important, none] = ['all', 'important', 'none'].map((l) => `https://push.example/${l}`);
  const userId = await userWithDevices(all, important, none);
  assert.equal(pushSubscriptionsDb.getEventLevel(userId, all), 'all', 'existing devices default to all');
  assert.equal(pushSubscriptionsDb.setEventLevel(userId, important, 'important'), true);
  assert.equal(pushSubscriptionsDb.setEventLevel(userId, none, 'none'), true);

  const rec = recorder();
  const instance = orchestrator(rec.sendNotification);
  instance.notifyRunStopped({ userId, provider: 'claude', sessionId: 's-lvl', stopReason: 'completed' });
  instance.notifyRunFailed({ userId, provider: 'claude', sessionId: 's-lvl', error: 'tool crashed' });
  await instance.drainOutbox();

  const got = (endpoint: string) => rec.sent.filter((s) => s.endpoint === endpoint).map((s) => s.payload.protectedPush.data.code).sort();
  assert.deepEqual(got(all), ['run.failed', 'run.stopped']);
  assert.deepEqual(got(important), ['run.failed']);
  assert.deepEqual(got(none), []);
});

test('410 Gone removes the subscription and its queued rows', async () => {
  const dead = 'https://push.example/gone';
  const userId = await userWithDevices(dead);
  const rec = recorder(() => pushError(410));
  const instance = orchestrator(rec.sendNotification);
  instance.notifyRunFailed({ userId, provider: 'claude', sessionId: 's-410', error: 'x' });
  await instance.drainOutbox();

  assert.equal(pushSubscriptionsDb.getSubscriptions(userId).length, 0);
  assert.equal(outboxRows().length, 0);
});

test('a transient failure is retried with backoff, then delivered', async () => {
  const userId = await userWithDevices('https://push.example/flaky');
  let failing = true;
  const rec = recorder(() => (failing ? pushError(503) : null));
  const instance = orchestrator(rec.sendNotification);
  instance.notifyRunFailed({ userId, provider: 'claude', sessionId: 's-503', error: 'y' });
  await instance.drainOutbox();

  const [row] = outboxRows();
  assert.equal(row.attempts, 1);
  assert.ok(row.next_attempt_at > clock, 'rescheduled into the future');
  failing = false;
  await instance.drainOutbox();
  assert.equal(rec.sent.length, 0, 'not resent before its backoff elapses');

  clock = row.next_attempt_at;
  await instance.drainOutbox();
  assert.equal(rec.sent.length, 1);
  assert.equal(outboxRows().length, 0);
});

test('the outbox is bounded: max attempts and TTL both drop the row', async () => {
  const userId = await userWithDevices('https://push.example/always-down');
  const rec = recorder(() => pushError(500));
  const instance = orchestrator(rec.sendNotification);
  instance.notifyRunFailed({ userId, provider: 'claude', sessionId: 's-max', error: 'z' });
  for (let i = 0; i < 10 && outboxRows().length > 0; i += 1) {
    await instance.drainOutbox();
    clock += 60 * 60 * 1000;
  }
  assert.equal(outboxRows().length, 0, 'exhausted rows are dropped');
  assert.equal(pushSubscriptionsDb.getSubscriptions(userId).length, 1, 'a 5xx never removes the device');

  instance.notifyRunFailed({ userId, provider: 'claude', sessionId: 's-ttl', error: 'w' });
  clock = outboxRows()[0].expires_at + 1;
  await orchestrator(recorder().sendNotification).drainOutbox();
  assert.equal(outboxRows().length, 0, 'expired rows are purged without sending');
});

test('a pending notification cannot follow a replaced key or muted device', async () => {
  const phone = 'https://push.example/key-change';
  const tablet = 'https://push.example/mute';
  const userId = await userWithDevices(phone, tablet);
  const rec = recorder();
  const instance = orchestrator(rec.sendNotification);
  instance.notifyRunFailed({ userId, provider: 'claude', sessionId: 'rotated', error: 'boom' });
  assert.equal(outboxRows().length, 2);
  pushSubscriptionsDb.saveSubscription(userId, phone, 'new-key', 'new-auth');
  pushSubscriptionsDb.setEventLevel(userId, tablet, 'none');
  await instance.drainOutbox();
  assert.equal(rec.sent.length, 0);
  assert.equal(outboxRows().length, 0);
});

test('identical events for two users are delivered independently', async () => {
  const users = [await userWithDevices('https://push.example/one'), await userWithDevices('https://push.example/two')];
  const rec = recorder();
  const instance = orchestrator(rec.sendNotification);
  for (const userId of users) instance.notifyRunStopped({ userId, provider: 'codex' });
  await instance.drainOutbox();
  assert.equal(rec.sent.length, 2);
});

test('a tampered payload cannot cross devices or prevent delivery of another row', async () => {
  const userId = await userWithDevices('https://push.example/a', 'https://push.example/b');
  const rec = recorder();
  const instance = orchestrator(rec.sendNotification);
  instance.notifyRunStopped({ userId, provider: 'codex' });
  getConnection().prepare('UPDATE push_outbox SET payload_json = (SELECT payload_json FROM push_outbox WHERE endpoint = ?) WHERE endpoint = ?')
    .run('https://push.example/b', 'https://push.example/a');
  await instance.drainOutbox();
  assert.deepEqual(rec.sent.map(item => item.endpoint), ['https://push.example/b']);
  assert.equal(outboxRows().length, 0);
});

test('ADR-275 S12: each waiting question reaches the phone once', async () => {
  const userId = await userWithDevices('https://push.example/question');
  const { sent, sendNotification } = recorder();
  const orchestrator = createNotificationOrchestrator({ sendNotification, now, autoDrain: false });
  const question = { userId, provider: 'opencode', sessionId: 's1', toolName: 'AskUserQuestion' };
  for (const requestId of ['r1', 'r1', 'r2']) orchestrator.notifyPermissionRequired({ ...question, requestId });
  await orchestrator.drainOutbox();
  assert.deepEqual(sent.map(({ payload }) => payload.protectedPush.data.code), ['permission.required', 'permission.required']);
});

test('ADR-281: two reminders due together both reach an important-only phone, with their text and tag', async () => {
  const userId = await userWithDevices('https://push.example/reminders-phone');
  pushSubscriptionsDb.setEventLevel(userId, 'https://push.example/reminders-phone', 'important');
  const { sent, sendNotification } = recorder();
  const outbox = orchestrator(sendNotification);
  outbox.notifyReminderDue({ userId, reminderId: 1, text: 'راجع العقد' });
  outbox.notifyReminderDue({ userId, reminderId: 2, text: '😀'.repeat(1000) });
  outbox.notifyReminderDue({ userId, reminderId: 1, text: 'راجع العقد' });
  await outbox.drainOutbox();
  const [first, second, ...rest] = sent.map(({ payload }) => payload.protectedPush as unknown as { body: string; data: object });
  assert.equal(rest.length, 0);
  assert.equal(first!.body, 'راجع العقد', 'no harness label');
  assert.deepEqual(first!.data, { code: 'reminder.due', reminderId: 1, sessionId: null, tag: 'reminder:1' });
  assert.ok(Buffer.byteLength(JSON.stringify(second)) < 2000, 'a push service takes it');
});
