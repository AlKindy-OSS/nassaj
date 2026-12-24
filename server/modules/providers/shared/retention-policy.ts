/**
 * One persisted policy for the settings view and each destructive retention check,
 * and (ADR-259 D2/D3/D5) the single definition of "expired" for every harness.
 * Pure: no I/O. The sweep gathers the facts; this module judges them.
 */
import type { LLMProvider } from '@/shared/types.js';

export const RETENTION_DAYS_KEY = 'session_retention_days';
export const RETENTION_DAYS_BOUNDS = Object.freeze({ min: 7, max: 365, fallback: 30 });
export const CLOSED_RETENTION_DAYS_KEY = 'closed_session_retention_days';
export const CLOSED_RETENTION_DAYS_BOUNDS = Object.freeze({ min: 1, max: 365, fallback: null });

/** Missing or explicitly disabled means to inherit the general policy. */
export function parseClosedRetentionDays(raw: string | null): number | null {
  if (raw === null || raw === 'off') return null;
  const days = Number(raw);
  const { min, max } = CLOSED_RETENTION_DAYS_BOUNDS;
  if (String(days) !== raw || !Number.isInteger(days) || days < min || days > max) {
    throw new Error('Invalid closed retention duration');
  }
  return days;
}

export const DAY_MS = 86_400_000;

/** Only an absent key selects the default. Never coerce a corrupt value to a shorter duration. */
export function parseRetentionDays(stored: string | null): number {
  if (stored === null) return RETENTION_DAYS_BOUNDS.fallback;
  const days = Number(stored);
  if (String(days) !== stored || !Number.isInteger(days)
      || days < RETENTION_DAYS_BOUNDS.min || days > RETENTION_DAYS_BOUNDS.max) {
    throw new Error('Invalid stored retention duration');
  }
  return days;
}

/**
 * ADR-259 D3: how a harness's history store is removed. `file`: the recorded
 * transcript (B-1596); `opencode_cli`: the CLI delete plus tombstone (ADR-241 D11);
 * `blocked`: no proven removal, so policy deletes nothing and counts it.
 * Exhaustive over LLMProvider: a new harness fails compilation until classified.
 */
export type RetentionStoreClass = 'file' | 'opencode_cli' | 'blocked';
export const RETENTION_STORE_COVERAGE = Object.freeze({
  claude: 'file',
  codex: 'file',
  antigravity: 'file',
  kimi: 'file',
  deepseek: 'file',
  glm: 'file',
  qwen: 'file',
  dsh: 'file',
  hermes: 'file',
  opencode: 'opencode_cli',
  // The recorded chat file is removed, `store.db` is not: the row would return.
  cursor: 'blocked',
  // No history store is recorded at all.
  sakana: 'blocked',
} as const) satisfies Record<LLMProvider, RetentionStoreClass>;

/** The store class of `provider`; an unknown provider is `blocked` (never deleted). */
export function retentionStoreClassOf(provider: string | null | undefined): RetentionStoreClass {
  return provider && Object.hasOwn(RETENTION_STORE_COVERAGE, provider)
    ? RETENTION_STORE_COVERAGE[provider as LLMProvider]
    : 'blocked';
}

/**
 * Parses one stored timestamp as `lastActivityMs` always did: SQLite's
 * `YYYY-MM-DD HH:MM:SS` is UTC; an ISO string is read as written.
 * Absent → null; present but unparseable → NaN.
 */
export function parseStoredTimestamp(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

/**
 * F2: the conversation's clock, `max(updated_at, created_at)`. Null (`badDate`)
 * when either stored value is present but unparseable, or neither is present.
 */
export function sessionClockMs(row: { updated_at?: string | null; created_at?: string | null; retentionClosedAt?: string | null }): number | null {
  const values = [parseStoredTimestamp(row.updated_at), parseStoredTimestamp(row.created_at)];
  if (values.some((value) => value !== null && !Number.isFinite(value))) return null;
  const present = values.filter((value): value is number => value !== null);
  if (!present.length) return null;
  if (row.retentionClosedAt != null) {
    const closure = parseStoredTimestamp(row.retentionClosedAt);
    if (closure === null || !Number.isFinite(closure)) return null;
    present.push(closure);
  }
  return Math.max(...present);
}

/** The instant before which a conversation is past `days` of retention. */
export function retentionCutoffMs(nowMs: number, days: number): number {
  return nowMs - days * DAY_MS;
}

/** Times of the admitted transcript file (D2 rule 6). */
export type FileTimes = { mtimeMs: number; ctimeMs: number };

/** F2 rule 6: a file whose `max(mtime, ctime)` is not older than the cutoff counts as new. */
export function isFileOlderThan(times: FileTimes | null | undefined, cutoffMs: number): boolean {
  if (!times || !Number.isFinite(times.mtimeMs) || !Number.isFinite(times.ctimeMs)) return false;
  return Math.max(times.mtimeMs, times.ctimeMs) < cutoffMs;
}

/** Facts the database gives about one conversation (rules 1–5 and the recorded path of rule 6). */
export type RetentionFacts = {
  provider: string | null;
  updated_at?: string | null;
  created_at?: string | null;
  jsonl_path?: string | null;
  starred: boolean;
  busy: boolean;
  scheduled: boolean;
};

export type RetentionSkip = 'badDate' | 'young' | 'starred' | 'busy' | 'scheduled' | 'storeBlocked' | 'noStore';
export type RetentionVerdict = 'eligible' | RetentionSkip;

/**
 * ADR-259 D2 rules 1–5 plus the empty-path half of rule 6 (F5): the only
 * definition of "expired". The file `stat` half of rule 6 is {@link isFileOlderThan},
 * applied just before the delete.
 */
export function retentionVerdict(facts: RetentionFacts, cutoffMs: number): RetentionVerdict {
  const clock = sessionClockMs(facts);
  if (clock === null) return 'badDate';
  if (clock >= cutoffMs) return 'young';
  if (facts.starred) return 'starred';
  if (facts.busy) return 'busy';
  if (facts.scheduled) return 'scheduled';
  const storeClass = retentionStoreClassOf(facts.provider);
  if (storeClass === 'blocked') return 'storeBlocked';
  if (storeClass === 'file' && !(facts.jsonl_path ?? '').trim()) return 'noStore';
  return 'eligible';
}

/** True when `facts` are eligible for policy deletion at `cutoffMs`. */
export function isRetentionEligible(facts: RetentionFacts, cutoffMs: number): boolean {
  return retentionVerdict(facts, cutoffMs) === 'eligible';
}

/** ADR-259 D5: `max(50, ceil(total × max(0.10, 3 / D)))`. */
export function retentionRunCap(total: number, days: number): number {
  return Math.max(50, Math.ceil(total * Math.max(0.1, 3 / days)));
}

/** Why one conversation was left by a policy run (D6); `freshFile` is rule 6's file clock. */
export type RetentionSkipReason = RetentionSkip | 'freshFile' | 'changed' | 'gone';

/** Thrown by a policy re-check to leave one conversation untouched; the run continues. */
export class RetentionSkipError extends Error {
  readonly reason: RetentionSkipReason;

  constructor(reason: RetentionSkipReason) {
    super(`RETENTION_SKIP:${reason}`);
    this.name = 'RetentionSkipError';
    this.reason = reason;
  }
}
