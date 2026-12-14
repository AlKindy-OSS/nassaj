/**
 * ADR-254 (T-2209) — per-run turn-origin guard for `control_sessions`.
 *
 * The tool acts only on a request the user typed in this conversation. A run
 * woken by another session (peer hop > 0), a run in which a scheduled wake-up
 * fired (ScheduleWakeup / session-only CronCreate), or a run into which another
 * member's steer was accepted is denied for the rest of its life: later CLI
 * turns of the same process cannot be told apart from the tainted one. A
 * subagent born in a peer-woken run is denied by the relay hook (peer-hook.ts).
 */

export type OriginDenial = 'hop_denied' | 'origin_denied';

export type SessionControlOriginInput = {
  /** The run's peer hop (0 for a human-started run). */
  peerHop: number;
  /** Whether a steer from someone other than the starter was accepted into this run. */
  foreignSteerInjected: () => boolean;
};

/** Creates the guard; the runner calls `noteScheduledTurn` when a wake-up fires. */
export function createSessionControlOriginGuard(input: SessionControlOriginInput) {
  let scheduledTurn = false;
  return {
    noteScheduledTurn(): void {
      scheduledTurn = true;
    },
    denial(): OriginDenial | null {
      if (input.peerHop !== 0) return 'hop_denied';
      if (scheduledTurn) return 'origin_denied';
      try {
        return input.foreignSteerInjected() ? 'origin_denied' : null;
      } catch {
        return 'origin_denied';
      }
    },
  };
}

export type SessionControlOriginGuard = ReturnType<typeof createSessionControlOriginGuard>;
