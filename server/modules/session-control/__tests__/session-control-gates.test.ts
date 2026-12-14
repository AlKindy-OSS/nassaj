/**
 * ADR-254 (T-2209, qa I2) — the two composed gates server/index.js injects: the
 * run-principal fence (account, user id, device session, authorization
 * generation) and the session write gate (both session gates must pass).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createRunPrincipalCheck, createSessionWriteGate } from '../index.js';

function principalWorld() {
  const state = { active: new Set([7]), generation: new Map([[7, 3]]), revokedDevices: new Set<string>(), asked: 0 };
  const check = createRunPrincipalCheck({
    isActiveUser: (userId) => state.active.has(userId),
    isAuthorizationCurrent: (userId, generation) => { state.asked += 1; return state.generation.get(userId) === generation; },
    isDevicePrincipalCurrent: (principal) => {
      const device = (principal as { deviceSessionId?: string }).deviceSessionId;
      return device === undefined || !state.revokedDevices.has(device);
    },
  });
  return { state, check };
}

test('empty principal: the account alone decides', () => {
  const { state, check } = principalWorld();
  for (const principal of [null, undefined, 'jwt', 5]) assert.equal(check(principal, 7), true);
  state.active.delete(7);
  assert.equal(check(null, 7), false, 'a disabled or deleted account is never current');
});

test('a principal naming another user is refused', () => {
  const { check } = principalWorld();
  assert.equal(check({ id: 8, authorizationGeneration: 3 }, 7), false);
  assert.equal(check({ userId: '8', authorizationGeneration: 3 }, 7), false);
  assert.equal(check({ id: 7, authorizationGeneration: 3 }, 7), true);
});

test('authorization generation: a bumped generation (role change, sign-out) is refused', () => {
  const { state, check } = principalWorld();
  assert.equal(check({ id: 7, authorizationGeneration: 3 }, 7), true);
  state.generation.set(7, 4);
  assert.equal(check({ id: 7, authorizationGeneration: 3 }, 7), false);
  assert.equal(check({ id: 7, authorizationGeneration: 'x' }, 7), false, 'a malformed generation fails closed');
  const asked = state.asked;
  assert.equal(check({ id: 7 }, 7), true, 'no recorded generation: account and device only');
  assert.equal(state.asked, asked);
});

test('device session: a revoked device session is refused', () => {
  const { state, check } = principalWorld();
  const device = { userId: 7, authenticationKind: 'device_session', deviceSessionId: 'd-1', authorizationGeneration: 3 };
  assert.equal(check(device, 7), true);
  state.revokedDevices.add('d-1');
  assert.equal(check(device, 7), false);
});

test('a failing port fails closed', () => {
  const check = createRunPrincipalCheck({
    isActiveUser: () => { throw new Error('db down'); },
    isAuthorizationCurrent: () => true,
    isDevicePrincipalCurrent: () => true,
  });
  assert.equal(check(null, 7), false);
});

test('write gate: both session gates must pass; a thrown 404 is a refusal', () => {
  const calls: string[] = [];
  const gate = createSessionWriteGate({
    assertAccessible: (id) => { calls.push(`access:${id}`); if (id === 'no-access') throw new Error('SESSION_NOT_FOUND'); },
    isWritable: (id) => { calls.push(`write:${id}`); return id !== 'read-only'; },
  });
  assert.equal(gate('ok', 7), true);
  assert.equal(gate('no-access', 7), false);
  assert.equal(gate('read-only', 7), false);
  assert.deepEqual(calls, ['access:ok', 'write:ok', 'access:no-access', 'access:read-only', 'write:read-only'],
    'the write predicate is never asked after the access gate refused');
  const broken = createSessionWriteGate({ assertAccessible: () => undefined, isWritable: () => { throw new Error('x'); } });
  assert.equal(broken('ok', 7), false);
});
