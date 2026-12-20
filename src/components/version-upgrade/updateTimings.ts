/**
 * Update timing: per-stage durations, computed only from the server's job
 * record (`stageTimeline`).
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

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole calendar days from `nowMs` to `atMs` in local time (0 today, 1 tomorrow). */
function calendarDaysUntil(atMs: number, nowMs: number): number {
  const startOfDay = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);
  return Math.round((startOfDay(atMs) - startOfDay(nowMs)) / DAY_MS);
}

/**
 * A deadline in plain words: "today 21:30", "tomorrow 00:20", or a short date
 * with the time further out. Western digits always, so it matches every other
 * figure in the dialog. Empty when there is no deadline.
 */
export function formatDeadline(deadlineAt: number | null | undefined, locale: string, nowMs = Date.now()): string {
  if (!deadlineAt) return '';
  try {
    const numbering = { numberingSystem: 'latn' } as const;
    const days = calendarDaysUntil(deadlineAt, nowMs);
    if (days !== 0 && days !== 1) {
      return new Date(deadlineAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short', ...numbering });
    }
    const day = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(days, 'day');
    const time = new Date(deadlineAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', ...numbering });
    return `${day} ${time}`;
  } catch {
    return new Date(deadlineAt).toLocaleString();
  }
}
