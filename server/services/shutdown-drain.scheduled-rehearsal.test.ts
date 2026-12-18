/**
 * B-1394 rehearsal (docs/decisions/B-213-restart-drain-fixes.md, stage 3): the
 * real shutdown drain and the real scheduled-message queue on one fake clock.
 * The drain's sleep advances the clock and fires the queue's poll, as the
 * interval would. Fixtures only; no provider runs. Unit tests of the queue's
 * drain mode live in scheduled-messages.drain-mode.test.ts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createScheduledMessagesService } from '@/modules/scheduled-messages/index.js';

import { createShutdownDrain, hasBlockersBeyond } from './shutdown-drain.service.js';

/** The owner default (D2): scheduled sends wait two minutes into a drain. */
const SCHEDULED_DRAIN_GRACE_MS = 120_000;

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


/**
 * Rehearsal: the real drain and the real queue on one fake clock. The drain's
 * sleep advances the clock and fires the queue's poll, as the interval would.
 */
function rehearsal(clock: { now: number }, otherSessionEndsAt: number) {
  const provider = controlledProvider(() => h.service);
  const h = queue(clock, provider.dispatch);
  const accepted = new Set<string>();
  const claudeSessionIds = () => [
    ...(clock.now < otherSessionEndsAt ? ['s-other'] : []),
    ...[...provider.turns.entries()].filter(([id, turn]) => accepted.has(id) && !turn.ended)
      .map(([id]) => h.rows.get(id)!.sessionId),
  ];
  const drainSessionCounts = () => ({ claude: claudeSessionIds().length });
  const drainBlockingSessions = () => ({ sessionIds: claudeSessionIds(), unnamed: 0 });
  let exitedAt: number | null = null;
  const drain = createShutdownDrain({
    server: { close: () => undefined },
    wss: { clients: [] },
    countActiveSessionsByProvider: () => ({
      ...drainSessionCounts(), scheduled: h.service.drainBlockingDeliveries(),
    }),
    finalCleanup: async () => { await h.service.stop(); },
    exit: () => { exitedAt = clock.now; },
    onDrainStart: () => h.service.enterDrainMode({
      graceMs: SCHEDULED_DRAIN_GRACE_MS,
      hasOtherBlockers: () => hasBlockersBeyond(drainBlockingSessions(), h.service.drainSessionTurnIds()),
    }),
    pollMs: POLL_MS,
    logger: { log: () => undefined, warn: () => undefined },
    now: () => clock.now,
    sleep: async (ms: number) => {
      clock.now += ms;
      void h.service.tick();
      await flush();
      await flush();
    },
  });
  const acceptTurn = (id: string) => { accepted.add(id); provider.turns.get(id)!.accept(); };
  return { h, provider, drain, acceptTurn, exitedAt: () => exitedAt };
}

test('B-1394 rehearsal: a row due in a long drain is sent about two minutes in, and the drain waits for both', async () => {
  const clock = { now: START };
  const run = rehearsal(clock, START + 10 * 60_000);
  run.h.rows.set('r-1', dueRow('r-1', 's-sched', START + 30_000));

  const draining = run.drain('SIGTERM');
  let dispatchedAt: number | null = null;
  let turnEndsAt: number | null = null;
  while (run.exitedAt() === null && clock.now < START + 30 * 60_000) {
    await flush();
    const turn = run.provider.turns.get('r-1');
    if (turn && dispatchedAt === null) {
      dispatchedAt = clock.now;
      turn.release();
      await flush();
      run.acceptTurn('r-1');
      turnEndsAt = START + 12 * 60_000;
    }
    if (turn && turnEndsAt !== null && clock.now >= turnEndsAt && !turn.ended) turn.finish();
    await flush();
  }
  await draining;

  assert.ok(dispatchedAt !== null, 'the due row was never dispatched during the drain');
  assert.ok(dispatchedAt! >= START + SCHEDULED_DRAIN_GRACE_MS, 'dispatched inside the grace');
  assert.ok(dispatchedAt! <= START + SCHEDULED_DRAIN_GRACE_MS + POLL_MS, 'not sent within about two minutes');
  assert.equal(run.h.rows.get('r-1')?.status, 'sent');
  assert.ok(run.exitedAt()! >= turnEndsAt!, 'the drain exited while the scheduled turn was still running');
  assert.ok(run.exitedAt()! >= START + 10 * 60_000, 'the drain exited before the long session ended');
});

test('B-1394 rehearsal H1: a delivery claimed before the drain, not yet a session, keeps the drain waiting', async () => {
  const clock = { now: START };
  const run = rehearsal(clock, START);
  run.h.rows.set('r-1', dueRow('r-1', 's-sched', START));
  const claimed = run.h.service.tick();
  await flush();
  assert.equal(run.provider.turns.size, 1);

  const draining = run.drain('SIGTERM');
  await flush();
  assert.equal(run.exitedAt(), null, 'the drain exited while a claimed delivery had not spawned yet');
  const turn = run.provider.turns.get('r-1')!;
  turn.release();
  await flush();
  run.acceptTurn('r-1');
  await claimed;
  while (run.exitedAt() === null && clock.now < START + 5 * 60_000) {
    if (clock.now >= START + 3 * 60_000 && !turn.ended) turn.finish();
    await flush();
    await flush();
  }
  await draining;
  assert.equal(turn.spawned, true);
  assert.equal(run.h.rows.get('r-1')?.status, 'sent');
  assert.ok(run.exitedAt()! >= START + 3 * 60_000, 'the drain exited before the scheduled turn ended');
});
