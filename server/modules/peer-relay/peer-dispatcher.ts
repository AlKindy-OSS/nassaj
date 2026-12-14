/**
 * ADR-219 S1 — the single relay dispatcher.
 *
 * Claims `queued` rows (and `deferred_quota` rows whose retry time passed), one
 * per target session and at most three at a time, and delivers each by a RESUME
 * TURN when the target has no live run, under the target owner's profile (T-2212:
 * for another member's row too; computed ONCE per delivery and used for the quota
 * gate, both cost reads and the turn) and the mode read ONCE at the gate (qa ح-2),
 * with a USD cap, a wall-clock cap and the scheduling tools disallowed. The sender
 * must still be able to write the target at delivery (`unwritable_at_delivery`).
 *
 * HUMAN WINS (qa م-2): liveness is re-checked right before the claim, after
 * every async check; a turn refused as `session_busy` is requeued without
 * spending an attempt. A row the gate leaves unclaimed (busy, not steerable,
 * harness unreachable) is not due again for BUSY_RETRY_MS, so other targets are
 * reached (qa M1). A closed target parks its rows until reopened and a human turn
 * there (qa M3).
 *
 * P2 LIVE STEER (T-2208): a row whose target is mid-turn on a steerable run is
 * claimed (`delivery_path = steer`) and admitted into that run in one synchronous
 * step after the last await (peer-steer.ts). It never blocks the pass and stays
 * `delivering` (one per target) until the run's message loop is over; then the
 * transcript proof alone decides: proven ⇒ ledger + delivered (charged 0: the
 * host run pays its own turn, qa L7); taken but unproven ⇒ back to `queued` (an
 * attempt spent); never read ⇒ back to `queued` with no attempt spent. A steer row
 * this process is not settling is repaired like a boot row on every pass.
 * NASSAJ_PEER_RELAY_STEER=0 restores S1.
 *
 * EXACTLY-ONCE (م-8): the row's CSPRNG ref rides in the wrapper's opening tag.
 * The claim records the transcript size; after the turn only the bytes appended
 * since then are scanned for the one proof row shape (qa م-7): proven ⇒ ledger
 * (kind `peer`) then `delivered`; unproven ⇒ back to `queued`. On boot, before
 * any claim, a `delivering` row is repaired from the ledger or the proof — never
 * re-run — or returned to `queued`.
 *
 * DRAIN / KILL SWITCH: paused (drain) or disabled (NASSAJ_PEER_RELAY_DELIVERY=0)
 * ⇒ nothing is claimed; `refuse` stays on every spawn regardless.
 */

import {
  PEER_PARKED_CAUSE, PEER_PARKED_CLOSED_CAUSE, PEER_PARKED_UNTIL, type PeerDeliveryPath, type PeerMessageRow,
} from '@/modules/database/index.js';

import { chargeFromTotals, modeCategory, PEER_QUOTA_DEFER_PERCENT } from './peer-policy.js';
import { createPeerDeliveryTurn, peerRunUserId, type PeerDeliveryTurn, type PeerTurnResult } from './peer-run.js';
import {
  admitPeerSteer, rowMaySteer, runAcceptsRow, steerBaseline, type PeerSteerSettlement, type PeerSteerTarget,
} from './peer-steer.js';
import { peerTurnMaxMs } from './peer-turn-runner.js';
import { buildPeerWrapper, isPeerDeliveryProof, type PeerFrame } from './peer-wire.js';

const TICK_MS = 5000;
const BATCH = 3;
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 60 * 1000;
const BUSY_RETRY_MS = 15 * 1000;
const QUOTA_RETRY_MS = 15 * 60 * 1000;
/** A steered row the run never read: requeued at once, no attempt spent. */
const STEER_NOT_TAKEN = 'steer_not_taken';
/** Without a recorded offset (a legacy row), only this tail is scanned. */
const UNKNOWN_OFFSET_TAIL_BYTES = 256 * 1024;

/** Delivery is on unless NASSAJ_PEER_RELAY_DELIVERY=0 (qa م-9); refuse is never affected. */
export function isPeerDeliveryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NASSAJ_PEER_RELAY_DELIVERY !== '0';
}

export type PeerTurnOutcome = { started: boolean; code: string | null; permanent: boolean };

type RowState = PeerMessageRow['state'];
type Transition = (id: string, from: RowState, to: RowState, change: {
  cause?: string | null; nextAttemptAt?: number | null; costUsd?: number | null; nowMs: number; refundAttempt?: boolean;
}) => boolean;

export type PeerDispatcherDependencies = {
  now: () => number;
  enabled: () => boolean;
  listDeliverable: (nowMs: number, limit: number) => PeerMessageRow[];
  listDelivering: () => PeerMessageRow[];
  claim: (id: string, nowMs: number, proofScanOffset: number | null, path: PeerDeliveryPath) => boolean;
  transition: Transition;
  /** Not due again before `nextAttemptAt`; state, cause and attempts unchanged (qa M1). */
  defer: (id: string, nextAttemptAt: number, nowMs: number) => boolean;
  /** The row's sender can still write its target session (T-2212's one admission rule, re-checked). */
  senderCanWrite: (row: PeerMessageRow) => boolean;
  /** The target session is closed (qa M3): its rows park until reopened and a human turn. Absent ⇒ never. */
  isSessionClosed?: (sessionId: string) => boolean;
  getRow: (id: string) => PeerMessageRow | undefined;
  isSessionRunLive: (sessionId: string) => boolean;
  /** P2 live steer is on (NASSAJ_PEER_RELAY_STEER). Absent ⇒ off (S1). */
  steerEnabled?: () => boolean;
  /** The target's live steerable run, or null. Absent ⇒ no steer (S1). */
  findSteerTarget?: (sessionId: string) => PeerSteerTarget | null;
  /** A human stopped a turn of this session and has not written there since: deliver nothing to it. */
  isParked?: (sessionId: string) => boolean;
  /** Wall-clock backstop of a steered row, from admission (default: the resume turn's cap). */
  steerMaxTurnMs?: () => number;
  /** True when the harness binary a resume turn would run can be launched (T-2188: any version). */
  harnessReachable: () => Promise<boolean>;
  /** Highest usage percent on the run user's own CLAUDE_CONFIG_DIR; null when unknown. */
  quotaPercent: (userId: number) => Promise<number | null>;
  /** The target's recorded effective mode for its owner, read once per delivery (null = unknown). */
  sessionMode: (sessionId: string, ownerUserId: number | null) => string | null;
  senderName: (sessionId: string) => string;
  transcriptPath: (sessionId: string) => string | null;
  transcriptSize: (jsonlPath: string) => number | null;
  hasProof: (jsonlPath: string, fromOffset: number, isProof: (row: unknown) => boolean) => boolean;
  ledgerHas: (sessionId: string, peerMessageId: string) => boolean;
  ledgerCommit: (sessionId: string, row: PeerMessageRow) => void;
  costBaseline: (sessionId: string) => number | null;
  /** The cost ledger's measured session total (fallback when the total delta is unusable). */
  ledgerCostUsd: (sessionId: string, userId: number) => Promise<number | null>;
  runTurn: (row: PeerMessageRow, turn: PeerDeliveryTurn, permissionMode: string, runUserId: number | null) => Promise<PeerTurnOutcome>;
  publish: (row: PeerMessageRow) => void;
  log: (level: 'info' | 'warn' | 'error', msg: string, meta: Record<string, unknown>) => void;
  /** The sending member's display name for another member's frame (T-2212). */
  memberName: (userId: number) => string;
  /** Run at the start of every pass (parked-row expiry, qa L5). */
  sweep?: (nowMs: number) => void;
  /** Run once at start: retires the holds T-2212 left without a decider. */
  retireHolds?: () => number;
};

function isProven(deps: PeerDispatcherDependencies, row: PeerMessageRow): boolean {
  const jsonlPath = deps.transcriptPath(row.to_session_id);
  if (!jsonlPath) return false;
  const size = deps.transcriptSize(jsonlPath) ?? 0;
  const from = row.proof_scan_offset ?? Math.max(0, size - UNKNOWN_OFFSET_TAIL_BYTES);
  try {
    return deps.hasProof(jsonlPath, from, (line) => isPeerDeliveryProof(line, row.ref_token));
  } catch {
    return false;
  }
}

/** Repairs one row left `delivering`; returns its new state (parked when a member stopped the target). */
function repairRow(deps: PeerDispatcherDependencies, row: PeerMessageRow): RowState {
  const nowMs = deps.now();
  if (deps.ledgerHas(row.to_session_id, row.id)) {
    deps.transition(row.id, 'delivering', 'delivered', { cause: row.cause ?? 'repaired', nowMs });
    return 'delivered';
  }
  if (isProven(deps, row)) {
    deps.ledgerCommit(row.to_session_id, row);
    deps.transition(row.id, 'delivering', 'delivered', { cause: 'repaired', nowMs });
    return 'delivered';
  }
  const parked = deps.isParked?.(row.to_session_id) === true;
  deps.transition(row.id, 'delivering', 'queued', parked
    ? { cause: PEER_PARKED_CAUSE, nextAttemptAt: PEER_PARKED_UNTIL, nowMs }
    : { cause: 'repaired_requeue', nowMs });
  return 'queued';
}

function publishById(deps: PeerDispatcherDependencies, id: string): void {
  const row = deps.getRow(id);
  if (row) deps.publish(row);
}

function end(deps: PeerDispatcherDependencies, row: PeerMessageRow, to: RowState, cause: string,
  nextAttemptAt: number | null = null): void {
  if (deps.transition(row.id, row.state, to, { cause, nextAttemptAt, nowMs: deps.now() })) publishById(deps, row.id);
}

/** Leaves the row waiting, not due for BUSY_RETRY_MS (qa M1: a busy target never starves the others). */
function wait(deps: PeerDispatcherDependencies, row: PeerMessageRow): { go: false } {
  const nowMs = deps.now();
  deps.defer(row.id, nowMs + BUSY_RETRY_MS, nowMs);
  return { go: false };
}

type GateVerdict = { go: false } | { go: true; mode: string; jsonlPath: string; path: PeerDeliveryPath };

/** Idle target ⇒ a resume turn; live ⇒ live steer when allowed for this row and run, else wait (null). */
function pathFor(deps: PeerDispatcherDependencies, row: PeerMessageRow): PeerDeliveryPath | null {
  if (!deps.isSessionRunLive(row.to_session_id)) return 'resume';
  const steerable = deps.steerEnabled?.() === true && rowMaySteer(row) && Boolean(deps.findSteerTarget?.(row.to_session_id));
  return steerable ? 'steer' : null;
}

/** The target's own state, before any path: closed ⇒ parked (qa M3); stopped ⇒ parked; else the path or null. */
function targetPath(deps: PeerDispatcherDependencies, row: PeerMessageRow): PeerDeliveryPath | null {
  if (deps.isSessionClosed?.(row.to_session_id)) {
    end(deps, row, 'queued', PEER_PARKED_CLOSED_CAUSE, PEER_PARKED_UNTIL);
    return null;
  }
  if (deps.isParked?.(row.to_session_id)) {
    end(deps, row, 'queued', PEER_PARKED_CAUSE, PEER_PARKED_UNTIL);
    return null;
  }
  const path = pathFor(deps, row);
  if (!path) wait(deps, row);
  return path;
}

/** The member who started the target's running turn (the one a steered row's spend lands on), or null. */
function steerStarter(deps: PeerDispatcherDependencies, row: PeerMessageRow): number | null {
  return deps.findSteerTarget?.(row.to_session_id)?.steer.starterUserId ?? null;
}

/**
 * Pre-claim gates. A closed or stopped target parks the row; a live target that
 * cannot be steered, or an unreachable harness for a resume turn, leaves it waiting
 * (not due for BUSY_RETRY_MS); no transcript fails it (no proof possible); the
 * harness version is never a gate (T-2188); a sender who can no longer write the
 * target refuses it; a target mode no longer in the sender's category refuses it
 * (ح-2); ≥ 90 % quota defers it; no recorded mode refuses it (mode_unknown). The mode
 * returned — the target's recorded effective mode, never the transcript — is the ONE
 * the turn runs under.
 */
async function gate(deps: PeerDispatcherDependencies, row: PeerMessageRow,
  runUserId: number | null): Promise<GateVerdict> {
  const path = targetPath(deps, row);
  if (!path) return { go: false };
  const jsonlPath = deps.transcriptPath(row.to_session_id);
  // A live run may not have its transcript recorded yet: wait; an idle target never will.
  if (!jsonlPath && path === 'steer') return wait(deps, row);
  if (!jsonlPath) { end(deps, row, 'failed', 'no_transcript'); return { go: false }; }
  if (path === 'resume' && !(await deps.harnessReachable().catch(() => false))) return wait(deps, row);
  if (!deps.senderCanWrite(row)) { end(deps, row, 'refused', 'unwritable_at_delivery'); return { go: false }; }
  const mode = deps.sessionMode(row.to_session_id, row.to_user_id);
  if (mode === null) { end(deps, row, 'refused', 'mode_unknown'); return { go: false }; }
  if (modeCategory(mode) !== row.from_mode) { end(deps, row, 'refused', 'mode_mismatch_at_delivery'); return { go: false }; }
  // qa P1: a steered row spends the running turn's starter's quota, a resume turn the run user's.
  const payer = path === 'steer' ? steerStarter(deps, row) ?? runUserId : runUserId;
  const percent = payer === null ? null : await deps.quotaPercent(payer).catch(() => null);
  if (percent !== null && percent >= PEER_QUOTA_DEFER_PERCENT) {
    end(deps, row, 'deferred_quota', 'deferred_quota', deps.now() + QUOTA_RETRY_MS);
    return { go: false };
  }
  return { go: true, mode, jsonlPath, path };
}

/** The run user (the target owner, computed once per delivery) and both cost baselines taken before the turn. */
type Costs = { runUserId: number | null; baseline: number | null; ledgerBefore: number | null };

/** The charge of a proven turn: total delta, else the cost ledger's delta; clamped ≥ 0. */
async function measureCharge(deps: PeerDispatcherDependencies, row: PeerMessageRow, results: PeerTurnResult[],
  costs: Costs): Promise<number | null> {
  const last = results.length > 0 ? results[results.length - 1]!.totalCostUsd : null;
  const fromTotals = chargeFromTotals(last, costs.baseline);
  if (fromTotals !== null) return fromTotals;
  if (costs.ledgerBefore === null || costs.runUserId === null) return null;
  const after = await deps.ledgerCostUsd(row.to_session_id, costs.runUserId).catch(() => null);
  return after === null ? null : Math.max(0, after - costs.ledgerBefore);
}

/** An outcome that spends no attempt: a human held the session, or the run never read the row. */
const isRefunded = (outcome: PeerTurnOutcome) => outcome.code === 'session_busy' || outcome.code === STEER_NOT_TAKEN;

/**
 * Back to the queue. After a human Stop on the target the row is parked until the
 * next human message there (owner 2026-12-14); otherwise a busy target retries
 * soon, an unread steer at once, a steered row once its run is gone, a resume turn
 * after the back-off.
 */
function requeue(deps: PeerDispatcherDependencies, claimed: PeerMessageRow, outcome: PeerTurnOutcome, nowMs: number): void {
  const refundAttempt = isRefunded(outcome);
  if (deps.isParked?.(claimed.to_session_id)) {
    deps.transition(claimed.id, 'delivering', 'queued', { cause: PEER_PARKED_CAUSE, nextAttemptAt: PEER_PARKED_UNTIL,
      nowMs, refundAttempt });
    return;
  }
  const nextAttemptAt = outcome.code === 'session_busy' ? nowMs + BUSY_RETRY_MS
    : refundAttempt || claimed.delivery_path === 'steer' ? null : nowMs + RETRY_BACKOFF_MS;
  const cause = outcome.code ?? (outcome.started ? 'no_delivery_proof' : 'not_started');
  deps.transition(claimed.id, 'delivering', 'queued', { cause, nextAttemptAt, nowMs, refundAttempt });
}

async function settle(deps: PeerDispatcherDependencies, claimed: PeerMessageRow, outcome: PeerTurnOutcome,
  results: PeerTurnResult[], costs: Costs): Promise<void> {
  const nowMs = deps.now();
  if (isProven(deps, claimed)) {
    deps.ledgerCommit(claimed.to_session_id, claimed);
    // qa L7: a steered row started no turn of its own; the host run's spend is that run's.
    const costUsd = claimed.delivery_path === 'steer' ? 0 : await measureCharge(deps, claimed, results, costs);
    const budgetStop = results.some((r) => r.subtype === 'error_max_budget_usd');
    deps.transition(claimed.id, 'delivering', 'delivered', { cause: budgetStop ? 'budget_stop' : outcome.code, costUsd, nowMs });
  } else if (!isRefunded(outcome) && (outcome.permanent || claimed.attempts >= MAX_ATTEMPTS)) {
    deps.transition(claimed.id, 'delivering', 'failed', { cause: outcome.code ?? 'no_delivery_proof', nowMs });
  } else {
    requeue(deps, claimed, outcome, nowMs);
  }
  publishById(deps, claimed.id);
}

async function runClaimed(deps: PeerDispatcherDependencies, claimed: PeerMessageRow, wrapped: string, mode: string,
  costs: Costs): Promise<void> {
  const results: PeerTurnResult[] = [];
  const turn = createPeerDeliveryTurn({ peerMessageId: claimed.id, chainId: claimed.chain_id, hop: claimed.hop,
    ref: claimed.ref_token, fromMode: claimed.from_mode, wrapped, onResult: (result) => results.push(result) });
  let outcome: PeerTurnOutcome;
  try {
    outcome = await deps.runTurn(claimed, turn, mode, costs.runUserId);
  } catch (error) {
    outcome = { started: turn.consumed, code: 'turn_threw', permanent: false };
    deps.log('error', 'peer relay turn threw', { id: claimed.id, error: error instanceof Error ? error.message : String(error) });
  }
  await settle(deps, claimed, outcome, results, costs);
}

/** The outcome a steer settlement maps to (the same settle as a resume turn). */
function steerOutcome(settled: PeerSteerSettlement): PeerTurnOutcome {
  if (!settled.taken) return { started: false, code: STEER_NOT_TAKEN, permanent: false };
  return { started: true, code: settled.stop, permanent: false };
}

/**
 * P2 live steer: claim and admit in ONE synchronous step after the last await
 * (the kill switch and drain are re-read here). A run that no longer takes the
 * row, or with no USD baseline, leaves it waiting; an admitted row settles off
 * the pass, through `steering` (the ids this process is settling).
 */
function steerRow(deps: PeerDispatcherDependencies, steering: Set<string>, input: SteerInput): void {
  const { row, jsonlPath, costs } = input;
  if (!deps.enabled()) return;
  const target = deps.findSteerTarget?.(row.to_session_id) ?? null;
  if (!target || !runAcceptsRow(target, row) || deps.isParked?.(row.to_session_id)) { wait(deps, row); return; }
  const baselineUsd = steerBaseline(target, costs.baseline);
  if (baselineUsd === null) { wait(deps, row); return; }
  // qa I1: the frame speaks to the turn's starter, so "same owner" only when the sender started it.
  const wrapped = wrapperFor(deps, row, 'steer', target.steer.starterUserId);
  if (!wrapped) { end(deps, row, 'failed', 'invalid_attributes'); return; }
  if (!deps.claim(row.id, deps.now(), deps.transcriptSize(jsonlPath), 'steer')) return;
  const claimed = deps.getRow(row.id) as PeerMessageRow;
  const maxTurnMs = deps.steerMaxTurnMs?.() ?? peerTurnMaxMs();
  const settled = admitPeerSteer(target, { row: claimed, wrapped, baselineUsd, maxTurnMs });
  if (!settled) {
    deps.transition(row.id, 'delivering', 'queued', { cause: STEER_NOT_TAKEN, nowMs: deps.now(), refundAttempt: true });
    return;
  }
  steering.add(row.id);
  deps.publish(claimed);
  void settled.then((s) => settle(deps, claimed, steerOutcome(s), s.results, { ...costs, baseline: s.baselineUsd }))
    .catch((error: unknown) => {
      deps.log('error', 'peer relay steer settle failed', { id: row.id, error: error instanceof Error ? error.message : String(error) });
    }).finally(() => { steering.delete(row.id); });
}

type SteerInput = { row: PeerMessageRow; jsonlPath: string; costs: Costs };

/**
 * The frame of a row, from the row, path and the member the turn runs for (never from
 * text): a sender other than that member is named (cross-member frame).
 */
function frameFor(deps: PeerDispatcherDependencies, row: PeerMessageRow, path: PeerDeliveryPath,
  receiverUserId: number | null): PeerFrame {
  const midTurn = path === 'steer';
  if (row.from_user_id !== receiverUserId) {
    return { kind: 'cross_member', memberName: deps.memberName(row.from_user_id), midTurn };
  }
  return midTurn ? { kind: 'steer' } : { kind: 'same_user' };
}

/** The exact wrapper of a row (frame per frameFor). */
function wrapperFor(deps: PeerDispatcherDependencies, row: PeerMessageRow, path: PeerDeliveryPath,
  receiverUserId: number | null): string | null {
  const frame = frameFor(deps, row, path, receiverUserId);
  return buildPeerWrapper({ fromSessionId: row.from_session_id, fromName: deps.senderName(row.from_session_id),
    fromMode: row.from_mode, ref: row.ref_token, body: row.body, frame });
}

/**
 * Delivers one row end to end; a failed turn returns the row to the queue (or fails it).
 * `steering` holds the ids of steered rows this process is settling (a fresh set when absent).
 */
export async function deliverPeerRow(deps: PeerDispatcherDependencies, row: PeerMessageRow,
  steering: Set<string> = new Set()): Promise<void> {
  const runUserId = peerRunUserId(row);
  const verdict = await gate(deps, row, runUserId);
  if (!verdict.go) return;
  // Both baselines before the turn: the total delta first, the cost ledger for a missing/negative one.
  const costs: Costs = { runUserId, baseline: deps.costBaseline(row.to_session_id),
    ledgerBefore: runUserId === null ? null : await deps.ledgerCostUsd(row.to_session_id, runUserId).catch(() => null) };
  if (verdict.path === 'steer') { steerRow(deps, steering, { row, jsonlPath: verdict.jsonlPath, costs }); return; }
  const wrapped = wrapperFor(deps, row, 'resume', runUserId);
  if (!wrapped) { end(deps, row, 'failed', 'invalid_attributes'); return; }
  // qa L3: the kill switch and drain are re-read after the last await, as on the steer path.
  if (!deps.enabled()) return;
  // Human wins: re-checked after every await, immediately before the claim (a Stop parks too).
  if (deps.isSessionRunLive(row.to_session_id) || deps.isParked?.(row.to_session_id)) { wait(deps, row); return; }
  if (!deps.claim(row.id, deps.now(), deps.transcriptSize(verdict.jsonlPath), 'resume')) return;
  const claimed = deps.getRow(row.id) as PeerMessageRow;
  deps.publish(claimed);
  await runClaimed(deps, claimed, wrapped, verdict.mode, costs);
}

export type PeerDispatcher = {
  /** Boot repair, then the periodic claim loop. */
  start: () => void;
  /** Drain: claim nothing from now on (in-flight delivery finishes). */
  pause: () => void;
  /** Undoes pause (the test seam's resume; production never pauses and resumes). */
  resume: () => void;
  stop: () => void;
  /** Asks for a tick soon (a row was queued). */
  kick: () => void;
  /** One pass (tests and the timer). */
  tick: () => Promise<void>;
  repairOnBoot: () => number;
};

/** Steered rows still `delivering` that this process is not settling (a lost run end): repaired. */
function repairOrphanedSteers(deps: PeerDispatcherDependencies, steering: ReadonlySet<string>): void {
  for (const row of deps.listDelivering()) {
    if (row.delivery_path === 'steer' && !steering.has(row.id)) {
      repairRow(deps, row);
      publishById(deps, row.id);
    }
  }
}

function repairAll(deps: PeerDispatcherDependencies): number {
  let repaired = 0;
  for (const row of deps.listDelivering()) {
    repairRow(deps, row);
    repaired++;
  }
  return repaired;
}

/** Creates the dispatcher; nothing runs until start(). */
export function createPeerDispatcher(deps: PeerDispatcherDependencies): PeerDispatcher {
  let paused = false;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const steering = new Set<string>();
  // The steer admission re-reads the switch and drain after its last await (deps.enabled()).
  const live: PeerDispatcherDependencies = { ...deps, enabled: () => !paused && deps.enabled() };
  // One row per target (listDeliverable), at most BATCH concurrent deliveries.
  const pass = async (): Promise<void> => {
    try {
      deps.sweep?.(deps.now());
      repairOrphanedSteers(deps, steering);
    } catch (error) {
      deps.log('error', 'peer relay sweep failed', { error: error instanceof Error ? error.message : String(error) });
    }
    const rows = deps.listDeliverable(deps.now(), BATCH);
    await Promise.all(rows.map((row) => (paused ? undefined : deliverPeerRow(live, row, steering))));
  };
  const tick = async (): Promise<void> => {
    if (paused || running || !deps.enabled()) return running ?? undefined;
    running = pass().catch((error: unknown) => {
      deps.log('error', 'peer relay tick failed', { error: error instanceof Error ? error.message : String(error) });
    }).finally(() => { running = null; });
    return running;
  };
  return {
    start: () => {
      if (timer) return;
      try {
        const repaired = repairAll(deps);
        if (repaired > 0) deps.log('info', 'peer relay boot repair', { repaired });
        const retired = deps.retireHolds?.() ?? 0;
        if (retired > 0) deps.log('info', 'peer relay holds retired (T-2212)', { retired });
      } catch (error) {
        deps.log('error', 'peer relay boot repair failed', { error: error instanceof Error ? error.message : String(error) });
      }
      timer = setInterval(() => { void tick(); }, TICK_MS);
      timer.unref?.();
    },
    pause: () => { paused = true; },
    resume: () => { paused = false; },
    stop: () => {
      paused = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
    kick: () => { setTimeout(() => { void tick(); }, 0).unref?.(); },
    tick,
    repairOnBoot: () => repairAll(deps),
  };
}
