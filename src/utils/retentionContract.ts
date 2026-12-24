/**
 * ADR-259 — the client's reading of the retention contract (D7 sweep routes, D8 unstar
 * and member removal). Pure parsers over a response status and its parsed JSON body,
 * with no browser or fetch dependency, so the server's contract tests feed the REAL
 * route output into these same functions and any drift fails a test (B-2037).
 *
 * Error bodies come in two shapes: the system and auth routes answer
 * `{ error: string, code, ...details }`, the provider routes the AppError envelope
 * `{ success: false, error: { code, message, ...details } }`. Both are read here.
 */

/** Counts per agent tool (harness id → conversations). Counts only, never ids (D7). */
export type CountsByProvider = Record<string, number>;

export type RetentionSweepMode = 'dry_run' | 'armed' | 'held';
export type RetentionHoldReason = 'first_run' | 'retention_lowered' | 'cap_exceeded' | 'policy_invalid';
export type RetentionRunOutcome = 'dry_run' | 'completed' | 'held_cap' | 'stopped' | 'policy_invalid';
export type RetentionSkipReason = 'starred' | 'busy' | 'scheduled' | 'badDate' | 'storeBlocked' | 'noStore';

export type RetentionPreview = {
  /** N: conversations a run at this cutoff would delete. */
  total: number;
  /** Every indexed conversation (the cap's base, D5). */
  indexed: number;
  byProvider: CountsByProvider;
  skipped: Record<RetentionSkipReason, number>;
  storeBlockedByProvider: CountsByProvider;
  noStoreByProvider: CountsByProvider;
  notListedByProvider: CountsByProvider;
  computedAt: string | null;
};

export type RetentionLastRun = {
  at: string;
  outcome: RetentionRunOutcome;
  retentionDays: number | null;
  /** Conversations the run found eligible (a dry run: what it would have deleted). */
  eligible: number;
  deleted: number;
  deletedByProvider: CountsByProvider;
  skippedFreshFile: number;
  skipped: CountsByProvider;
  failed: number;
  stopReason: string | null;
};

export type EnginePin = {
  expected: number;
  source: number | null;
  managed: number | null;
  userFiles: { total: number; pinned: number };
  etcLink: boolean;
  ok: boolean;
};

/** `GET /api/system/retention-sweep` (D7). */
export type RetentionSweepStatus = {
  mode: RetentionSweepMode;
  holdReason: RetentionHoldReason | null;
  retentionDays: number | null;
  closedRetentionDays?: number | null;
  cutoff: string | null;
  preview: RetentionPreview | null;
  cap: number | null;
  lastRun: RetentionLastRun | null;
  enginePin: EnginePin | null;
};

/** A refusal in either error shape; `details` holds the extra fields the server sent. */
export type ContractRefusal = {
  status: number;
  code: string | null;
  message: string | null;
  details: Record<string, unknown>;
};

const MODES: ReadonlySet<string> = new Set<RetentionSweepMode>(['dry_run', 'armed', 'held']);
const HOLD_REASONS: ReadonlySet<string> = new Set<RetentionHoldReason>([
  'first_run', 'retention_lowered', 'cap_exceeded', 'policy_invalid',
]);
const OUTCOMES: ReadonlySet<string> = new Set<RetentionRunOutcome>([
  'dry_run', 'completed', 'held_cap', 'stopped', 'policy_invalid',
]);
const SKIP_REASONS: readonly RetentionSkipReason[] = ['starred', 'busy', 'scheduled', 'badDate', 'storeBlocked', 'noStore'];
const ENVELOPE_KEYS = new Set(['success', 'error', 'code', 'message', 'details']);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const countOrNull = (value: unknown): number | null => (isCount(value) ? value : null);

/** `{ success: true, data }` or a bare body. */
function unwrap(body: unknown): unknown {
  return isRecord(body) && body.success === true && isRecord(body.data) ? body.data : body;
}

function counts(value: unknown): CountsByProvider | null {
  if (!isRecord(value)) return null;
  const out: CountsByProvider = {};
  for (const [key, count] of Object.entries(value)) {
    if (!isCount(count)) return null;
    out[key] = count;
  }
  return out;
}

function parsePreview(value: unknown): RetentionPreview | null {
  if (!isRecord(value) || !isCount(value.total) || !isCount(value.indexed) || !isRecord(value.skipped)) return null;
  const skipped = {} as Record<RetentionSkipReason, number>;
  for (const reason of SKIP_REASONS) {
    const count = value.skipped[reason];
    if (!isCount(count)) return null;
    skipped[reason] = count;
  }
  const byProvider = counts(value.byProvider);
  const storeBlockedByProvider = counts(value.storeBlockedByProvider);
  const noStoreByProvider = counts(value.noStoreByProvider);
  const notListedByProvider = counts(value.notListedByProvider);
  if (!byProvider || !storeBlockedByProvider || !noStoreByProvider || !notListedByProvider) return null;
  return {
    total: value.total, indexed: value.indexed, byProvider, skipped, storeBlockedByProvider, noStoreByProvider,
    notListedByProvider, computedAt: stringOrNull(value.computedAt),
  };
}

function parseLastRun(value: unknown): RetentionLastRun | null {
  if (!isRecord(value) || typeof value.at !== 'string' || typeof value.outcome !== 'string') return null;
  if (!OUTCOMES.has(value.outcome)) return null;
  if (!isCount(value.eligible) || !isCount(value.deleted) || !isCount(value.skippedFreshFile) || !isCount(value.failed)) {
    return null;
  }
  return {
    at: value.at, outcome: value.outcome as RetentionRunOutcome, retentionDays: countOrNull(value.retentionDays),
    eligible: value.eligible, deleted: value.deleted, deletedByProvider: counts(value.deletedByProvider) ?? {},
    skippedFreshFile: value.skippedFreshFile, skipped: counts(value.skipped) ?? {}, failed: value.failed,
    stopReason: stringOrNull(value.stopReason),
  };
}

function parseEnginePin(value: unknown): EnginePin | null {
  if (!isRecord(value) || typeof value.ok !== 'boolean' || !isCount(value.expected) || !isRecord(value.userFiles)) return null;
  const { total, pinned } = value.userFiles;
  if (!isCount(total) || !isCount(pinned)) return null;
  return {
    expected: value.expected, source: countOrNull(value.source), managed: countOrNull(value.managed),
    userFiles: { total, pinned }, etcLink: value.etcLink === true, ok: value.ok,
  };
}

/**
 * Reads `GET /api/system/retention-sweep`. Null when the body is not the D7 shape: a
 * present-but-malformed `preview`, `lastRun` or `enginePin` is a contract break, not
 * a value to guess at.
 */
export function parseRetentionSweepStatus(body: unknown): RetentionSweepStatus | null {
  const data = unwrap(body);
  if (!isRecord(data) || typeof data.mode !== 'string' || !MODES.has(data.mode)) return null;
  const closedDays = data.closedRetentionDays;
  if (closedDays != null && (typeof closedDays !== 'number' || !Number.isInteger(closedDays)
      || closedDays < 1 || closedDays > 365)) return null;
  const holdReason = data.holdReason === null ? null : stringOrNull(data.holdReason);
  if (holdReason !== null && !HOLD_REASONS.has(holdReason)) return null;
  const preview = data.preview === null ? null : parsePreview(data.preview);
  const lastRun = data.lastRun === null ? null : parseLastRun(data.lastRun);
  const enginePin = data.enginePin === null ? null : parseEnginePin(data.enginePin);
  if ((data.preview !== null && !preview) || (data.lastRun !== null && !lastRun) || (data.enginePin !== null && !enginePin)) {
    return null;
  }
  return {
    mode: data.mode as RetentionSweepMode, holdReason: holdReason as RetentionHoldReason | null,
    ...(closedDays == null ? {} : { closedRetentionDays: closedDays }),
    retentionDays: countOrNull(data.retentionDays), cutoff: stringOrNull(data.cutoff), preview,
    cap: countOrNull(data.cap), lastRun, enginePin,
  };
}

/** Reads the 202 of `POST …/retention-sweep/confirm`; null when it is not `{ mode, runStarted: true }`. */
export function parseSweepConfirmAccepted(body: unknown): { mode: RetentionSweepMode; runStarted: true } | null {
  const data = unwrap(body);
  if (!isRecord(data) || typeof data.mode !== 'string' || !MODES.has(data.mode) || data.runStarted !== true) return null;
  return { mode: data.mode as RetentionSweepMode, runStarted: true };
}

/** Reads the 200 of `POST …/retention-sweep/disarm`; null unless it reports dry run. */
export function parseSweepDisarmed(body: unknown): { mode: 'dry_run' } | null {
  const data = unwrap(body);
  return isRecord(data) && data.mode === 'dry_run' ? { mode: 'dry_run' } : null;
}

/** Reads a refusal in either shape: `{ error, code, ...details }` or `{ error: { code, message, ...details } }`. */
export function readContractRefusal(status: number, body: unknown): ContractRefusal {
  if (!isRecord(body)) return { status, code: null, message: null, details: {} };
  const nested = isRecord(body.error) ? body.error : null;
  const source = nested ?? body;
  const details: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!ENVELOPE_KEYS.has(key)) details[key] = value;
  }
  const message = nested ? nested.message : body.error ?? body.message;
  return { status, code: stringOrNull(source.code), message: stringOrNull(message), details };
}

/** D8: the details of a 409 UNSTAR_WOULD_EXPIRE; null for any other answer. */
export function parseUnstarWarning(status: number, body: unknown): { retentionDays: number | null; lastActivity: string | null } | null {
  if (status !== 409) return null;
  const refusal = readContractRefusal(status, body);
  if (refusal.code !== 'UNSTAR_WOULD_EXPIRE') return null;
  return { retentionDays: countOrNull(refusal.details.retentionDays), lastActivity: stringOrNull(refusal.details.lastActivity) };
}

/** The star state a successful `POST /api/sessions/star` reports; null when the body has none. */
export function parseStarResult(body: unknown): boolean | null {
  const data = unwrap(body);
  return isRecord(data) && typeof data.starred === 'boolean' ? data.starred : null;
}

/** D8 (F6): `GET /api/auth/users/:id/removal-preview` → the count; null when unreadable. */
export function parseRemovalPreview(body: unknown): number | null {
  const data = unwrap(body);
  return isRecord(data) ? countOrNull(data.keptOnlyByStar) : null;
}

/** D8 (F6): the count of a 409 MEMBER_STARS_WOULD_EXPIRE; null for any other answer. */
export function parseMemberRemovalRefusal(status: number, body: unknown): number | null {
  if (status !== 409) return null;
  const refusal = readContractRefusal(status, body);
  return refusal.code === 'MEMBER_STARS_WOULD_EXPIRE' ? countOrNull(refusal.details.keptOnlyByStar) : null;
}
