/**
 * Harness snapshot retention scheduler (T-1871 spec §11).
 *
 * A single interval timer whose tick runs the synchronous daily snapshot
 * retention pass. Harness updates themselves are manual only (the owner's
 * individual or batch button); the unused global auto-update loop and its
 * settings were removed in B-2036. `unref()` keeps the timer from holding the
 * event loop open.
 */

import { pruneHarnessSnapshots } from './harness-retention.js';
import { resolveSnapshotRuntime } from './snapshot-runtime.js';

/** Snapshot retention runs at most once per this period, on a scheduler tick. */
export const SNAPSHOT_PRUNE_PERIOD_MS = 24 * 60 * 60 * 1000;
/** Tick cadence (the former 12h default), so retention lags at most one tick. */
export const SCHEDULER_TICK_MS = 12 * 60 * 60 * 1000;

interface SchedulerState {
  timer: NodeJS.Timeout | null;
  lastPruneAt: number | null;
}

const state: SchedulerState = { timer: null, lastPruneAt: null };

export interface SchedulerDeps {
  now?: () => number;
  /** Injectable daily snapshot retention pass (defaults to the audited prune). */
  prune?: () => void;
}

/**
 * Daily snapshot retention (spec §11) on the scheduler's own tick. Returns
 * whether a pass was due. Never throws.
 */
export function runDailySnapshotPrune(deps: SchedulerDeps = {}): boolean {
  const now = (deps.now ?? Date.now)();
  if (state.lastPruneAt !== null && now - state.lastPruneAt < SNAPSHOT_PRUNE_PERIOD_MS) return false;
  state.lastPruneAt = now;
  try {
    (deps.prune ?? (() => pruneHarnessSnapshots(resolveSnapshotRuntime())))();
  } catch {
    /* retention retries on the next period, at preflight and at boot */
  }
  return true;
}

/** Test hook: forget when retention last ran. */
export function _resetSchedulerPruneClock(): void {
  state.lastPruneAt = null;
}

/**
 * Starts (or restarts) the retention timer. Idempotent: a second call clears
 * the prior timer first. Does NOT fire a tick immediately (boot already prunes).
 */
export function startHarnessSnapshotPruneScheduler(deps: SchedulerDeps = {}): void {
  stopHarnessSnapshotPruneScheduler();
  state.timer = setInterval(() => runDailySnapshotPrune(deps), SCHEDULER_TICK_MS);
  state.timer.unref?.();
}

/** Stops the retention timer (idempotent). */
export function stopHarnessSnapshotPruneScheduler(): void {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

/** Test/diagnostic: whether the timer is armed. */
export function isSchedulerRunning(): boolean {
  return state.timer !== null;
}
