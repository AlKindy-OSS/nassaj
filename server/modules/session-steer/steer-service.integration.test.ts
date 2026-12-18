/**
 * T-1903 admission matrix against a real database: ordered fail-closed checks,
 * policy + consent, persistence of the injection (sender-bound uuid, full text),
 * audit, limits, policy/consent storage and migration reversibility.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import {
  closeConnection, getConnection, initializeDatabase, messageCoordinationDb,
  reverseSessionSteerIngress, uiPreferencesDb,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/no-unknown -- the test pins the note the normal prompt path builds.
import { buildChatImageNote } from '@/services/chat-image-store.js';

import type { SteerEvent } from '../../../shared/session-steer.contract.js';

import { createSteerRun, type SteerRun } from './steer-run.js';
import { registerMidTurnInjection, __resetMidTurnInjectionForTests } from './steer-registry.js';
import { __recordSteerRateForTests, __resetSteerRateLimitForTests, __steerRateKeysForTests, handleSessionSteer,
  handleSessionSteerWithImages } from './steer-service.js';
import { getSteerConsent, setSteerConsent } from './steer-policy.js';
import { STEER_MAX_CHARS, STEER_NOTE_MAX_CHARS } from './steer-text.js';

const TURN = '51111111-2222-4333-8444-555555555555';
const SID = 'steer-session-1';
let dir = '';
let run: SteerRun;
let mode = 'bypassPermissions';
let armed = true;
let now = 1_000_000;
let events: SteerEvent[] = [];
const writers = new Set([1, 2]);

function ctx(senderUserId: number | null) {
  return {
    senderUserId,
    isWritable: (_s: string, user: number) => writers.has(user),
    getSessionProvider: (s: string) => ({ 'codex-session': 'codex', 'opencode-session': 'opencode' } as Record<string, string>)[s] ?? 'claude',
    getDisplayName: (user: number) => (user === 2 ? 'bob' : 'carol'),
    now: () => now,
  };
}

const req = (n: number, extra: Record<string, unknown> = {}) => ({
  type: 'session-steer', sessionId: SID, turnId: TURN, clientMsgId: `steer-${n}`, text: `please also check ${n}`, ...extra,
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(process.env.NASSAJ_TEST_TMP || tmpdir(), 'steer-svc-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  const db = getConnection();
  for (const [id, name] of [[1, 'alice'], [2, 'bob'], [3, 'carol']] as const) {
    db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'h', 'user')").run(id, name);
  }
  mode = 'bypassPermissions'; armed = true; now = 1_000_000; events = [];
  __resetSteerRateLimitForTests();
  __resetMidTurnInjectionForTests();
  run = createSteerRun({
    sessionId: () => SID, turnId: TURN, starterUserId: 1, permissionMode: () => mode,
    injectionArmed: () => armed,
    broadcast: (event) => { events.push(event); }, persistStatus: (item, status) => { messageCoordinationDb.updateSteerStatus(item.clientMsgId, item.senderUserId, status); },
    confirmDelivery: async () => true,
  });
  registerMidTurnInjection('claude', { findRun: s => (s === SID ? run : null), payloadHash: w => createHash('sha256').update(w).digest('hex') });
  setSteerConsent(1, { allowSteerOnMyRuns: true });
});

afterEach(async () => {
  closeConnection();
  await rm(dir, { recursive: true, force: true });
});

const code = (r: ReturnType<typeof handleSessionSteer>) => (r.ok ? `ok:${r.status}` : `${r.code}:${r.status}`);

test('permission matrix: every refusal in the approved order, each fail-closed', () => {
  assert.equal(code(handleSessionSteer({ ...req(1), turnId: 'x' }, ctx(2))), 'invalid_request:400');
  assert.equal(code(handleSessionSteer(req(1), ctx(null))), 'invalid_request:400');
  assert.equal(code(handleSessionSteer(req(1), ctx(3))), 'not_writable:403');
  assert.equal(code(handleSessionSteer(req(1, { sessionId: 'codex-session' }), ctx(2))), 'steer_unsupported:409');
  assert.equal(code(handleSessionSteer(req(1, { sessionId: 'no-run' }), ctx(2))), 'turn_not_active:409');
  mode = 'plan';
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'plan_mode:409');
  mode = 'default'; armed = false;
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'steer_unavailable:409', 'unarmed run');
  armed = true;
  setSteerConsent(1, { allowSteerOnMyRuns: false });
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'steer_not_consented:403', 'consent read at injection time');
  setSteerConsent(1, { allowSteerOnMyRuns: true });
  assert.equal(code(handleSessionSteer(req(1, { turnId: '61111111-2222-4333-8444-555555555555' }), ctx(2))), 'turn_not_active:409');
  assert.equal(code(handleSessionSteer(req(1, { text: '\u0000 ' }), ctx(2))), 'text_empty:400');
  assert.equal(code(handleSessionSteer(req(1, { text: 'y'.repeat(4001) }), ctx(2))), 'text_too_long:413');
  assert.equal(run.everInjected(), false, 'no refusal touched the run');
});

test('B-2022: a provider the steer store does not keep is refused as unsupported, never as duplicate', (t) => {
  // B-2038: Codex is kept now (matrix steer.midTurn = native); OpenCode has no mid-turn input.
  const sessionId = 'opencode-session';
  const codexRun = createSteerRun({
    sessionId: () => sessionId, turnId: TURN, starterUserId: 1, permissionMode: () => 'default',
    injectionArmed: () => true, broadcast: event => { events.push(event); },
    persistStatus: () => {}, confirmDelivery: async () => false,
  });
  registerMidTurnInjection('opencode', {
    findRun: id => id === sessionId ? codexRun : null,
    payloadHash: wrapped => createHash('sha256').update(wrapped).digest('hex'),
  });
  t.after(__resetMidTurnInjectionForTests);
  const insert = t.mock.method(messageCoordinationDb, 'insertSteer');
  setSteerConsent(1, { allowSteerOnMyRuns: false });
  assert.equal(code(handleSessionSteer(req(1, { sessionId }), ctx(2))), 'steer_not_consented:403');
  assert.equal(insert.mock.callCount(), 0);

  setSteerConsent(1, { allowSteerOnMyRuns: true });
  const stale = req(3, { sessionId, turnId: '61111111-2222-4333-8444-555555555555' });
  assert.equal(code(handleSessionSteer(stale, ctx(2))), 'turn_not_active:409');
  assert.equal(insert.mock.callCount(), 0);

  const first = req(2, { sessionId });
  const existing = getConnection().prepare('SELECT 1 FROM message_coordination_ingress WHERE client_msg_id = ?');
  assert.equal(existing.get(first.clientMsgId), undefined);
  const result = handleSessionSteer(first, ctx(2));
  // Observe the real insert: the store refuses a fresh id of a harness without mid-turn input.
  assert.equal(insert.mock.callCount(), 1);
  const [attempt] = insert.mock.calls;
  assert.equal(attempt.arguments[0].provider, 'opencode');
  assert.equal(attempt.result, 'provider_unsupported');
  assert.equal(code(result), 'steer_unsupported:409', 'a fresh steer is never reported as a duplicate');
  assert.equal(existing.get(first.clientMsgId), undefined);
  assert.equal(codexRun.everInjected(), false);
  assert.deepEqual(events, []);
});

test('admitted steer: 202, sender-bound ingress row with full text, audit, duplicate refused', () => {
  const result = handleSessionSteer(req(7), ctx(2));
  assert.deepEqual([result.ok, result.status, result.deliveryStatus], [true, 202, 'queued']);
  const [row] = messageCoordinationDb.listSteerBySession(SID);
  assert.equal(row.userId, 2);
  assert.equal(row.text, 'please also check 7');
  assert.equal(row.turnId, TURN);
  assert.equal(row.deliveryStatus, 'queued');
  assert.match(row.uuid, /^[0-9a-f-]{36}$/u);
  const stored = getConnection().prepare('SELECT delivery_kind, provider, coordination_level FROM message_coordination_ingress WHERE client_msg_id = ?').get('steer-7');
  assert.deepEqual(stored, { delivery_kind: 'steer', provider: 'claude', coordination_level: 'direct' });
  assert.equal(messageCoordinationDb.listBySession(SID).length, 0, 'steer rows never reach the message coordination stamp');
  assert.equal(messageCoordinationDb.readClaudeIdentities(2, SID).length, 0, 'nor the outbox receipt projection');
  const audit = getConnection().prepare("SELECT user_id, metadata FROM audit_log WHERE action = 'session_steer_injection'").all() as Array<{ user_id: number; metadata: string }>;
  const meta = JSON.parse(audit.at(-1)!.metadata);
  assert.deepEqual([audit.at(-1)!.user_id, meta.starterUserId, meta.turnId, meta.permissionMode, meta.result], [2, 1, TURN, 'bypassPermissions', 'queued']);
  assert.equal(code(handleSessionSteer(req(7), ctx(2))), 'duplicate:409');
  const results = (getConnection().prepare("SELECT metadata FROM audit_log WHERE action = 'session_steer_injection'").all() as Array<{ metadata: string }>)
    .map(row => JSON.parse(row.metadata).result);
  assert.deepEqual(results, ['queued', 'duplicate'], 'one consistent record per request');
});

test('rate window counts persisted injections only; key map evicts stale keys, never live ones', async () => {
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'ok:202');
  for (let i = 0; i < 6; i++) assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'duplicate:409');
  await run.take();
  assert.equal(code(handleSessionSteer(req(2), ctx(2))), 'ok:202', 'duplicates did not consume the window');
  __resetSteerRateLimitForTests();
  __recordSteerRateForTests('live', now);
  for (let k = 0; k < 9_999; k++) __recordSteerRateForTests(`stale-${k}`, now - 120_000);
  __recordSteerRateForTests('fresh', now);
  assert.equal(__steerRateKeysForTests(), 2, 'at the cap every stale key went, the live ones stayed');
  __resetSteerRateLimitForTests();
  for (let k = 0; k < 10_001; k++) __recordSteerRateForTests(`live-${k}`, now);
  assert.equal(__steerRateKeysForTests(), 10_000, 'all live: bounded by dropping the oldest');
});

test('limits: no queue bound (20 untaken steers admitted); 60/min per sender per session → 429 rate_limited', async () => {
  for (let i = 0; i < 20; i++) assert.equal(code(handleSessionSteer(req(i), ctx(2))), 'ok:202', `untaken steer ${i}`);
  for (let i = 20; i < 60; i++) assert.equal(code(handleSessionSteer(req(i), ctx(2))), 'ok:202', `steer ${i}`);
  assert.equal(code(handleSessionSteer(req(60), ctx(2))), 'steer_rate_limited:429', 'the 61st within a minute');
  now += 61_000;
  assert.equal(code(handleSessionSteer(req(60), ctx(2))), 'ok:202');
});

test('closed input or abort: later injections refused; abort marks queued rows rejected', () => {
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'ok:202');
  run.close('turn_aborted');
  assert.equal(messageCoordinationDb.listSteerBySession(SID)[0].deliveryStatus, 'rejected');
  assert.equal(code(handleSessionSteer(req(2), ctx(2))), 'turn_not_active:409');
});

test('consent storage: default on, generic UI prefs cannot grant consent', () => {
  assert.equal(getSteerConsent(3), true, 'missing consent is on by default (ADR-235)');
  uiPreferencesDb.updateUiPreferences(3, { collab: { allowSteerOnMyRuns: false, other: 1 } });
  assert.equal(getSteerConsent(3), true, 'generic PUT cannot opt out');
  assert.deepEqual(uiPreferencesDb.getUiPreferences(3).collab, { other: 1 });
  setSteerConsent(3, { allowSteerOnMyRuns: false });
  uiPreferencesDb.updateUiPreferences(3, { collab: { allowSteerOnMyRuns: true } });
  assert.equal(getSteerConsent(3), false, 'generic PUT cannot write consent');
  assert.equal(setSteerConsent(3, { allowSteerOnMyRuns: 'yes' }).ok, false);
  assert.equal(setSteerConsent(3, { allowSteerOnMyRuns: true, x: 1 }).ok, false);
  setSteerConsent(3, { allowSteerOnMyRuns: true });
  uiPreferencesDb.updateUiPreferences(3, { collab: { allowSteerOnMyRuns: false } });
  assert.equal(getSteerConsent(3), true, 'generic PUT cannot revoke it either');
  const corrupt = uiPreferencesDb.getUiPreferences(3);
  getConnection().prepare('UPDATE user_ui_preferences SET preferences_json = ? WHERE user_id = 3')
    .run(JSON.stringify({ ...corrupt, collab: { allowSteerOnMyRuns: 'true' } }));
  assert.equal(getSteerConsent(3), false, 'non-boolean consent is false');
});

test('migration: reverse refuses while steer rows exist, then drops the columns', () => {
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'ok:202');
  const db = getConnection();
  assert.throws(() => reverseSessionSteerIngress(db), /refuses/u);
  db.prepare("DELETE FROM message_coordination_ingress WHERE delivery_kind = 'steer'").run();
  reverseSessionSteerIngress(db);
  const columns = (db.prepare('PRAGMA table_info(message_coordination_ingress)').all() as Array<{ name: string }>).map(c => c.name);
  assert.ok(!columns.includes('delivery_kind') && !columns.includes('turn_id') && !columns.includes('delivery_status'));
});

test('self-steer: the starter steers his own turn without consent, marked as the owner', () => {
  setSteerConsent(1, { allowSteerOnMyRuns: false });
  assert.equal(code(handleSessionSteer(req(1), ctx(1))), 'ok:202', 'consent is about OTHERS');
  assert.equal(messageCoordinationDb.listSteerBySession(SID)[0].userId, 1);
  assert.equal(code(handleSessionSteer(req(2), ctx(2))), 'steer_not_consented:403', 'others still need consent');
});

test('self-steer: plan mode still refuses', () => {
  mode = 'plan';
  assert.equal(code(handleSessionSteer(req(1), ctx(1))), 'plan_mode:409');
  assert.equal(run.everInjected(), false);
});

test('self-steer then another member: each note is attributed to its writer', async () => {
  assert.equal(code(handleSessionSteer(req(1), ctx(1))), 'ok:202');
  const own = await run.take();
  assert.match(own!.wrapped, /^<nassaj-steer from="carol" role="owner">\n/u);
  assert.equal(code(handleSessionSteer(req(2), ctx(2))), 'ok:202');
  assert.match((await run.take())!.wrapped, /^<nassaj-steer from="bob" role="member">\n/u);
});

test('unknown starter stays fail-closed: starter_unknown for everyone', () => {
  run = createSteerRun({
    sessionId: () => SID, turnId: TURN, starterUserId: null, permissionMode: () => mode,
    injectionArmed: () => armed,
    broadcast: () => {}, persistStatus: () => {}, confirmDelivery: async () => true,
  });
  assert.equal(code(handleSessionSteer(req(1), ctx(1))), 'starter_unknown:409');
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'starter_unknown:409');
});

test('ADR-250 arming: one armed injection path serves the starter and a consented member alike', () => {
  assert.equal(code(handleSessionSteer(req(1), ctx(2))), 'ok:202', 'a consented member needs only the armed path');
  assert.equal(code(handleSessionSteer(req(2), ctx(1))), 'ok:202', 'the starter too');
  armed = false;
  assert.equal(code(handleSessionSteer(req(3), ctx(1))), 'steer_unavailable:409', 'no injection path: the starter');
  assert.equal(code(handleSessionSteer(req(4), ctx(2))), 'steer_unavailable:409', 'no injection path: a member');
});

test('steer images reach the injected payload through the normal image note; a rejected image refuses it', async () => {
  const stored: unknown[][] = [];
  const bucket = 'ab'.repeat(16);
  const store = async (images: unknown[]) => {
    stored.push(images);
    return { note: buildChatImageNote([`/store/${bucket}/image_1.png`]), images: [{ bucket, name: 'image_1.png' }] };
  };
  const image = { name: 'shot.png', data: 'data:image/png;base64,AAAA', mimeType: 'image/png' };
  const result = await handleSessionSteerWithImages(req(9, { images: [image] }), ctx(2), store);
  assert.equal(code(result), 'ok:202');
  assert.deepEqual(stored, [[image]], 'the uploaded image objects go to the store as-is');
  const item = await run.take();
  assert.match(item!.wrapped, /\[Images provided at the following paths:\]\n1\. \/store\/(ab){16}\/image_1\.png\n<\/nassaj-steer>$/u);
  assert.equal(item!.text, 'please also check 9', 'the member-facing text stays the typed text');
  const [row] = messageCoordinationDb.listSteerBySession(SID);
  assert.equal(row.payloadSha256, createHash('sha256').update(item!.wrapped).digest('hex'), 'delivery proof covers the images');
  // B-1697: the bubble's refs travel on the row, the queued item and the event — never the path.
  assert.deepEqual(row.images, [{ bucket, name: 'image_1.png' }]);
  assert.deepEqual(item!.images, [{ bucket, name: 'image_1.png' }]);
  const queued = events.find(e => e.type === 'steer-queued' && e.clientMsgId === 'steer-9');
  assert.deepEqual(queued?.images, [{ bucket, name: 'image_1.png' }]);
  assert.doesNotMatch(JSON.stringify([row, queued]), /\/store\//u, 'no absolute path reaches a member');

  assert.equal(code(await handleSessionSteerWithImages(req(10, { images: [image] }), ctx(2), async () => null)),
    'image_rejected:400', 'never degraded to a text-only steer');
  let touched = false;
  const spy = async () => { touched = true; return { note: 'x', images: [] }; };
  assert.equal(code(await handleSessionSteerWithImages(req(11, { images: [image] }), ctx(3), spy)), 'not_writable:403');
  assert.equal(code(await handleSessionSteerWithImages(req(12, { images: 'nope' }), ctx(2), spy)), 'invalid_request:400');
  assert.equal(touched, false, 'nothing is stored for a non-writer or a malformed request');
  assert.equal(code(await handleSessionSteerWithImages(req(13), ctx(2), spy)), 'ok:202', 'no images: plain path');
  assert.equal(touched, false);
  const plain = messageCoordinationDb.listSteerBySession(SID).find(r => r.clientMsgId === 'steer-13');
  assert.equal(plain?.images, undefined, 'a text-only steer carries no images field');
  assert.equal(events.find(e => e.clientMsgId === 'steer-13')?.images, undefined);
});

test('an image-only steer (no text) is admitted; a steer with neither text nor images is still refused', async () => {
  const bucket = 'cd'.repeat(16);
  const store = async () => ({
    note: buildChatImageNote([`/store/${bucket}/image_1.png`]), images: [{ bucket, name: 'image_1.png' }],
  });
  const image = { name: 'shot.png', data: 'data:image/png;base64,AAAA', mimeType: 'image/png' };
  assert.equal(code(await handleSessionSteerWithImages(req(20, { text: '', images: [image] }), ctx(2), store)), 'ok:202');
  const item = await run.take();
  assert.equal(item!.text, '', 'no typed text is invented');
  assert.match(item!.wrapped,
    /role="member">\n\[Images provided at the following paths:\]\n1\. \/store\/(cd){16}\/image_1\.png\n<\/nassaj-steer>$/u,
    'the model receives the image note alone');
  const row = messageCoordinationDb.listSteerBySession(SID).find(r => r.clientMsgId === 'steer-20');
  assert.equal(row?.text, '');
  assert.deepEqual(row?.images, [{ bucket, name: 'image_1.png' }]);
  const queued = events.find(e => e.type === 'steer-queued' && e.clientMsgId === 'steer-20');
  assert.deepEqual(queued?.images, [{ bucket, name: 'image_1.png' }]);

  assert.equal(code(await handleSessionSteerWithImages(req(21, { text: ' ', images: [] }), ctx(2), store)),
    'text_empty:400', 'no text and no images');
  assert.equal(code(await handleSessionSteerWithImages(req(22, { text: '' }), ctx(2), store)), 'text_empty:400');
});

test('steer files: resolved server-side, noted to the model, stored by name; a bad ref refuses the steer', async () => {
  const bucket = 'ef'.repeat(16);
  const store = async () => ({
    note: buildChatImageNote([`/store/${bucket}/image_1.png`]), images: [{ bucket, name: 'image_1.png' }],
  });
  const seen: Array<[string, unknown[]]> = [];
  const resolve = (sessionId: string, files: unknown[]) => {
    seen.push([sessionId, files]);
    return { note: '\n\n[Files provided at the following paths:]\n1. /proj/.nassaj-uploads/inbox/report.pdf',
      files: [{ name: 'report.pdf', size: 12 }] };
  };
  const file = { name: 'report.pdf' };
  assert.equal(code(await handleSessionSteerWithImages(req(30, { text: '', files: [file] }), ctx(2), store, resolve)),
    'ok:202', 'a file alone is a valid steer');
  assert.deepEqual(seen, [[SID, [file]]], 'resolved against the request session');
  const item = await run.take();
  assert.match(item!.wrapped,
    /role="member">\n\[Files provided at the following paths:\]\n1\. \/proj\/\.nassaj-uploads\/inbox\/report\.pdf\n<\/nassaj-steer>$/u);
  assert.equal(item!.text, '');
  assert.deepEqual(item!.files, [{ name: 'report.pdf', size: 12 }]);
  const row = messageCoordinationDb.listSteerBySession(SID).find(r => r.clientMsgId === 'steer-30');
  assert.deepEqual(row?.files, [{ name: 'report.pdf', size: 12 }]);
  assert.equal(row?.payloadSha256, createHash('sha256').update(item!.wrapped).digest('hex'));
  const queued = events.find(e => e.type === 'steer-queued' && e.clientMsgId === 'steer-30');
  assert.deepEqual(queued?.files, [{ name: 'report.pdf', size: 12 }]);
  assert.doesNotMatch(JSON.stringify([row, queued]), /\/proj\//u, 'no path reaches a member');

  assert.equal(code(await handleSessionSteerWithImages(req(31, { images: [{ name: 'a.png' }], files: [file] }),
    ctx(2), store, resolve)), 'ok:202', 'images and files together');
  const both = await run.take();
  assert.match(both!.wrapped, /please also check 31\n\n\[Images provided[^]*\[Files provided at the following paths:\]/u,
    'text, then the image note, then the file note — the normal prompt order');
  const bothRow = messageCoordinationDb.listSteerBySession(SID).find(r => r.clientMsgId === 'steer-31');
  assert.deepEqual([bothRow?.images?.length, bothRow?.files?.length], [1, 1]);

  assert.equal(code(await handleSessionSteerWithImages(req(32, { files: [file] }), ctx(2), store, () => null)),
    'file_rejected:400', 'never degraded to a steer without its file');
  assert.equal(code(await handleSessionSteerWithImages(req(33, { files: [file] }), ctx(2), store)),
    'file_rejected:400', 'no resolver: fail closed');
  let touched = false;
  const spy = (_s: string, _f: unknown[]) => { touched = true; return null; };
  assert.equal(code(await handleSessionSteerWithImages(req(34, { files: [file] }), ctx(3), store, spy)), 'not_writable:403');
  assert.equal(code(await handleSessionSteerWithImages(req(35, { files: 'nope' }), ctx(2), store, spy)),
    'invalid_request:400');
  assert.equal(touched, false, 'nothing is resolved for a non-writer or a malformed request');
  assert.equal(code(await handleSessionSteerWithImages(req(36, { text: ' ', files: [] }), ctx(2), store, spy)),
    'text_empty:400', 'no text, no images, no files');
  assert.equal(messageCoordinationDb.listSteerBySession(SID).find(r => r.clientMsgId === 'steer-13')?.files, undefined);
});

const fileNote = (count: number, dir = '/proj/.nassaj-uploads/inbox') =>
  `\n\n[Files provided at the following paths:]\n${Array.from({ length: count }, (_, i) => `${i + 1}. ${dir}/f${i}.pdf`).join('\n')}`;
const noImages = async () => null;

test('F1: the text limit applies to the typed text only; the attachments note has its own bound', async () => {
  const many = (_s: string, files: unknown[]) => ({ note: fileNote(files.length, `/${'d'.repeat(200)}`),
    files: files.map((_f, i) => ({ name: `f${i}.pdf`, size: 1 })) });
  const files = Array.from({ length: 20 }, (_, i) => ({ name: `f${i}.pdf` }));
  const longText = 'x'.repeat(STEER_MAX_CHARS - 100);
  assert.equal(code(await handleSessionSteerWithImages(req(40, { text: longText, files }), ctx(2), noImages, many)),
    'ok:202', 'text that fits on its own plus 20 long file paths is admitted');
  const item = await run.take();
  assert.ok(item!.wrapped.length > STEER_MAX_CHARS, 'the payload may exceed the text limit by the note');
  assert.ok(item!.wrapped.includes(`20. /${'d'.repeat(200)}/f19.pdf`));
  assert.equal(code(await handleSessionSteerWithImages(req(41, { text: 'y'.repeat(STEER_MAX_CHARS + 1), files }),
    ctx(2), noImages, many)), 'text_too_long:413', 'the text alone is still bounded');
  const huge = () => ({ note: `\n\n${'z'.repeat(STEER_NOTE_MAX_CHARS + 1)}`, files: [{ name: 'f.pdf', size: 1 }] });
  assert.equal(code(await handleSessionSteerWithImages(req(42, { text: 'short', files: [{ name: 'f.pdf' }] }),
    ctx(2), noImages, huge)), 'attachments_too_long:413', 'an oversized note gets its own code');
});

type AuditRow = { metadata: string };
const auditOf = (clientMsgId: string) => {
  const rows = getConnection().prepare("SELECT metadata FROM audit_log WHERE action = 'session_steer_injection'")
    .all() as AuditRow[];
  return rows.map(r => JSON.parse(r.metadata)).filter(m => m.clientMsgId === clientMsgId);
};

test('F2: audit records attachment counts and file names (never paths), and attachment refusals', async () => {
  const resolve = () => ({ note: fileNote(1), files: [{ name: 'f0.pdf', size: 3 }] });
  const bucket = 'ab'.repeat(16);
  const store = async () => ({ note: buildChatImageNote([`/store/${bucket}/image_1.png`]), images: [{ bucket, name: 'image_1.png' }] });
  const image = { name: 'a.png', data: 'data:image/png;base64,AAAA' };
  assert.equal(code(await handleSessionSteerWithImages(req(50, { text: '', images: [image], files: [{ name: 'f0.pdf' }] }),
    ctx(2), store, resolve)), 'ok:202');
  const [queued] = auditOf('steer-50');
  assert.deepEqual([queued.result, queued.imageCount, queued.fileCount, queued.fileNames], ['queued', 1, 1, ['f0.pdf']]);
  assert.doesNotMatch(JSON.stringify(queued), /\/proj\/|\/store\//u, 'no path in the audit');

  assert.equal(code(await handleSessionSteerWithImages(req(51, { files: [{ name: 'gone.pdf' }, { name: '../x' }] }),
    ctx(2), store, () => null)), 'file_rejected:400');
  const [fileRefusal] = auditOf('steer-51');
  assert.deepEqual([fileRefusal?.result, fileRefusal?.fileCount, fileRefusal?.fileNames, fileRefusal?.starterUserId],
    ['file_rejected', 2, ['gone.pdf'], 1], 'only well-formed names are recorded');

  assert.equal(code(await handleSessionSteerWithImages(req(52, { images: [image, image] }), ctx(2), noImages, resolve)),
    'image_rejected:400');
  const [imageRefusal] = auditOf('steer-52');
  assert.deepEqual([imageRefusal?.result, imageRefusal?.imageCount, imageRefusal?.fileCount], ['image_rejected', 2, 0]);

  assert.equal(code(handleSessionSteer(req(53), ctx(2))), 'ok:202');
  const [plain] = auditOf('steer-53');
  assert.deepEqual([plain.imageCount, plain.fileCount, plain.fileNames], [0, 0, []]);
});

test('B-1931: files are resolved only after every gate passes; a refused steer never reaches the resolver', async () => {
  let calls = 0;
  const resolve = () => { calls += 1; return { note: fileNote(1), files: [{ name: 'f0.pdf', size: 1 }] }; };
  const withFile = (n: number, extra: Record<string, unknown> = {}) => req(n, { files: [{ name: 'f0.pdf' }], ...extra });
  setSteerConsent(1, { allowSteerOnMyRuns: false });
  assert.equal(code(await handleSessionSteerWithImages(withFile(60), ctx(2), noImages, resolve)), 'steer_not_consented:403');
  setSteerConsent(1, { allowSteerOnMyRuns: true });
  mode = 'plan';
  assert.equal(code(await handleSessionSteerWithImages(withFile(62), ctx(2), noImages, resolve)), 'plan_mode:409');
  mode = 'default';
  assert.equal(code(await handleSessionSteerWithImages(withFile(63, { turnId: '61111111-2222-4333-8444-555555555555' }),
    ctx(2), noImages, resolve)), 'turn_not_active:409');
  for (let i = 0; i < 60; i += 1) __recordSteerRateForTests(`2:${SID}`, now);
  assert.equal(code(await handleSessionSteerWithImages(withFile(64), ctx(2), noImages, resolve)), 'steer_rate_limited:429');
  assert.equal(calls, 0, 'no refused steer touched the filesystem');
  __resetSteerRateLimitForTests();
  assert.equal(code(await handleSessionSteerWithImages(withFile(65), ctx(2), noImages, resolve)), 'ok:202');
  assert.equal(calls, 1, 'an admitted steer resolves its files exactly once');
  assert.equal(code(handleSessionSteer(withFile(66), ctx(2))), 'file_rejected:400',
    'files on the plain path without a resolver fail closed');
});
