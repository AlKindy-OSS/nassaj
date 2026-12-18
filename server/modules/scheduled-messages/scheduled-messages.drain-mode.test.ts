/**
 * B-1394 (docs/decisions/B-213-restart-drain-fixes.md, stage 3): during a
 * restart drain the queue pauses for a grace, then keeps sending due messages
 * while other work holds the server up, and stops for good once only its own
 * turns remain. Review H1: a delivery that is claimed but not yet accepted
 * blocks the drain, and one that has not spawned when the queue stops is
 * refunded instead of launched. Fake clock and fixtures only; no provider runs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DRAIN_DEFERRED,
  SCHEDULED_DRAIN_GRACE_MS,
  ScheduledDrainDeferral,
  UPDATE_MAINTENANCE_ACTIVE,
  createScheduledMessagesService,
} from './scheduled-messages.service.js';

const START = Date.parse('2026-12-17T10:00:00.000Z');
const POLL_MS = 15_000;

type Row = {
  id: string; userId: number; sessionId: string; content: string; options: Record<string, unknown>;
  scheduledFor: string; availableAt: string; status: string; attempts: number; maxAttempts: number;
  leaseToken: string | null; lastErrorCode: string | null;
};
type Outcome = { success: boolean; retryable: boolean; errorCode?: string; retryAt?: string; refundAttempt?: boolean };
type Acceptance = { success: boolean; retryable: boolean; errorCode?: string; refundAttempt?: boolean;
  completion?: Promise<unknown> };

const flush = () => new Promise<void>((resolve) => { setImmediate(resolve); });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function dueRow(id: string, sessionId: string, dueAt: number): Row {
  const iso = new Date(dueAt).toISOString();
  return {
    id, userId: 1, sessionId, content: 'follow up', options: {}, scheduledFor: iso, availableAt: iso,
    status: 'pending', attempts: 0, maxAttempts: 3, leaseToken: null, lastErrorCode: null,
  };
}

/** Real service; repository mirrors the DB claim/settle rules (refund gives the attempt back). */
function queue(clock: { now: number }, dispatch: (message: Row) => Promise<Acceptance>) {
  const rows = new Map<string, Row>();
  const settlements: Array<{ id: string; outcome: Outcome }> = [];
  const claims: string[] = [];
  let tokens = 0;
  const errors: unknown[][] = [];
  const repository = {
    failExpiredExhausted: () => [],
    claimDue(nowIso: string, _lease: number, exclude: readonly string[] = []) {
      const next = [...rows.values()]
        .filter((item) => item.status === 'pending' && item.availableAt <= nowIso && !exclude.includes(item.sessionId))
        .sort((a, b) => a.availableAt.localeCompare(b.availableAt))[0];
      if (!next) return null;
      tokens += 1;
      Object.assign(next, { status: 'running', attempts: next.attempts + 1, leaseToken: `lease-${tokens}` });
      claims.push(next.id);
      return next;
    },
    renewLease: () => true,
    settle(id: string, leaseToken: string, outcome: Outcome) {
      settlements.push({ id, outcome });
      const found = rows.get(id)!;
      if (found.leaseToken !== leaseToken) return false;
      if (outcome.refundAttempt) found.attempts -= 1;
      found.status = outcome.success ? 'sent' : outcome.retryable ? 'pending' : 'failed';
      found.lastErrorCode = outcome.errorCode ?? null;
      if (outcome.retryAt) found.availableAt = outcome.retryAt;
      found.leaseToken = null;
      return true;
    },
  };
  const service = createScheduledMessagesService({
    repository,
    getActiveUser: (id: number) => ({ id, role: 'user', authorization_generation: 1 }),
    getSessionProvider: () => 'claude',
    sessionExists: () => true,
    canWriteSession: () => true,
    dispatch: (message: Row) => dispatch(message),
    audit: () => {},
    now: () => clock.now,
    pollMs: POLL_MS,
    logger: { error: (...args: unknown[]) => { errors.push(args); } },
  } as never);
  return { service, rows, settlements, claims, errors };
}

/** A provider turn whose spawn, acceptance and end the test controls; spawn goes through the launch guard. */
function controlledProvider(getService: () => ReturnType<typeof queue>['service']) {
  const turns = new Map<string, {
    spawned: boolean; accept(): void; finish(): void; release(): void; ended: boolean;
  }>();
  const dispatch = (message: Row): Promise<Acceptance> => {
    const lease = deferred();
    const accepted = deferred<Acceptance>();
    const ended = deferred();
    const turn = {
      spawned: false,
      ended: false,
      accept: () => accepted.resolve({ success: true, retryable: false, completion: ended.promise }),
      finish: () => { turn.ended = true; ended.resolve(); },
      release: () => lease.resolve(),
    };
    turns.set(message.id, turn);
    // The real dispatcher first waits for its writer lease, then spawns the provider.
    return lease.promise.then(() => getService().guardTurnLaunch(message.sessionId, async () => {
      turn.spawned = true;
    })).then(() => accepted.promise);
  };
  return { turns, dispatch };
}

test('B-1394: no claim during the grace; claims after it while other work keeps the server up', async () => {
  const clock = { now: START };
  let others = true;
  const provider = controlledProvider(() => h.service);
  const h = queue(clock, provider.dispatch);
  h.rows.set('r-1', dueRow('r-1', 's-1', START - 1_000));
  h.service.enterDrainMode({ graceMs: SCHEDULED_DRAIN_GRACE_MS, hasOtherBlockers: () => others });

  clock.now = START + SCHEDULED_DRAIN_GRACE_MS - 1;
  await h.service.tick();
  assert.deepEqual(h.claims, [], 'a due row was claimed inside the drain grace');

  clock.now = START + SCHEDULED_DRAIN_GRACE_MS;
  const pending = h.service.tick();
  await flush();
  assert.deepEqual(h.claims, ['r-1'], 'the due row was not claimed after the grace with other work running');
  provider.turns.get('r-1')!.release();
  await flush();
  provider.turns.get('r-1')!.accept();
  await pending;
  assert.equal(h.rows.get('r-1')?.status, 'sent');
  others = false;
  provider.turns.get('r-1')!.finish();
});

test('B-1394: once only scheduled turns remain the queue stops for good', async () => {
  const clock = { now: START };
  let others = false;
  const h = queue(clock, async () => ({ success: true, retryable: false }));
  h.rows.set('r-1', dueRow('r-1', 's-1', START));
  h.service.enterDrainMode({ graceMs: SCHEDULED_DRAIN_GRACE_MS, hasOtherBlockers: () => others });

  clock.now = START + SCHEDULED_DRAIN_GRACE_MS + 1;
  await h.service.tick();
  assert.deepEqual(h.claims, [], 'claimed with no other blocker');
  others = true;
  clock.now += POLL_MS;
  await h.service.tick();
  assert.deepEqual(h.claims, [], 'the final stop was not sticky');
});

test('B-1394: a throwing blocker probe stops the queue and is logged', async () => {
  const clock = { now: START };
  const h = queue(clock, async () => ({ success: true, retryable: false }));
  h.rows.set('r-1', dueRow('r-1', 's-1', START));
  h.service.enterDrainMode({ graceMs: 0, hasOtherBlockers: () => { throw new Error('count failed'); } });

  await h.service.tick();
  assert.deepEqual(h.claims, []);
  assert.equal(h.errors.length, 1);
});

test('B-1394 H1: a claimed delivery blocks the drain until accepted; only spawned turns count as sessions', async () => {
  const clock = { now: START };
  const provider = controlledProvider(() => h.service);
  const h = queue(clock, provider.dispatch);
  h.rows.set('r-1', dueRow('r-1', 's-1', START));

  const pending = h.service.tick();
  await flush();
  assert.equal(h.service.drainBlockingDeliveries(), 1, 'a claimed, unaccepted delivery is not a drain blocker');
  assert.deepEqual(h.service.drainSessionTurnIds(), [], 'an unspawned delivery was counted as a running session');

  provider.turns.get('r-1')!.release();
  await flush();
  assert.deepEqual(h.service.drainSessionTurnIds(), ['s-1'], 'a spawned scheduled turn was not counted');
  assert.equal(h.service.drainBlockingDeliveries(), 1);

  provider.turns.get('r-1')!.accept();
  await pending;
  assert.equal(h.service.drainBlockingDeliveries(), 0, 'an accepted turn is still an extra blocker');
  assert.deepEqual(h.service.drainSessionTurnIds(), ['s-1']);
  provider.turns.get('r-1')!.finish();
  await flush();
  assert.deepEqual(h.service.drainSessionTurnIds(), []);
});

test('B-1394 H1: a delivery that has not spawned when the queue stops is refunded, not launched', async () => {
  const clock = { now: START };
  let others = true;
  const provider = controlledProvider(() => h.service);
  const h = queue(clock, provider.dispatch);
  h.rows.set('r-1', dueRow('r-1', 's-1', START));
  h.service.enterDrainMode({ graceMs: 0, hasOtherBlockers: () => others });

  const pending = h.service.tick();
  await flush();
  assert.deepEqual(h.claims, ['r-1']);
  others = false;
  clock.now += POLL_MS;
  await h.service.tick();
  provider.turns.get('r-1')!.release();
  await pending;

  assert.equal(provider.turns.get('r-1')!.spawned, false, 'a delivery was launched after the final stop');
  assert.deepEqual(h.settlements.map((entry) => entry.outcome), [{
    success: false, retryable: true, errorCode: DRAIN_DEFERRED, refundAttempt: true,
    retryAt: new Date(clock.now).toISOString(),
  }]);
  assert.equal(h.rows.get('r-1')?.status, 'pending');
  assert.equal(h.rows.get('r-1')?.attempts, 0, 'the refused launch spent an attempt');
  assert.equal(h.service.drainBlockingDeliveries(), 0);
});

test('B-1394: the launch guard rejects with ScheduledDrainDeferral only after the final stop', async () => {
  const clock = { now: START };
  const h = queue(clock, async () => ({ success: true, retryable: false }));
  assert.equal(await h.service.guardTurnLaunch('s-1', async () => 'ran'), 'ran');
  h.service.enterDrainMode({ graceMs: 0, hasOtherBlockers: () => false });
  await h.service.tick();
  await assert.rejects(h.service.guardTurnLaunch('s-1', async () => 'ran'), ScheduledDrainDeferral);
});

test('B-1394: an update-maintenance refusal during the drain is still refunded', async () => {
  const clock = { now: START };
  const h = queue(clock, async () => ({
    success: false, retryable: true, errorCode: UPDATE_MAINTENANCE_ACTIVE, refundAttempt: true,
  }));
  h.rows.set('r-1', dueRow('r-1', 's-1', START));
  h.service.enterDrainMode({ graceMs: 0, hasOtherBlockers: () => true });

  await h.service.tick();
  assert.equal(h.settlements.length, 1);
  assert.equal(h.settlements[0].outcome.refundAttempt, true);
  assert.equal(h.settlements[0].outcome.errorCode, UPDATE_MAINTENANCE_ACTIVE);
  assert.equal(h.rows.get('r-1')?.attempts, 0);
});

test('B-1394: stop() in drain mode still waits for a pre-acceptance delivery', async () => {
  const clock = { now: START };
  const provider = controlledProvider(() => h.service);
  const h = queue(clock, provider.dispatch);
  h.rows.set('r-1', dueRow('r-1', 's-1', START));
  h.service.enterDrainMode({ graceMs: 0, hasOtherBlockers: () => true });

  void h.service.tick();
  await flush();
  let stopped = false;
  const stopping = h.service.stop().then(() => { stopped = true; });
  provider.turns.get('r-1')!.release();
  await flush();
  assert.equal(stopped, false, 'stop returned before the delivery settled');
  provider.turns.get('r-1')!.accept();
  await stopping;
  assert.equal(h.rows.get('r-1')?.status, 'sent');
  provider.turns.get('r-1')!.finish();
});
