/**
 * Durable web-push delivery (T-2202).
 *
 * A notification is written to `push_outbox` (one row per device) before any
 * network call, then sent by a drain loop inside this process: on boot, right
 * after an enqueue, and at the next retry time. A restart between the decision
 * and the send therefore delays the push instead of losing it. Bounded by a TTL
 * and a maximum attempt count; logs carry status codes only, never endpoints or
 * payloads.
 */

import { requireStartupAdmission } from '../bootstrap-startup-context.js';
// Repository modules directly, not the database index: many tests mock the index
// with a fixed export list, and this module is reached from most provider paths.
import { pushOutboxDb } from '../modules/database/repositories/push-outbox.db.js';
import { pushSubscriptionsDb } from '../modules/database/repositories/push-subscriptions.js';

export const PUSH_OUTBOX_LIMITS = Object.freeze({
  ttlMs: 6 * 60 * 60 * 1000,
  maxAttempts: 5,
  baseDelayMs: 10 * 1000,
  maxDelayMs: 15 * 60 * 1000,
  leaseMs: 60 * 1000,
  batchSize: 50,
  gatedRetryMs: 2 * 1000,
});

/**
 * Outbox writes wait for serving: on a forward (update-button) boot every SQL
 * effect before the serving confirmation is a reviewed contract, and resuming
 * pushes is not part of it. The ordinary boot has no admission and is ungated.
 */
function startupAllowsWrites() {
  try {
    const admission = requireStartupAdmission();
    return !admission || admission.phase === 'serving';
  } catch {
    return false;
  }
}

const GONE_STATUSES = new Set([404, 410]);

/** 'gone' removes the device, 'retry' backs off, 'drop' discards the row. */
function classifyFailure(error) {
  const status = error?.statusCode;
  if (GONE_STATUSES.has(status)) return 'gone';
  if (typeof status !== 'number' || status === 429 || status >= 500) return 'retry';
  return 'drop';
}

/** Exponential backoff after `attempts` failures, capped. */
export function backoffDelayMs(attempts, limits = PUSH_OUTBOX_LIMITS) {
  return Math.min(limits.maxDelayMs, limits.baseDelayMs * 2 ** Math.max(0, attempts - 1));
}

function logDropped(reason, error, attempts) {
  const status = typeof error?.statusCode === 'number' ? error.statusCode : null;
  console.warn('[web-push] outbox row dropped', { reason, status, attempts });
}

function settleFailure(row, error, now, limits) {
  const outcome = classifyFailure(error);
  const attempts = row.attempts + 1;
  if (outcome === 'gone') {
    // The FK cascade removes this device's other queued rows with it.
    pushSubscriptionsDb.disableDevice(row.user_id, row.endpoint, row);
    pushOutboxDb.remove(row.id);
  } else if (outcome === 'retry' && attempts < limits.maxAttempts) {
    pushOutboxDb.reschedule(row.id, attempts, now + backoffDelayMs(attempts, limits));
  } else {
    pushOutboxDb.remove(row.id);
    logDropped(outcome === 'retry' ? 'max_attempts' : 'rejected', error, attempts);
  }
}

async function sendRow(row, sendNotification) {
  let payload;
  try {
    payload = pushOutboxDb.readPayload(row);
  } catch {
    logDropped('invalid_payload', null, row.attempts);
    return;
  }
  const subscription = { endpoint: row.endpoint, keys: { p256dh: row.keys_p256dh, auth: row.keys_auth } };
  return sendNotification(subscription, payload);
}

/**
 * Sends one batch of due rows; returns how many rows were listed.
 * @param {{ sendNotification: Function, now: () => number, limits: typeof PUSH_OUTBOX_LIMITS }} deps
 */
async function drainBatch({ sendNotification, now, limits }) {
  const startedAt = now();
  pushOutboxDb.purgeExpired(startedAt);
  const listed = pushOutboxDb.listDue(startedAt, limits.batchSize);
  const claimed = listed.filter((row) => pushOutboxDb.claim(row, startedAt + limits.leaseMs));
  const results = await Promise.allSettled(claimed.map((row) => sendRow(row, sendNotification)));
  results.forEach((result, index) => {
    const row = claimed[index];
    if (result.status === 'fulfilled') pushOutboxDb.remove(row.id);
    else settleFailure(row, result.reason, now(), limits);
  });
  return listed.length;
}

/**
 * Creates the outbox for one process. `autoDrain` false leaves draining to the
 * caller (tests); true drains after each enqueue and at each retry time.
 */
export function createPushOutbox({
  sendNotification, now = Date.now, limits = PUSH_OUTBOX_LIMITS, autoDrain = true, canWrite = startupAllowsWrites,
}) {
  const deps = { sendNotification, now, limits };
  let running = null;
  let rerun = false;
  let timer = null;
  let stopped = false;

  const scheduleAt = (at) => {
    if (!autoDrain || stopped || at === null) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void drain(); }, Math.max(0, at - now()));
    timer.unref?.();
  };

  async function runDrain() {
    do {
      rerun = false;
      while (await drainBatch(deps) === limits.batchSize) { /* next batch */ }
    } while (rerun);
  }

  /** Drains every due row; concurrent calls share one run. Never throws. */
  function drain() {
    if (running) { rerun = true; return running; }
    if (!canWrite()) { scheduleAt(now() + limits.gatedRetryMs); return Promise.resolve(); }
    running = runDrain()
      .catch((error) => console.error('[web-push] outbox drain failed', { error: error?.code || error?.name }))
      .finally(() => { running = null; safeScheduleNext(); });
    return running;
  }

  function safeScheduleNext() {
    try { scheduleAt(pushOutboxDb.nextDueAt()); } catch { /* table unavailable: next enqueue retries */ }
  }

  return {
    drain,
    /** Persists one payload for one device, then wakes the drain loop. */
    enqueue(userId, device, payloadJson) {
      pushOutboxDb.enqueue(userId, device, payloadJson, now(), limits.ttlMs);
      scheduleAt(now());
    },
    /** Boot hook: resumes rows left by a previous process. */
    start() { stopped = false; scheduleAt(now()); },
    stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; },
  };
}
