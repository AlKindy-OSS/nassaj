/**
 * B-2322 (owner 2026-12-31) — the time cap of a reply another session woke, and what a
 * person does to it: once a person's message joined the reply, its time cap stops it no more,
 * as in a reply a person started. A row of another session never lifts it.
 *
 * The cap decides and closes the run to new messages in ONE synchronous step, so a message
 * either joined before (the cap is lifted) or is refused and stays with its sender. The spend
 * cap is not here: Claude's own process enforces it and takes no new value while it runs.
 */

import type { SteerRun } from '@/modules/session-steer/index.js';

/** The part of a run's steer controller that knows who joined it. */
export type PersonGate = Pick<SteerRun, 'personJoin' | 'stopAdmitting'>;

/** How soon the cap looks again while the harness has not answered whether it took a person's message. */
const PENDING_RECHECK_MS = 250;

/** Refuses every new message of these runs from now on; what they already took is untouched. */
export function closeToMessages(gates: readonly PersonGate[]): void {
  for (const gate of gates) gate.stopAdmitting();
}

/**
 * Starts the time cap of one turn; an infinite one never fires. `gates` is read when the cap
 * passes, so a run armed later counts. Exactly one of the two runs, once: `onTrip`, or `onLift` when a
 * person joined. Returns the cancel.
 */
export function armTurnCap(maxTurnMs: number, gates: readonly PersonGate[], onTrip: () => void,
  onLift: () => void = () => undefined): () => void {
  if (!Number.isFinite(maxTurnMs)) return () => undefined;
  let timer: ReturnType<typeof setTimeout>;
  const pass = () => {
    const joins = gates.map((gate) => gate.personJoin());
    if (joins.includes('joined')) { onLift(); return; }
    if (joins.includes('pending')) { arm(PENDING_RECHECK_MS); return; }
    closeToMessages(gates);
    onTrip();
  };
  const arm = (ms: number) => {
    timer = setTimeout(pass, ms);
    timer.unref?.();
  };
  arm(maxTurnMs);
  return () => clearTimeout(timer);
}
