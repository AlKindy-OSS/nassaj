/**
 * T-2126 / ADR-237 D4 + D5 at admission (real database, real admission):
 *  - D5: another member's steer needs the run's http hook PROVEN live (its
 *    first UserPromptSubmit carried the token); before that → hook_unproven.
 *    A run without the hook at all → steer_unavailable. Self-steer needs neither.
 *  - D4: a steerer who is a concrete writer of the session leaves the level
 *    `off` (the CLI's own prompt, which a steered turn puts to the starter);
 *    one admitted only by platform role or open visibility forces the
 *    starter-only question for that run (acceptance 9).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import { closeConnection, getConnection, initializeDatabase, messageCoordinationDb } from '@/modules/database/index.js';

import { createSteerRun, type SteerRun } from './steer-run.js';
import { __resetMidTurnInjectionForTests, registerMidTurnInjection } from './steer-registry.js';
import { __resetSteerRateLimitForTests, handleSessionSteer } from './steer-service.js';
import { steerApprovalLevel } from './steer-taint.js';
import { __resetSteerWriterProbeForTests, registerSteerWriterProbe } from './steer-writers.js';

const TURN = '61111111-2222-4333-8444-555555555555';
const SID = 'steer-d4d5-session';
let dir = '';
let run: SteerRun;
let hookRegistered = true;
let hookProven = false;
let concrete: Set<number>;
let probed: Array<{ sessionId: string; userId: number }>;

const ctx = (senderUserId: number) => ({
  senderUserId, isWritable: () => true, getSessionProvider: () => 'claude', getDisplayName: () => 'member',
});
let n = 0;
const req = () => ({ type: 'session-steer', sessionId: SID, turnId: TURN, clientMsgId: `d45-${(n += 1)}`, text: 'note' });
const code = (r: ReturnType<typeof handleSessionSteer>) => (r.ok ? `ok:${r.status}` : `${r.code}:${r.status}`);

beforeEach(async () => {
  dir = await mkdtemp(path.join(process.env.NASSAJ_TEST_TMP || tmpdir(), 'steer-d4d5-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  for (const [id, name, role] of [[1, 'starter', 'user'], [2, 'member', 'user'], [3, 'admin', 'admin']] as const) {
    getConnection().prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, \'h\', ?)').run(id, name, role);
  }
  hookRegistered = true; hookProven = false; concrete = new Set([2]); probed = [];
  __resetSteerRateLimitForTests();
  __resetMidTurnInjectionForTests();
  registerSteerWriterProbe((input) => { probed.push(input); return concrete.has(input.userId); });
  run = createSteerRun({
    sessionId: () => SID, turnId: TURN, starterUserId: 1, permissionMode: () => 'default',
    injectionArmed: () => true, taintHookArmed: () => hookRegistered, hookProven: () => hookProven,
    starterOnline: () => true, broadcast: () => {},
    persistStatus: (item, status) => { messageCoordinationDb.updateSteerStatus(item.clientMsgId, item.senderUserId, status); },
    confirmDelivery: async () => true,
  });
  registerMidTurnInjection('claude', { findRun: s => (s === SID ? run : null),
    payloadHash: w => createHash('sha256').update(w).digest('hex') });
});

afterEach(async () => {
  __resetSteerWriterProbeForTests();
  closeConnection();
  await rm(dir, { recursive: true, force: true });
});

test('acceptance 5: before the hook is proven another member gets hook_unproven; afterwards he is admitted', () => {
  assert.equal(code(handleSessionSteer(req(), ctx(2))), 'hook_unproven:409');
  const audit = getConnection().prepare("SELECT metadata FROM audit_log WHERE action = 'session_steer_injection'").all() as Array<{ metadata: string }>;
  assert.equal(JSON.parse(audit.at(-1)!.metadata).result, 'hook_unproven');
  assert.equal(run.isTainted(), false);
  hookProven = true;
  assert.equal(code(handleSessionSteer(req(), ctx(2))), 'ok:202');
  assert.equal(run.isTainted(), true);
});

test('no hook at all → steer_unavailable for others; the starter self-steers without any hook', () => {
  hookRegistered = false;
  assert.equal(code(handleSessionSteer(req(), ctx(2))), 'steer_unavailable:409');
  assert.equal(code(handleSessionSteer(req(), ctx(1))), 'ok:202');
  assert.equal(run.isTainted(), false, 'a self-steer never taints');
});

test('D4: a concrete writer leaves the approval level off', () => {
  hookProven = true;
  assert.equal(code(handleSessionSteer(req(), ctx(2))), 'ok:202');
  assert.deepEqual(probed, [{ sessionId: SID, userId: 2 }]);
  assert.equal(run.approvalForced(), false);
  assert.equal(steerApprovalLevel(run.approvalForced()), 'off');
});

test('acceptance 9: an admin admitted by role only → approval forced for the run', () => {
  hookProven = true;
  assert.equal(code(handleSessionSteer(req(), ctx(3))), 'ok:202');
  assert.equal(run.approvalForced(), true);
  assert.equal(steerApprovalLevel(run.approvalForced()), 'forced');
  assert.equal(code(handleSessionSteer(req(), ctx(2))), 'ok:202');
  assert.equal(run.approvalForced(), true, 'a later concrete steerer never lowers it');
});

test('D4: a throwing or unregistered probe reads as "not concrete" → forced', () => {
  hookProven = true;
  registerSteerWriterProbe(() => { throw new Error('db'); });
  assert.equal(code(handleSessionSteer(req(), ctx(2))), 'ok:202');
  assert.equal(run.approvalForced(), true);
});
