import {
  getOutboxAccountEpoch,
  recordOutboxEntryDurably,
  subscribeOutbox,
  type OutboxEntry,
  type RecordOutboxInput,
} from './messageOutbox';

const SAVE_TIMEOUT_MS = 10_000;

async function saveAttempt(input: RecordOutboxInput, epoch: number, timeout: number) {
  const controller = new AbortController();
  const { signal } = controller;
  const unsubscribe = subscribeOutbox(() => {
    if (epoch !== getOutboxAccountEpoch()) controller.abort();
  });
  const timer = setTimeout(() => controller.abort(), timeout);
  const cancelled = new Promise<null>(resolve => {
    signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  let transient = false;
  try {
    const saving = recordOutboxEntryDurably(input, {
      signal,
      onTransientFailure: () => { transient = true; },
    });
    const entry = await Promise.race([saving, cancelled]);
    return { entry, retry: transient || signal.aborted, timedOut: signal.aborted };
  } catch {
    controller.abort();
    return { entry: null, retry: true, timedOut: false };
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}

/**
 * One automatic retry for a stall or storage fault, sharing the original ten-second
 * budget. Each attempt owns its cancellation and cleanup, even with the same message ID.
 */
export async function recordOutboxEntryInTime(
  input: RecordOutboxInput,
): Promise<{ entry: OutboxEntry; failure?: never } | { entry: null; failure: string }> {
  const epoch = getOutboxAccountEpoch();
  const deadline = Date.now() + SAVE_TIMEOUT_MS;
  let result = await saveAttempt(input, epoch, SAVE_TIMEOUT_MS / 2);
  const remaining = deadline - Date.now();
  if (!result.entry && result.retry && epoch === getOutboxAccountEpoch() && remaining > 0) {
    result = await saveAttempt(input, epoch, remaining);
  }
  if (result.entry && epoch === getOutboxAccountEpoch()) return { entry: result.entry };
  return { entry: null, failure: result.timedOut ? 'outbox.saveTimedOut' : 'outbox.storageFull' };
}
