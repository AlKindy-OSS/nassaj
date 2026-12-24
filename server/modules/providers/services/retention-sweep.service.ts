/**
 * ADR-259 — Nassaj-owned conversation retention, the same for every harness.
 *
 * One server sweep deletes conversations past `session_retention_days` through the
 * existing hard delete (sessionsService.deleteSessionByPolicy), never a starred,
 * running or scheduled one, never a harness without a proven store removal. It starts
 * in DRY RUN and deletes nothing until the owner's typed confirmation arms it (D4);
 * an armed run that finds more than the cap deletes nothing (D5). The Claude CLI's
 * own sweeper is pinned out of the way at boot and on every tick (D1).
 *
 * Fail closed: an invalid stored period, a failed star lookup, a corrupt state value
 * or hard delete not ready all delete nothing.
 */
import os from 'node:os';

import {
  appConfigDb, auditLogDb, closedSessionsDb, getConnection, getHardDeleteReadiness, nativeSessionPredicateSql, runSchemaGuardedTick, sessionsDb,
  starredSessionsDb, userDb,
} from '@/modules/database/index.js';
import {
  ENGINE_RETENTION_PIN_DAYS, ETC_MANAGED_SETTINGS_PATH, pinEngineRetention, readEngineRetentionPin,
} from '@/services/isolation/claude-managed-settings.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-259 F7: the existing owner notification channel.
import { notifyRetentionReview } from '@/services/notification-orchestrator.js';
import { AppError } from '@/shared/utils.js';

import { confirmPhraseMatches, retentionRunPhrases } from '../../../../shared/delete-confirm-phrase.js';
import { isHiddenHistoryProvider } from '../../../../shared/retiredProviders.js';
import { listClaudeConfigDirsReadOnly } from '../list/claude/claude-home.js';
import {
  CLOSED_RETENTION_DAYS_KEY, DAY_MS, parseClosedRetentionDays,
  isFileOlderThan, parseRetentionDays, RETENTION_DAYS_KEY, retentionCutoffMs, retentionRunCap, RetentionSkipError,
  retentionVerdict, sessionClockMs, type RetentionFacts, type RetentionVerdict,
} from '../shared/retention-policy.js';

import { readSweepState, writeSweepState, type LastRun, type RetentionSweepState } from './retention-sweep-state.js';
import { isSessionAccessibleByUser } from './session-access.js';
import { findBusySessions } from './session-busy.js';
import { sessionsService, type PolicyDeleteCheck } from './sessions.service.js';

export type HoldReason = 'first_run' | 'retention_lowered' | 'cap_exceeded' | 'policy_invalid';
export type SweepMode = 'dry_run' | 'armed' | 'held';
export type OwnerNotice = { count: number; retentionDays: number; holdReason: HoldReason };

type Deps = {
  now: () => number;
  notifyOwner: (notice: OwnerNotice) => void;
  operatorHome: () => string;
  userClaudeDirs: () => string[];
  etcManagedPath: string;
};

const MIN_TICK_GAP_MS = 23 * 60 * 60 * 1000;
const FIRST_TICK_DELAY_MS = 10 * 60 * 1000;
const TICK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETENTION_MAX_COUNT = 100_000;
const RETENTION_MAX_DAYS = 3650;
const STAR_LOOKUP_CHUNK = 500;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Sends the F7 notice to every active owner of this node. */
function notifyOwners(notice: OwnerNotice): void {
  auditLogDb.record('retention_review_due');
  for (const userId of userDb.listActiveOwnerIds()) notifyRetentionReview({ userId, ...notice });
}

const defaults: Deps = {
  now: Date.now,
  notifyOwner: notifyOwners,
  operatorHome: os.homedir,
  userClaudeDirs: listClaudeConfigDirsReadOnly,
  etcManagedPath: ETC_MANAGED_SETTINGS_PATH,
};
let deps: Deps = { ...defaults };

/** Replaces dependencies (tests); unspecified ones keep their current value. */
export function configureRetentionSweep(overrides: Partial<Deps>): void {
  deps = { ...deps, ...overrides };
}

// ---------------------------------------------------------------- engine pin (D1)

function userClaudeDirs(): string[] {
  try {
    return deps.userClaudeDirs();
  } catch {
    return [];
  }
}

/** Pins the engine sweeper (D1) and audits each restored file. Never throws. */
export function pinEngineRetentionNow(): ReturnType<typeof pinEngineRetention> {
  try {
    const result = pinEngineRetention({ operatorHome: deps.operatorHome(), userClaudeDirs: userClaudeDirs() });
    for (const change of result.changes) {
      auditLogDb.record('engine_retention_pin_restored', { metadata: {
        fileClass: change.fileClass, oldValue: typeof change.oldValue === 'number' ? change.oldValue : null,
        newValue: ENGINE_RETENTION_PIN_DAYS,
      } });
    }
    return result;
  } catch (error) {
    console.error('[retention-sweep] engine pin failed', { error: error instanceof Error ? error.message : String(error) });
    return { sourceOk: false, changes: [], failures: 1 };
  }
}

/** D1: called by server/index.js before the first provider spawn. Never throws. */
export function pinEngineRetentionAtBoot(): void {
  pinEngineRetentionNow();
}

function readPinStatus() {
  return readEngineRetentionPin({ operatorHome: deps.operatorHome(), userClaudeDirs: userClaudeDirs(), etcPath: deps.etcManagedPath });
}

// ---------------------------------------------------------------- policy and state

/** Null inherits the general policy. Invalid values throw. */
function closedDays(): number | null {
  return parseClosedRetentionDays(appConfigDb.getStrict(CLOSED_RETENTION_DAYS_KEY));
}

function closureOf(sessionId: string): string | null {
  const marker = closedSessionsDb.getClosedSession(sessionId);
  return marker ? marker.closedAt ?? '' : null;
}

/** Invalid or unreadable durations hold all deletion. */
function readDaysOrNull(): number | null {
  try {
    closedDays(); // Invalid overrides must hold the entire sweep.
    return parseRetentionDays(appConfigDb.getStrict(RETENTION_DAYS_KEY));
  } catch {
    return null;
  }
}

/** Applies `change` to the CURRENT stored state (never a stale copy) and persists it. */
function updateState(change: (state: RetentionSweepState) => RetentionSweepState): RetentionSweepState {
  const next = change(readSweepState().state);
  writeSweepState(next);
  return next;
}

/** D4/D5: what the stored state means at `days`. */
function modeOf(state: RetentionSweepState, corrupt: boolean, days: number): { mode: SweepMode; holdReason: HoldReason | null } {
  if (corrupt || state.armedForDays === null) {
    return { mode: 'dry_run', holdReason: !corrupt && state.disarmReason === 'retention_lowered' ? 'retention_lowered' : 'first_run' };
  }
  if (state.armedForDays > days || (state.armedClosedDays ?? null) !== closedDays()) return { mode: 'dry_run', holdReason: 'retention_lowered' };
  if (state.lastRun?.outcome === 'held_cap') return { mode: 'held', holdReason: 'cap_exceeded' };
  return { mode: 'armed', holdReason: null };
}

/** D4: a shortened period returns the sweep to dry run, persisted so raising it again does not re-arm. */
function disarmIfLowered(days: number | null, userId: number | null): void {
  const { state, corrupt } = readSweepState();
  if (corrupt || state.armedForDays === null || (days !== null && state.armedForDays <= days
      && (state.armedClosedDays ?? null) === closedDays())) return;
  writeSweepState({ ...state, armedClosedDays: null, armedForDays: null, armedBy: null, armedAt: null, disarmReason: 'retention_lowered' });
  auditLogDb.record('retention_sweep_disarmed', {
    userId, metadata: { reason: 'retention_lowered', fromDays: state.armedForDays, toDays: days },
  });
}

/** Storage settings saved new retention days (D4): shortening re-arms the dry-run gate. */
export function onRetentionDaysSaved(days: number | null, userId: number | null): void {
  disarmIfLowered(days, userId);
}

// ---------------------------------------------------------------- the eligible set (D2)

type CandidateRow = {
  session_id: string; provider: string | null; updated_at: string | null; created_at: string | null;
  closed_at: string | null; jsonl_path: string | null; scheduled: number; listed: number;
};
type EligibleRow = { sessionId: string; provider: string; jsonlPath: string | null; clock: number; closedAt: string | null; cutoffMs: number; days: number };

export type RetentionPreview = {
  /** N: conversations a run at this cutoff would delete (rules 1–5 and the recorded path). */
  total: number;
  /** All indexed conversations (the cap's base). */
  indexed: number;
  byProvider: Record<string, number>;
  skipped: { starred: number; busy: number; scheduled: number; badDate: number; storeBlocked: number; noStore: number };
  storeBlockedByProvider: Record<string, number>;
  noStoreByProvider: Record<string, number>;
  notListedByProvider: Record<string, number>;
  computedAt: string;
};

class StarLookupError extends Error {
  constructor() {
    super('RETENTION_STAR_LOOKUP_FAILED');
    this.name = 'StarLookupError';
  }
}

function loadCandidates(): CandidateRow[] {
  return getConnection().prepare(`SELECT s.session_id, s.provider, s.updated_at, s.created_at, s.jsonl_path,
      CASE WHEN c.session_id IS NOT NULL THEN COALESCE(c.closed_at, '') END AS closed_at,
      EXISTS (SELECT 1 FROM scheduled_messages m WHERE m.session_id = s.session_id AND m.status IN ('pending', 'running'))
        AS scheduled,
      (EXISTS (SELECT 1 FROM projects p WHERE p.project_path = s.project_path)
        AND ${nativeSessionPredicateSql('s.session_id')}) AS listed
    FROM sessions s LEFT JOIN closed_sessions c ON c.session_id = s.session_id`).all() as CandidateRow[];
}

/** Ids among `ids` any member stars; a failed lookup stops the whole run (D6). */
function starredAmong(ids: readonly string[]): Set<string> {
  const starred = new Set<string>();
  try {
    for (let i = 0; i < ids.length; i += STAR_LOOKUP_CHUNK) {
      for (const id of starredSessionsDb.getSessionIdsStarredByAnyUser(ids.slice(i, i + STAR_LOOKUP_CHUNK))) starred.add(id);
    }
  } catch {
    throw new StarLookupError();
  }
  return starred;
}

function emptyPreview(indexed: number, nowMs: number): RetentionPreview {
  return {
    total: 0, indexed, byProvider: {}, storeBlockedByProvider: {}, noStoreByProvider: {}, notListedByProvider: {},
    skipped: { starred: 0, busy: 0, scheduled: 0, badDate: 0, storeBlocked: 0, noStore: 0 },
    computedAt: new Date(nowMs).toISOString(),
  };
}

const bump = (counts: Record<string, number>, key: string) => { counts[key] = (counts[key] ?? 0) + 1; };

/** Counts one old conversation's verdict into the preview. */
function tally(preview: RetentionPreview, row: CandidateRow, verdict: RetentionVerdict): void {
  const provider = row.provider ?? 'unknown';
  if (verdict === 'young') return;
  if (verdict !== 'eligible') {
    preview.skipped[verdict] += 1;
    if (verdict === 'storeBlocked') bump(preview.storeBlockedByProvider, provider);
    if (verdict === 'noStore') bump(preview.noStoreByProvider, provider);
    return;
  }
  preview.total += 1;
  bump(preview.byProvider, provider);
  // F4: rows no session list shows the owner (no project row, not native (B-29), or a hidden harness's history).
  if (!row.listed || isHiddenHistoryProvider(row.provider)) bump(preview.notListedByProvider, provider);
}

/** The eligible set at `cutoffMs` (database rules only) and its counts, oldest first. */
function computeSweepSet(cutoffMs: number, nowMs: number, days: number): { preview: RetentionPreview; eligible: EligibleRow[] } {
  const override = closedDays();
  const rows = loadCandidates().map((row) => {
    const custom = override !== null && row.closed_at !== null;
    const effective = custom ? override : days;
    return { ...row, retentionClosedAt: custom ? row.closed_at : null, days: effective,
      cutoffMs: cutoffMs + (days - effective) * DAY_MS };
  });
  const old = rows.filter((row) => {
    const clock = sessionClockMs(row);
    return clock === null || clock < row.cutoffMs;
  });
  const ids = old.map((row) => row.session_id);
  const starred = starredAmong(ids);
  const busy = new Set(findBusySessions(ids));
  const preview = emptyPreview(rows.length, nowMs);
  const eligible: EligibleRow[] = [];
  for (const row of old) {
    const verdict = retentionVerdict({
      ...row, starred: starred.has(row.session_id), busy: busy.has(row.session_id), scheduled: row.scheduled === 1,
    }, row.cutoffMs);
    tally(preview, row, verdict);
    if (verdict === 'eligible') {
      eligible.push({ sessionId: row.session_id, provider: row.provider as string, jsonlPath: row.jsonl_path,
        clock: sessionClockMs(row) as number, closedAt: row.closed_at, cutoffMs: row.cutoffMs, days: row.days });
    }
  }
  eligible.sort((a, b) => a.clock - b.clock);
  return { preview, eligible };
}

// ---------------------------------------------------------------- status (D7)

export type RetentionSweepStatus = {
  mode: SweepMode;
  holdReason: HoldReason | null;
  retentionDays: number | null;
  closedRetentionDays: number | null;
  cutoff: string | null;
  preview: RetentionPreview | null;
  cap: number | null;
  lastRun: LastRun | null;
  enginePin: ReturnType<typeof readPinStatus>;
};

/** GET /api/system/retention-sweep: counts only, no ids, titles or paths. */
export function getRetentionSweepStatus(): RetentionSweepStatus {
  const nowMs = deps.now();
  const { state, corrupt } = readSweepState();
  const enginePin = readPinStatus();
  const days = readDaysOrNull();
  if (days === null) {
    return { mode: 'held', holdReason: 'policy_invalid', retentionDays: null, closedRetentionDays: null, cutoff: null, preview: null, cap: null,
      lastRun: state.lastRun, enginePin };
  }
  const cutoffMs = retentionCutoffMs(nowMs, days);
  const { preview } = computeSweepSet(cutoffMs, nowMs, days);
  return {
    ...modeOf(state, corrupt, days), retentionDays: days, closedRetentionDays: closedDays(), cutoff: new Date(cutoffMs).toISOString(), preview,
    cap: retentionRunCap(preview.indexed, days), lastRun: state.lastRun, enginePin,
  };
}

// ---------------------------------------------------------------- one run (D3, D5, D6)

type RunPlan = { days: number; closedDays: number | null; limit: number | null; armedForDays: number; eligible: EligibleRow[] };
type ItemOutcome = { kind: 'deleted' } | { kind: 'skipped'; reason: string } | { kind: 'failed' } | { kind: 'stop'; reason: string };

function newRun(nowMs: number, outcome: LastRun['outcome'], days: number | null, eligible: number): LastRun {
  return {
    at: new Date(nowMs).toISOString(), outcome, retentionDays: days, eligible, deleted: 0, deletedByProvider: {},
    skippedFreshFile: 0, skipped: {}, failed: 0, stopReason: null,
  };
}

/** Records the run as `lastRun` (on the current state) and logs one line of counts. */
function finishRun(run: LastRun): LastRun {
  updateState((state) => ({ ...state, lastRun: run }));
  console.log('[retention-sweep] run', {
    outcome: run.outcome, retentionDays: run.retentionDays, eligible: run.eligible, deleted: run.deleted,
    deletedByProvider: run.deletedByProvider, skippedFreshFile: run.skippedFreshFile, skipped: run.skipped,
    failed: run.failed, stopReason: run.stopReason,
  });
  return run;
}

function hasPendingSchedule(sessionId: string): boolean {
  return Boolean(getConnection().prepare(`SELECT 1 FROM scheduled_messages WHERE session_id = ?
    AND status IN ('pending', 'running') LIMIT 1`).get(sessionId));
}

/** The facts of the stored row now; a failed star lookup stops the run. */
function currentFacts(session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>): RetentionFacts {
  let starred: boolean;
  try {
    starred = starredSessionsDb.isStarredByAnyUser(session.session_id);
  } catch {
    throw new StarLookupError();
  }
  return {
    ...session, starred, busy: findBusySessions([session.session_id]).length > 0, scheduled: hasPendingSchedule(session.session_id),
  };
}

/** D3 `check()`: D2 on the stored row now, plus rule 6 on the admitted file's times. */
function policyCheck(row: EligibleRow, plan: RunPlan): PolicyDeleteCheck {
  return (file) => {
    const { cutoffMs } = row;
    if (stopReasonNow(plan)) throw new RetentionSkipError('changed');
    const closure = closureOf(row.sessionId);
    if (closure !== row.closedAt) throw new RetentionSkipError('changed');
    const session = sessionsDb.getSessionById(row.sessionId);
    if (!session) throw new RetentionSkipError('gone');
    if (session.provider !== row.provider || (session.jsonl_path ?? null) !== (row.jsonlPath ?? null)) {
      throw new RetentionSkipError('changed');
    }
    const verdict = retentionVerdict(currentFacts(session), cutoffMs);
    if (verdict !== 'eligible') throw new RetentionSkipError(verdict);
    if (file !== undefined && !isFileOlderThan(file, cutoffMs)) throw new RetentionSkipError('freshFile');
  };
}

/** D6: whole-run stop conditions, checked before every item. */
function stopReasonNow(plan: RunPlan): string | null {
  if (!getHardDeleteReadiness().ready) return 'deletion_unavailable';
  const days = readDaysOrNull();
  if (days === null) return 'policy_invalid';
  if (days !== plan.days || closedDays() !== plan.closedDays) return 'policy_changed';
  try {
    const { state, corrupt } = readSweepState();
    if (corrupt || state.armedForDays !== plan.armedForDays || (state.armedClosedDays ?? null) !== plan.closedDays) return 'disarmed';
  } catch {
    return 'state_unreadable';
  }
  return null;
}

/** Maps one item's failure to skip, failure or a whole-run stop (D6). */
function classifyItemError(error: unknown, row: EligibleRow): ItemOutcome {
  if (error instanceof RetentionSkipError) return { kind: 'skipped', reason: error.reason };
  if (error instanceof StarLookupError) return { kind: 'stop', reason: 'star_lookup_failed' };
  const code = error instanceof AppError ? error.code : null;
  if (code === 'DELETION_UNAVAILABLE') return { kind: 'stop', reason: 'deletion_unavailable' };
  if (code === 'SESSION_BUSY') return { kind: 'skipped', reason: 'busy' };
  if (code === 'SESSION_NOT_FOUND') return { kind: 'skipped', reason: 'gone' };
  console.error('[retention-sweep] item failed', {
    sessionId: row.sessionId, provider: row.provider, code: code ?? (error instanceof Error ? error.name : 'unknown'),
  });
  return { kind: 'failed' };
}

async function deleteOne(row: EligibleRow, plan: RunPlan): Promise<ItemOutcome> {
  try {
    await sessionsService.deleteSessionByPolicy(row.sessionId, policyCheck(row, plan), { retentionDays: row.days });
    return { kind: 'deleted' };
  } catch (error) {
    return classifyItemError(error, row);
  }
}

function countOutcome(run: LastRun, row: EligibleRow, outcome: ItemOutcome): void {
  if (outcome.kind === 'deleted') {
    run.deleted += 1;
    bump(run.deletedByProvider, row.provider);
  } else if (outcome.kind === 'failed') {
    run.failed += 1;
  } else if (outcome.kind === 'skipped' && outcome.reason === 'freshFile') {
    run.skippedFreshFile += 1;
  } else if (outcome.kind === 'skipped') {
    bump(run.skipped, outcome.reason);
  }
}

const yieldToEventLoop = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** Deletes the plan's conversations one at a time; never retries an item within the run. */
async function executeRun(plan: RunPlan, startedAt: number): Promise<LastRun> {
  const run = newRun(startedAt, 'completed', plan.days, plan.eligible.length);
  for (const row of plan.eligible) {
    if (plan.limit !== null && run.deleted >= plan.limit) break;
    const stop = stopReasonNow(plan);
    const outcome = stop ? { kind: 'stop' as const, reason: stop } : await deleteOne(row, plan);
    if (outcome.kind === 'stop') {
      run.outcome = 'stopped';
      run.stopReason = outcome.reason;
      break;
    }
    countOutcome(run, row, outcome);
    await yieldToEventLoop();
  }
  return finishRun(run);
}

// ---------------------------------------------------------------- lock, notice, tick

let chain: Promise<unknown> = Promise.resolve();

/** D6: one in-process lock serialises ticks and confirm-triggered runs. */
function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const next = chain.then(task, task);
  chain = next.catch(() => undefined);
  return next;
}

/** Resolves once every queued tick or run has finished (tests, shutdown). */
export async function waitForRetentionSweepIdle(): Promise<void> {
  await chain.catch(() => undefined);
}

/** F7: one notice per (hold reason, retention days) while conversations wait for the owner. */
function maybeNotify(count: number, days: number, holdReason: HoldReason): void {
  if (count <= 0) return;
  const key = `${holdReason}:${days}`;
  if (readSweepState().state.notified.includes(key)) return;
  updateState((state) => ({ ...state, notified: [...state.notified, key] }));
  try {
    deps.notifyOwner({ count, retentionDays: days, holdReason });
  } catch (error) {
    console.error('[retention-sweep] owner notice failed', { error: error instanceof Error ? error.name : 'unknown' });
  }
}

/** One scheduled pass: pin, then dry run, cap hold or an armed run. */
async function tickOnce(): Promise<LastRun | null> {
  pinEngineRetentionNow();
  const nowMs = deps.now();
  const lastAt = readSweepState().state.lastRun?.at;
  if (lastAt && nowMs - Date.parse(lastAt) < MIN_TICK_GAP_MS) return null;
  const days = readDaysOrNull();
  if (days === null) return finishRun({ ...newRun(nowMs, 'policy_invalid', null, 0), stopReason: 'policy_invalid' });
  disarmIfLowered(days, null);
  const cutoffMs = retentionCutoffMs(nowMs, days);
  let set: ReturnType<typeof computeSweepSet>;
  try {
    set = computeSweepSet(cutoffMs, nowMs, days);
  } catch (error) {
    const reason = error instanceof StarLookupError ? 'star_lookup_failed' : 'preview_failed';
    return finishRun({ ...newRun(nowMs, 'stopped', days, 0), stopReason: reason });
  }
  const { state, corrupt } = readSweepState();
  const { mode, holdReason } = modeOf(state, corrupt, days);
  if (mode === 'dry_run') {
    maybeNotify(set.preview.total, days, holdReason ?? 'first_run');
    return finishRun({ ...newRun(nowMs, 'dry_run', days, set.preview.total), skipped: { ...set.preview.skipped } });
  }
  if (set.eligible.length > retentionRunCap(set.preview.indexed, days)) {
    maybeNotify(set.eligible.length, days, 'cap_exceeded');
    return finishRun(newRun(nowMs, 'held_cap', days, set.eligible.length));
  }
  return executeRun({ days, closedDays: closedDays(), limit: null, armedForDays: state.armedForDays as number, eligible: set.eligible }, nowMs);
}

/** One sweep tick under the lock (D6). Returns null when the last run is younger than 23 h. */
export function runRetentionSweepTick(): Promise<LastRun | null> {
  return exclusive(tickOnce);
}

// ---------------------------------------------------------------- confirm and disarm (D4)

const badRequest = (code: string, message: string) => new AppError(message, { code, statusCode: 400 });
const conflict = (code: string, message: string) => new AppError(message, { code, statusCode: 409 });

function readInt(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw badRequest('INVALID_RETENTION_RUN', `${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

/** F3: a strict ISO-8601 UTC instant that round-trips and is not later than now − D. */
function readCutoff(value: unknown, nowMs: number, days: number): number {
  const invalid = () => badRequest('INVALID_RETENTION_CUTOFF', 'The cutoff is not a valid instant for this retention period.');
  if (typeof value !== 'string' || !ISO_UTC.test(value)) throw invalid();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) throw invalid();
  if (ms > retentionCutoffMs(nowMs, days)) throw invalid();
  return ms;
}

/** F3: every input is validated before anything is read or changed. */
function readConfirmInput(body: unknown, nowMs: number) {
  const input = (body ?? {}) as { count?: unknown; olderThanDays?: unknown; closedRetentionDays?: unknown; cutoff?: unknown; confirm?: unknown };
  const count = readInt(input.count, 0, RETENTION_MAX_COUNT, 'count');
  const olderThanDays = readInt(input.olderThanDays, 1, RETENTION_MAX_DAYS, 'olderThanDays');
  const cutoffMs = readCutoff(input.cutoff, nowMs, olderThanDays);
  const closedRetentionDays = input.closedRetentionDays == null ? null
    : readInt(input.closedRetentionDays, 1, 365, 'closedRetentionDays');
  return { count, olderThanDays, closedRetentionDays, cutoffMs, confirm: typeof input.confirm === 'string' ? input.confirm : null };
}

type RequestMeta = { ipAddress?: string | null; userAgent?: string | null };

function armSweep(userId: number | null, days: number, preview: RetentionPreview, count: number, request: RequestMeta): void {
  updateState((state) => ({
    ...state, armedClosedDays: closedDays(), armedForDays: days, armedBy: userId, armedAt: new Date(deps.now()).toISOString(), disarmReason: null, notified: [],
  }));
  auditLogDb.record('retention_sweep_armed', {
    userId, ipAddress: request.ipAddress ?? null, userAgent: request.userAgent ?? null,
    metadata: { count, retentionDays: days, closedRetentionDays: closedDays(), byProvider: preview.byProvider },
  });
}

/** Wraps a run so the returned promise never rejects. */
async function safely(task: () => Promise<LastRun | null>): Promise<LastRun | null> {
  try {
    return await task();
  } catch (error) {
    console.error('[retention-sweep] run failed', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/**
 * POST /api/system/retention-sweep/confirm (D4). Validates (400), re-checks the period
 * and the phrase (409), recomputes at the shown cutoff (409 when N grew), then arms the
 * sweep and starts that one run, limited to N deletions at that cutoff (it ignores the
 * cap: this confirmation is what releases a held run).
 */
export function confirmRetentionSweep(userId: number | null, body: unknown, request: RequestMeta = {}) {
  const nowMs = deps.now();
  const input = readConfirmInput(body, nowMs);
  const days = readDaysOrNull();
  if (days === null) throw conflict('RETENTION_POLICY_UNAVAILABLE', 'The stored retention period is invalid. Save it again.');
  if (input.olderThanDays !== days || input.closedRetentionDays !== closedDays()) throw conflict('RETENTION_PREVIEW_CHANGED', 'The retention period changed. Review it again.');
  const phrases = retentionRunPhrases(input.count, input.olderThanDays, input.closedRetentionDays);
  if (!confirmPhraseMatches(input.confirm, phrases.en) && !confirmPhraseMatches(input.confirm, phrases.ar)) {
    throw conflict('DELETE_CONFIRM_MISMATCH', 'The confirmation does not match. Nothing was deleted.');
  }
  const set = computeSweepSet(input.cutoffMs, nowMs, days);
  if (set.preview.total > input.count) {
    throw conflict('RETENTION_PREVIEW_CHANGED', 'More conversations are past retention than you confirmed. Review it again.');
  }
  armSweep(userId, days, set.preview, input.count, request);
  const plan = { days, closedDays: input.closedRetentionDays, limit: input.count, armedForDays: days };
  const run = exclusive(() => safely(() => executeRun({ ...plan, eligible: set.eligible },
    deps.now())));
  return { mode: 'armed' as const, runStarted: true as const, run };
}

/** POST /api/system/retention-sweep/disarm: the stop switch (D4). */
export function disarmRetentionSweep(userId: number | null, request: RequestMeta = {}) {
  updateState((state) => ({ ...state, armedClosedDays: null, armedForDays: null, armedBy: null, armedAt: null, disarmReason: 'owner' }));
  auditLogDb.record('retention_sweep_disarmed', {
    userId, ipAddress: request.ipAddress ?? null, userAgent: request.userAgent ?? null, metadata: { reason: 'owner' },
  });
  return { mode: 'dry_run' as const };
}

// ---------------------------------------------------------------- stars (D8)

/** The same effective clock and period for unstar warnings as for the sweep. */
function expiredStar(row: { updated_at?: string | null; created_at?: string | null }, days: number,
  override: number | null, closure: string | null | undefined) {
  const retentionClosedAt = override === null ? null : closure;
  const clock = sessionClockMs({ ...row, retentionClosedAt });
  const duration = retentionClosedAt != null && override !== null ? override : days;
  if (clock === null || clock >= retentionCutoffMs(deps.now(), duration)) return null;
  return { retentionDays: duration, lastActivity: new Date(clock).toISOString() };
}

/**
 * D8: 409 UNSTAR_WOULD_EXPIRE when removing the caller's star would leave a readable
 * conversation that no one else stars and that is past the period. Silent (no oracle)
 * for a conversation the caller cannot read, and when the stored period is invalid.
 */
export function assertUnstarAllowed(sessionId: string, userId: number, acknowledged: boolean): void {
  if (acknowledged) return;
  const session = sessionsDb.getSessionById(sessionId);
  if (!session || !isSessionAccessibleByUser(sessionId, session.project_path, userId, 'read')) return;
  if (!starredSessionsDb.isStarred(userId, sessionId) || starredSessionsDb.isStarredByOtherUser(sessionId, userId)) return;
  const days = readDaysOrNull();
  const details = days === null ? null : expiredStar(session, days, closedDays(), closureOf(sessionId));
  if (!details) return;
  throw new AppError('This conversation is older than the retention period; without the star automatic cleanup deletes it.', {
    code: 'UNSTAR_WOULD_EXPIRE', statusCode: 409,
    details,
  });
}

/** F6: conversations only `userId` stars that are already past the period (0 when it is invalid). */
export function countStarsThatWouldExpire(userId: number): number {
  const days = readDaysOrNull();
  if (days === null) return 0;
  const override = closedDays();
  return starredSessionsDb.listSessionsStarredOnlyBy(userId).filter((row) => expiredStar(row, days, override, row.closed_at)).length;
}

// ---------------------------------------------------------------- scheduler (D6)

let timers: { first: NodeJS.Timeout; interval: NodeJS.Timeout } | null = null;

function scheduledTick(): Promise<LastRun | null> {
  return safely(runRetentionSweepTick);
}

/** First tick about 10 minutes after boot, then every 24 h; both timers unref'd. Idempotent. */
export function startRetentionSweepScheduler(): void {
  if (timers || process.env.NASSAJ_UPDATE_MODE === 'local-main') return;
  const tick = () => runSchemaGuardedTick('retention-sweep', scheduledTick);
  timers = { first: setTimeout(tick, FIRST_TICK_DELAY_MS), interval: setInterval(tick, TICK_INTERVAL_MS) };
  timers.first.unref();
  timers.interval.unref();
}

/** Stops the scheduler (tests, shutdown). */
export function stopRetentionSweepScheduler(): void {
  if (!timers) return;
  clearTimeout(timers.first);
  clearInterval(timers.interval);
  timers = null;
}
