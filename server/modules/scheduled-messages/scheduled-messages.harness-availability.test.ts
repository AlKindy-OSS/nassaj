/**
 * ADR-258 C3 (T-2231), scheduled messages: a schedule for a harness the owner
 * turned off is refused at create (A7), and one that comes due fails once,
 * permanently, with `harness_disabled` (A6). An unreadable setting stays
 * retryable. Table-driven over the closed list.
 */
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import { getConnection } from '@/modules/database/index.js';

import {
  HARNESS_AVAILABILITY_KEY,
  OWNER_TOGGLEABLE_HARNESS_IDS,
} from '../../../shared/harness-availability.contract.js';

import { createScheduledTurnDispatcher, verdictFromTerminal } from './scheduled-messages.dispatch.js';
import { ScheduledMessageError, scheduledTurnOptions } from './scheduled-messages.service.js';

const USER = { id: 7, role: 'user', authorization_generation: 3 };
const MESSAGE = {
  id: 'scheduled-9', userId: 7, sessionId: 'session-9', content: 'hello', options: {},
  scheduledFor: '', availableAt: '', status: 'running', attempts: 1, maxAttempts: 3, leaseToken: 'lease',
  leaseExpiresAt: null, lastErrorCode: null, sentAt: null, createdAt: '', updatedAt: '',
} as never;

function storeAvailability(value: string | null) {
  const db = getConnection();
  if (value === null) db.prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
  else db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(HARNESS_AVAILABILITY_KEY, value);
}

const disabling = (harnessId: string) => JSON.stringify({
  disabled: [harnessId], defaultHarness: OWNER_TOGGLEABLE_HARNESS_IDS.find(id => id !== harnessId) ?? null, revision: 1,
});

/** A dispatcher whose provider call is counted; the session runs on `provider`. */
function dispatcherFor(provider: string) {
  const calls = { dispatch: 0, lease: 0 };
  const dispatch = createScheduledTurnDispatcher<{ send(payload: unknown): void }>({
    getSession: () => ({ project_path: '/p', provider }),
    createWriter: () => ({ send() {} }),
    dispatchProviderCommand: async () => { calls.dispatch += 1; },
    isAcceptanceFrame: () => false,
    acquireWriterLease: async () => { calls.lease += 1; return { release() {} }; },
    logger: { error() {} },
  });
  return { dispatch, calls };
}

afterEach(() => storeAvailability(null));

for (const harnessId of OWNER_TOGGLEABLE_HARNESS_IDS) {
  test(`A7: creating a schedule for ${harnessId} after it was turned off is refused`, () => {
    storeAvailability(disabling(harnessId));
    assert.throws(() => scheduledTurnOptions(harnessId, {}), (error: unknown) => error instanceof ScheduledMessageError
      && error.code === 'harness_disabled' && error.statusCode === 409);
    for (const other of OWNER_TOGGLEABLE_HARNESS_IDS.filter(id => id !== harnessId)) {
      assert.doesNotThrow(() => scheduledTurnOptions(other, {}), other);
    }
  });

  test(`A6: a ${harnessId} schedule that comes due fails permanently before any lease or provider call`, async () => {
    storeAvailability(disabling(harnessId));
    const { dispatch, calls } = dispatcherFor(harnessId);
    const verdict = await dispatch(MESSAGE, USER);
    assert.deepEqual({ ...verdict, completion: undefined },
      { success: false, retryable: false, errorCode: 'harness_disabled', completion: undefined });
    assert.deepEqual(calls, { dispatch: 0, lease: 0 });
  });
}

test('A6: a harness_disabled terminal frame is permanent even though it was not started', () => {
  assert.deepEqual(verdictFromTerminal({ kind: 'complete', success: false, code: 'harness_disabled', notStarted: true }),
    { success: false, retryable: false, errorCode: 'harness_disabled' });
  assert.deepEqual(
    verdictFromTerminal({ kind: 'complete', success: false, code: 'harness_availability_unavailable', notStarted: true }),
    { success: false, retryable: true, errorCode: 'harness_availability_unavailable' });
});

test('B2: an unreadable setting refuses create with 503 and keeps a due schedule retryable', async () => {
  storeAvailability('{corrupt');
  const harnessId = OWNER_TOGGLEABLE_HARNESS_IDS[0];
  assert.throws(() => scheduledTurnOptions(harnessId, {}), (error: unknown) => error instanceof ScheduledMessageError
    && error.code === 'harness_availability_unavailable' && error.statusCode === 503);
  const { dispatch, calls } = dispatcherFor(harnessId);
  const verdict = await dispatch(MESSAGE, USER);
  assert.deepEqual({ ...verdict, completion: undefined },
    { success: false, retryable: true, errorCode: 'harness_availability_unavailable', completion: undefined });
  assert.equal(calls.dispatch, 0);
});
