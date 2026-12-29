import { recordOutboxEntryDurably, removeOutboxEntryExplicit, type OutboxEntry } from './messageOutbox';

/** Longer than any healthy save; a browser lock another tab never frees must not hold the send forever. */
const SAVE_TIMEOUT_MS = 10_000;

/**
 * Saves the message before it leaves, or gives up in bounded time (B-2278). Without an entry it
 * was not saved and must not be sent; `failure` is the text that says why. A save that finishes
 * after that is taken back.
 */
export async function recordOutboxEntryInTime(
  input: Parameters<typeof recordOutboxEntryDurably>[0],
): Promise<{ entry: OutboxEntry; failure?: never } | { entry: null; failure: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gaveUp = false;
  const saving = recordOutboxEntryDurably(input);
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => { gaveUp = true; resolve(null); }, SAVE_TIMEOUT_MS);
  });
  void saving.then((saved) => (gaveUp && saved ? removeOutboxEntryExplicit(saved.id) : undefined));
  const saved = await Promise.race([saving, limit]);
  clearTimeout(timer);
  if (saved) return { entry: saved };
  return { entry: null, failure: gaveUp ? 'outbox.saveTimedOut' : 'outbox.storageFull' };
}
