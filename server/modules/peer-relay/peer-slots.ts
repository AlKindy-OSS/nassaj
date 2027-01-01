/**
 * ADR-280 — at most `limit` ordinary deliveries plus `limit` live-only admissions.
 * A steer may share only its own verified resume reservation (B-2323), even during pre-claim gates.
 * A delivery that left its slot (a reply whose time cap a person lifted, B-2322) keeps its target
 * reserved but counts in neither lane, so replies without a time limit never hold back the others.
 */

import type { PeerMessageRow } from '@/modules/database/index.js';

/** Rows one tick waits for; more due rows are still delivered, by refills and later ticks. */
const TICK_SNAPSHOT = 100;

export type SteerSlotAvailable = (id: string, sessionId: string, wakeId: string | null) => boolean;

export type PeerSlotDependencies = {
  limit: number;
  /** Delivery is on and not draining: read before every refill. */
  open: () => boolean;
  /** Due rows, oldest first, one per target. */
  listDue: (limit: number) => PeerMessageRow[];
  listSteerable?: (limit: number, free: SteerSlotAvailable) => PeerMessageRow[];
  /** `leaveSlot` frees the delivery's slot while it runs on; its target stays reserved until it ends. */
  deliver: (row: PeerMessageRow, steerOnly: boolean, leaveSlot: () => void, wakeId: string | null) => Promise<void>;
  /** A delivery that threw, or (row null) a refill that could not read the queue. */
  onError: (row: PeerMessageRow | null, error: unknown) => void;
};

export type PeerSlots = {
  /** Fills the free slots; resolves when the rows due now were each tried once. */
  run: () => Promise<void>;
  /** Resolves when the deliveries now in the slots end. */
  settled: () => Promise<void>;
};

type Slot = { id: string; done: Promise<void>; lane: 'ordinary' | 'steer' | 'none' };

/** Creates the slots; nothing is delivered until `run()`. */
export function createPeerSlots(deps: PeerSlotDependencies): PeerSlots {
  const active = new Map<string, Slot>();
  const steering = new Map<string, Slot>();
  const slots = () => [...active.values(), ...steering.values()];
  // A row is tried once per run(), so one left due (a steer not taken) never spins a slot.
  const tried = new Set<string>();

  const available: SteerSlotAvailable = (id, sessionId, wakeId) => !tried.has(id) && !steering.has(sessionId)
    && (active.get(sessionId)?.id ?? null) === wakeId;
  const fill = (): void => {
    if (!deps.open()) return;
    try {
      const free = deps.limit - [...active.values()].filter((slot) => slot.lane === 'ordinary').length;
      if (free > 0) {
        deps.listDue(deps.limit + active.size + steering.size + tried.size)
          .filter((row) => available(row.id, row.to_session_id, null))
          .slice(0, free).forEach((row) => occupy(row, false));
      }
      if (steering.size >= deps.limit) return;
      deps.listSteerable?.(deps.limit - steering.size, available).forEach((row) => occupy(row, true));
    } catch (error) {
      deps.onError(null, error);
    }
  };

  function occupy(row: PeerMessageRow, steerOnly: boolean): void {
    tried.add(row.id);
    const lane = steerOnly ? steering : active;
    const wakeId = active.get(row.to_session_id)?.id ?? null;
    const slot: Slot = { id: row.id, done: Promise.resolve(), lane: steerOnly ? 'steer' : 'ordinary' };
    const leaveSlot = () => {
      if (active.get(row.to_session_id) !== slot || slot.lane === 'none') return;
      slot.lane = 'none';
      fill();
    };
    slot.done = Promise.resolve().then(() => deps.deliver(row, steerOnly, leaveSlot, wakeId))
      .catch((error: unknown) => { deps.onError(row, error); })
      .finally(() => { lane.delete(row.to_session_id); fill(); });
    lane.set(row.to_session_id, slot);
  }

  const settled = async (): Promise<void> => { await Promise.all(slots().map(({ done }) => done)); };

  const run = async (): Promise<void> => {
    if (!deps.open()) return settled();
    tried.clear();
    const due = new Set(deps.listDue(TICK_SNAPSHOT).map((row) => row.id));
    fill();
    for (const slot of steering.values()) due.add(slot.id);
    for (;;) {
      const waiting = slots().filter(({ id }) => due.has(id));
      if (waiting.length === 0) return undefined;
      await Promise.race(waiting.map(({ done }) => done));
    }
  };

  return { run, settled };
}
