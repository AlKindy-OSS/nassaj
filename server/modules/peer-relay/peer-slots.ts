/**
 * ADR-280 — at most `limit` ordinary deliveries plus `limit` live-only admissions.
 * One reservation per target across both lanes, including the asynchronous pre-claim gates.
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
  listSteerable?: (limit: number, free: (id: string, sessionId: string) => boolean) => PeerMessageRow[];
  deliver: (row: PeerMessageRow, steerOnly: boolean) => Promise<void>;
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
  const active = new Map<string, { id: string; done: Promise<void>; steerOnly: boolean }>();
  // A row is tried once per run(), so one left due (a steer not taken) never spins a slot.
  const tried = new Set<string>();

  const available = (id: string, sessionId: string) => !active.has(sessionId) && !tried.has(id);
  const fill = (): void => {
    if (!deps.open()) return;
    try {
      const steering = [...active.values()].filter((slot) => slot.steerOnly).length;
      const free = deps.limit - (active.size - steering);
      if (free > 0) {
        deps.listDue(deps.limit + active.size + tried.size)
          .filter((row) => available(row.id, row.to_session_id))
          .slice(0, free).forEach((row) => occupy(row, false));
      }
      if (active.size - steering < deps.limit || steering >= deps.limit) return;
      deps.listSteerable?.(deps.limit - steering, available).forEach((row) => occupy(row, true));
    } catch (error) {
      deps.onError(null, error);
    }
  };

  function occupy(row: PeerMessageRow, steerOnly: boolean): void {
    tried.add(row.id);
    const done = Promise.resolve().then(() => deps.deliver(row, steerOnly))
      .catch((error: unknown) => { deps.onError(row, error); })
      .finally(() => { active.delete(row.to_session_id); fill(); });
    active.set(row.to_session_id, { id: row.id, done, steerOnly });
  }

  const settled = async (): Promise<void> => { await Promise.all([...active.values()].map(({ done }) => done)); };

  const run = async (): Promise<void> => {
    if (!deps.open()) return settled();
    tried.clear();
    const due = new Set(deps.listDue(TICK_SNAPSHOT).map((row) => row.id));
    fill();
    for (const slot of active.values()) if (slot.steerOnly) due.add(slot.id);
    for (;;) {
      const waiting = [...active.values()].filter(({ id }) => due.has(id));
      if (waiting.length === 0) return undefined;
      await Promise.race(waiting.map(({ done }) => done));
    }
  };

  return { run, settled };
}
