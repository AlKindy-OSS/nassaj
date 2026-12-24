/**
 * ADR-280 — the dispatcher's delivery slots: at most `limit` deliveries at once, one per
 * target session, each slot refilled as its delivery ends, so a slow one delays nobody.
 */

import type { PeerMessageRow } from '@/modules/database/index.js';

/** Rows one tick waits for; more due rows are still delivered, by refills and later ticks. */
const TICK_SNAPSHOT = 100;

export type PeerSlotDependencies = {
  limit: number;
  /** Delivery is on and not draining: read before every refill. */
  open: () => boolean;
  /** Due rows, oldest first, one per target. */
  listDue: (limit: number) => PeerMessageRow[];
  deliver: (row: PeerMessageRow) => Promise<void>;
  /** A delivery that threw, or (row null) a refill that could not read the queue. */
  onError: (row: PeerMessageRow | null, error: unknown) => void;
};

export type PeerSlots = {
  /** Fills the free slots; resolves when the rows due now were each tried once. */
  run: () => Promise<void>;
  /** Resolves when the deliveries now in the slots end. */
  settled: () => Promise<void>;
};

/** Creates the slots; nothing is delivered until `run()`. */
export function createPeerSlots(deps: PeerSlotDependencies): PeerSlots {
  const active = new Map<string, { id: string; done: Promise<void> }>();
  // A row is tried once per run(), so one left due (a steer not taken) never spins a slot.
  const tried = new Set<string>();

  const fill = (): void => {
    const free = deps.limit - active.size;
    if (free <= 0 || !deps.open()) return;
    try {
      deps.listDue(deps.limit + active.size + tried.size)
        .filter((row) => !active.has(row.to_session_id) && !tried.has(row.id))
        .slice(0, free).forEach(occupy);
    } catch (error) {
      deps.onError(null, error);
    }
  };

  function occupy(row: PeerMessageRow): void {
    tried.add(row.id);
    const done = Promise.resolve().then(() => deps.deliver(row))
      .catch((error: unknown) => { deps.onError(row, error); })
      .finally(() => { active.delete(row.to_session_id); fill(); });
    active.set(row.to_session_id, { id: row.id, done });
  }

  const settled = async (): Promise<void> => { await Promise.all([...active.values()].map(({ done }) => done)); };

  const run = async (): Promise<void> => {
    if (!deps.open()) return settled();
    tried.clear();
    const due = new Set(deps.listDue(TICK_SNAPSHOT).map((row) => row.id));
    fill();
    for (;;) {
      const waiting = [...active.values()].filter(({ id }) => due.has(id));
      if (waiting.length === 0) return undefined;
      await Promise.race(waiting.map(({ done }) => done));
    }
  };

  return { run, settled };
}
