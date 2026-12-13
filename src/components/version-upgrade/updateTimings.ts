/**
 * Update timing: per-stage durations and the total update time, computed only
 * from the server's job record (`createdAtMs`, `completedAtMs`, `stageTimeline`).
 * Nothing here falls back to the client's click time: a figure the server has
 * no timestamp for is `null`, and the dialog then shows nothing.
 */

import type { UpdateJobSnapshot, UpdateJobState } from './updateJobClient';

/** One state the job entered, with the server time it entered it (epoch ms). */
export interface StageTimelineEntry {
  state: UpdateJobState;
  enteredAtMs: number;
}

/**
 * `m:ss`, or `h:mm:ss` once an hour passes, with Western digits. Hours keep
 * counting past 24 (a node-idle wait can last more than a day: `31:01:00`).
 * Negative spans clamp to `0:00`.
 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

/** A stage's duration; `live` while the job is still in it. */
export interface StageDuration {
  ms: number;
  live: boolean;
}

const isTimestamp = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** Bound on timeline entries the client keeps (the most recent); the server sends at most this many. */
const MAX_TIMELINE_ENTRIES = 200;
/** Bound on raw entries even looked at, so a hostile body cannot cost much. */
const MAX_RAW_ENTRIES = 1_000;

/**
 * Validate the server's `stageTimeline`: known states with sane timestamps,
 * in time order. Anything else is dropped; an unusable value is `null`.
 */
export function normalizeStageTimeline(
  value: unknown,
  knownStates: ReadonlyArray<UpdateJobState>,
): StageTimelineEntry[] | null {
  if (!Array.isArray(value)) return null;
  const entries = value.slice(-MAX_RAW_ENTRIES).flatMap((item): StageTimelineEntry[] => {
    if (!item || typeof item !== 'object') return [];
    const { state, enteredAtMs } = item as Record<string, unknown>;
    if (typeof state !== 'string' || !knownStates.includes(state as UpdateJobState)) return [];
    if (!isTimestamp(enteredAtMs)) return [];
    return [{ state: state as UpdateJobState, enteredAtMs }];
  });
  entries.sort((a, b) => a.enteredAtMs - b.enteredAtMs);
  const recent = entries.slice(-MAX_TIMELINE_ENTRIES);
  return recent.length > 0 ? recent : null;
}

/** A server epoch-ms timestamp field, or null when absent or malformed. */
export function normalizeTimestamp(value: unknown): number | null {
  return isTimestamp(value) ? value : null;
}

/**
 * How long the job spent in `phase`, summing every visit (a step can be
 * entered again after a deferral rearm): each visit runs to the next recorded
 * state, or to `nowMs` while the job is still in it. Null when the server
 * recorded no visit with a known end. The final `activated` stage has no
 * duration of its own.
 */
export function stageDuration(
  job: UpdateJobSnapshot,
  phase: UpdateJobState,
  nowMs: number,
  terminal: boolean,
): StageDuration | null {
  const timeline = job.stageTimeline;
  if (!timeline || phase === 'activated') return null;
  let ms = 0;
  let known = false;
  let live = false;
  timeline.forEach((entry, i) => {
    if (entry.state !== phase) return;
    const next = timeline[i + 1];
    if (next) {
      ms += next.enteredAtMs - entry.enteredAtMs;
      known = true;
    } else if (!terminal && job.state === phase) {
      ms += nowMs - entry.enteredAtMs;
      known = true;
      live = true;
    }
  });
  return known ? { ms, live } : null;
}

/**
 * Total update time: from job creation to `nowMs` while it runs, or to the
 * server's completion time once it is terminal. Null when a needed timestamp
 * is missing (a terminal job with no completion time never counts to "now").
 */
export function totalUpdateDuration(job: UpdateJobSnapshot, nowMs: number, terminal: boolean): number | null {
  const timeline = job.stageTimeline;
  const start = job.createdAtMs ?? timeline?.[0]?.enteredAtMs ?? null;
  if (start === null) return null;
  if (!terminal) return nowMs - start;
  const last = timeline?.[timeline.length - 1];
  const end = last && last.state === job.state ? last.enteredAtMs : job.completedAtMs ?? null;
  return end === null ? null : end - start;
}

/** States that wait (for sessions to end or the node to go idle) rather than work. */
const WAITING_STATES: ReadonlyArray<UpdateJobState> = ['awaiting_sessions', 'restart_queued'];

/**
 * The total split into waiting time and actual update time. Null unless the
 * job went through a waiting state and the total is known.
 */
export function waitingSplit(
  job: UpdateJobSnapshot,
  nowMs: number,
  terminal: boolean,
): { waitMs: number; workMs: number } | null {
  const total = totalUpdateDuration(job, nowMs, terminal);
  if (total === null) return null;
  let waitMs = 0;
  let waited = false;
  for (const state of WAITING_STATES) {
    const span = stageDuration(job, state, nowMs, terminal);
    if (span) { waitMs += span.ms; waited = true; }
  }
  if (!waited) return null;
  return { waitMs, workMs: Math.max(0, total - waitMs) };
}
