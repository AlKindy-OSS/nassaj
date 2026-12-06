/**
 * T-2125 / ADR-235, narrowed by T-2126 / ADR-237 D4: is the member who steers
 * a CONCRETE writer of the session — the owning project's creator, an explicit
 * project member, a spawner on the project, or a participant of this session?
 * A platform owner/admin role or an open-visibility grant alone is not.
 *
 * A concrete steerer leaves the run's approval level `off`; any other admitted
 * steerer forces it for the run (the listener asks the starter itself). The answer comes
 * from the websocket layer (`isConcreteSessionSteerWriter`), registered at boot:
 * this module cannot import it (the websocket layer depends on the steering
 * module). An unregistered or throwing probe reads as "not concrete"
 * (fail-closed: approval forced).
 */

export type SteerWriterProbeInput = { sessionId: string; userId: number };

export type SteerWriterProbe = (input: SteerWriterProbeInput) => boolean;

let probe: SteerWriterProbe | null = null;

/** Registers (or replaces) the predicate. Called once at server boot. */
export function registerSteerWriterProbe(next: SteerWriterProbe): void {
  probe = next;
}

/** True only when the registered predicate positively says so. Never throws. */
export function isConcreteSteerWriter(input: SteerWriterProbeInput): boolean {
  if (!probe || !input.sessionId || !Number.isSafeInteger(input.userId) || input.userId <= 0) return false;
  try {
    return probe(input) === true;
  } catch {
    return false;
  }
}

/** Test seam. */
export function __resetSteerWriterProbeForTests(): void {
  probe = null;
}
