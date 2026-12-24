/**
 * ADR-259 D4 — the persisted state of the retention sweep: one versioned JSON object
 * in `app_config.retention_sweep_state`. Absent, corrupt or `armedForDays: null`
 * means DRY RUN: nothing is deleted until the owner's typed confirmation arms it.
 *
 * Parsing is strict and fails closed: any field out of shape makes the whole value
 * corrupt, and a corrupt value reads as a fresh dry-run state. A database read
 * failure is not a corrupt value: it propagates so the caller stops.
 */
import { appConfigDb } from '@/modules/database/index.js';

import { RETENTION_DAYS_BOUNDS } from '../shared/retention-policy.js';

export const RETENTION_SWEEP_STATE_KEY = 'retention_sweep_state';

export type RunOutcome = 'dry_run' | 'completed' | 'held_cap' | 'stopped' | 'policy_invalid';
const RUN_OUTCOMES: ReadonlySet<string> = new Set<RunOutcome>(['dry_run', 'completed', 'held_cap', 'stopped', 'policy_invalid']);
export type DisarmReason = 'retention_lowered' | 'owner';
const DISARM_REASONS: ReadonlySet<string> = new Set<DisarmReason>(['retention_lowered', 'owner']);

/** One run's counts (D7 `lastRun`): no ids, titles or paths. */
export type LastRun = {
  at: string;
  outcome: RunOutcome;
  retentionDays: number | null;
  eligible: number;
  deleted: number;
  deletedByProvider: Record<string, number>;
  skippedFreshFile: number;
  skipped: Record<string, number>;
  failed: number;
  stopReason: string | null;
};

export type RetentionSweepState = {
  v: 1;
  armedForDays: number | null;
  armedClosedDays?: number | null;
  armedBy: number | null;
  armedAt: string | null;
  disarmReason: DisarmReason | null;
  lastRun: LastRun | null;
  /** `<holdReason>:<days>` keys the owner was already told about (F7). */
  notified: string[];
};

/** The state of a node that never confirmed: dry run. */
export function emptySweepState(): RetentionSweepState {
  return { v: 1, armedForDays: null, armedBy: null, armedAt: null, disarmReason: null, lastRun: null, notified: [] };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNullableInt = (value: unknown): boolean => value === null || Number.isInteger(value);
const isNullableString = (value: unknown): boolean => value === null || typeof value === 'string';
const isCountMap = (value: unknown): boolean => isObject(value)
  && Object.values(value).every((count) => Number.isInteger(count) && (count as number) >= 0);

function isArmedDays(value: unknown): boolean {
  return value === null || (Number.isInteger(value)
    && (value as number) >= RETENTION_DAYS_BOUNDS.min && (value as number) <= RETENTION_DAYS_BOUNDS.max);
}

function isLastRun(value: unknown): value is LastRun {
  if (value === null) return true;
  if (!isObject(value)) return false;
  return typeof value.at === 'string' && Number.isFinite(Date.parse(value.at)) && RUN_OUTCOMES.has(String(value.outcome))
    && isNullableInt(value.retentionDays) && Number.isInteger(value.eligible) && Number.isInteger(value.deleted)
    && Number.isInteger(value.failed)
    && Number.isInteger(value.skippedFreshFile) && isCountMap(value.deletedByProvider) && isCountMap(value.skipped)
    && isNullableString(value.stopReason);
}

/** Strict parse of the stored value; `corrupt` when present but out of shape. */
export function parseSweepState(raw: string | null): { state: RetentionSweepState; corrupt: boolean } {
  if (raw === null) return { state: emptySweepState(), corrupt: false };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { state: emptySweepState(), corrupt: true };
  }
  const valid = isObject(value) && value.v === 1 && isArmedDays(value.armedForDays) && isNullableInt(value.armedBy)
    && (value.armedClosedDays == null || (Number.isInteger(value.armedClosedDays)
      && Number(value.armedClosedDays) >= 1 && Number(value.armedClosedDays) <= 365))
    && isNullableString(value.armedAt) && (value.disarmReason === null || DISARM_REASONS.has(String(value.disarmReason)))
    && isLastRun(value.lastRun) && Array.isArray(value.notified) && value.notified.every((key) => typeof key === 'string');
  if (!valid) return { state: emptySweepState(), corrupt: true };
  const state = value as RetentionSweepState;
  return { state: { ...state, lastRun: state.lastRun ?? null }, corrupt: false };
}

/** Reads the state; a database failure throws (the caller stops, never guesses). */
export function readSweepState(): { state: RetentionSweepState; corrupt: boolean } {
  return parseSweepState(appConfigDb.getStrict(RETENTION_SWEEP_STATE_KEY));
}

/** Persists the whole state. */
export function writeSweepState(state: RetentionSweepState): void {
  appConfigDb.set(RETENTION_SWEEP_STATE_KEY, JSON.stringify(state));
}
