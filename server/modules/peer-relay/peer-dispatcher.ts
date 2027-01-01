/**
 * ADR-219 S1 — the single relay dispatcher.
 *
 * Claims `queued` rows, one per target session, in three independent slots plus
 * three independent live-only admissions (peer-slots.ts, ADR-280), and delivers
 * each by a RESUME TURN when the target has no live run, on its
 * payer's account (T-2276, peer-payer.ts; computed ONCE per delivery
 * and used for both cost reads and the turn) and the target's own mode, read
 * ONCE at the gate (ADR-280 D1: never the sender's; none recorded ⇒ `default`),
 * with a USD cap, a wall-clock cap and the scheduling tools disallowed. The sender
 * must still be a member of the target's project at delivery (`sender_not_in_project`).
 *
 * HUMAN WINS (qa م-2): liveness is re-checked right before the claim, after
 * every async check; a turn refused as `session_busy` is requeued without
 * spending an attempt. A row the gate leaves unclaimed (busy, not steerable,
 * harness unreachable) is not due again for BUSY_RETRY_MS, so other targets are
 * reached (qa M1). A closed target parks its rows until reopened and a human turn
 * there (qa M3).
 *
 * STOP (ADR-280 D2): a reply wakes a stopped target a minute after the Stop; any other row
 * is parked, and a row in flight at the Stop is parked too: it never reruns by itself.
 *
 * P2 LIVE STEER (T-2208): a row whose target is mid-turn on a steerable run is
 * claimed (`delivery_path = steer`) and admitted into that run in one synchronous
 * step after the last await (peer-steer.ts). A witnessed push settles immediately.
 * A steer into a joined resume may settle on transcript proof while it runs (B-2323).
 * Otherwise Claude stays `delivering` until the run's message loop is over; then the
 * transcript proof alone decides: proven ⇒ ledger + delivered (charged 0: the
 * host run pays its own turn, qa L7); taken but unproven ⇒ back to `queued` (an
 * attempt spent); never read ⇒ back to `queued` with no attempt spent. A steer row
 * this process is not settling is repaired like a boot row on every pass.
 * NASSAJ_PEER_RELAY_STEER=0 restores S1.
 *
 * EXACTLY-ONCE (م-8): the row's CSPRNG ref rides in the wrapper's opening tag.
 * The claim records the transcript size; after the turn the bytes appended since
 * then are scanned for the one proof row shape (qa م-7), then the whole record, which
 * the turn may have rewritten (findJsonlProof): proven ⇒ ledger
 * (kind `peer`) then `delivered`; not there ⇒ back to `queued`. On boot, before
 * any claim, a `delivering` row is repaired from the ledger or the proof — never
 * re-run — or returned to `queued`. A record that cannot be read proves neither (ADR-280 §5):
 * the row stays `delivering` with the cause `delivery_unconfirmed` for UNCONFIRMED_WAIT_MS,
 * then fails and its asker is told; it is never run again. A row that was handed over before
 * is looked for once more before it is claimed again. A resume turn whose harness process outlived the last
 * server (ADR-280, Antigravity) is repaired when that process ends, or at the wall-clock cap.
 *
 * NO QUOTA GATE (B-2002, owner 2026-10-28: quota never stops work or delegation):
 * usage percent is never read here. Rows an older build left `deferred_quota` are
 * requeued once at start; nothing produces that state any more.
 *
 * EVERY HARNESS (ADR-280): liveness, steer, reachability, proof and the mode of an older
 * session are asked of the target's adapter (relay-adapters.ts). A harness that takes no
 * messages now (its kill switch) leaves its rows waiting, never failed. After a proven
 * resume turn, and before the row settles, `autoReply` returns the answer nobody sent.
 *
 * DRAIN / KILL SWITCH: paused (drain) or disabled (NASSAJ_PEER_RELAY_DELIVERY=0)
 * ⇒ nothing is claimed; `refuse` stays on every spawn regardless.
 */

import {
  PEER_PARKED_CAUSE, PEER_PARKED_CLOSED_CAUSE, PEER_PARKED_UNTIL, PEER_UNCONFIRMED_CAUSE, type PeerDeliveryPath, type PeerMessageRow,
} from '@/modules/database/index.js';
import type { ProofState } from '@/modules/workflow-supervisor/index.js';

import { PEER_TURN_DEFAULT_MINUTES } from '../../../shared/peer-relay-settings.contract.js';

import { UNCONFIRMED_WAIT_MS, type PeerTurnEnd } from './peer-auto-reply.js';
import { deliveryAccount } from './peer-payer.js';
import { chargeFromTotals, nextHop, PEER_NOT_IN_PROJECT } from './peer-policy.js';
import { createPeerDeliveryTurn, type PeerDeliveryTurn, type PeerTurnResult } from './peer-run.js';
import { createPeerSlots, type SteerSlotAvailable } from './peer-slots.js';
import {
  admitPeerSteer, rowMaySteer, runAcceptsRow, steerBaseline, type PeerSteerSettlement, type PeerSteerTarget,
} from './peer-steer.js';
import { peerTurnMaxMs } from './peer-turn-runner.js';
import { buildPeerWrapper, type PeerFrame } from './peer-wire.js';

const TICK_MS = 5000;
const SLOTS = 3;
/** A target with no recorded mode runs in the asking mode, never bypass (ADR-280 D1). */
const UNRECORDED_MODE = 'default';
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 60 * 1000;
const BUSY_RETRY_MS = 15 * 1000;
/** A steered row the run never read: requeued at once, no attempt spent. */
const STEER_NOT_TAKEN = 'steer_not_taken';

/** Delivery is on unless NASSAJ_PEER_RELAY_DELIVERY=0 (qa م-9); refuse is never affected. */
export function isPeerDeliveryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NASSAJ_PEER_RELAY_DELIVERY !== '0';
}

export type PeerTurnOutcome = { started: boolean; code: string | null; permanent: boolean };

/**
 * What holds a row back from its target: when a member pressed Stop there (null when only its
 * parked rows remain, or when a joined reply ended at its spend limit instead, B-2322), and from
 * when the row may wake the session, or null: it waits for a member.
 */
export type PeerStopHold = { stoppedAt: number | null; wakeAt: number | null };

type WaitCause = 'wait_busy' | 'wait_unavailable' | 'wait_ready' | 'wait_account';
type RowState = PeerMessageRow['state'];
type Transition = (id: string, from: RowState, to: RowState, change: {
  cause?: string | null; nextAttemptAt?: number | null; costUsd?: number | null; nowMs: number; refundAttempt?: boolean;
}) => boolean;

export type PeerDispatcherDependencies = {
  now: () => number;
  enabled: () => boolean;
  listDeliverable: (nowMs: number, limit: number) => PeerMessageRow[];
  listSteerable?: (nowMs: number, limit: number, free: SteerSlotAvailable) => PeerMessageRow[];
  listDelivering: () => PeerMessageRow[];
  claim: (id: string, nowMs: number, proofScanOffset: number | null, path: PeerDeliveryPath,
    resumeDeadline?: number, wakeId?: string | null) => boolean;
  transition: Transition;
  /** Defer a due row without spending an attempt. Preserve Stop, proof and retry causes. */
  defer: (id: string, nextAttemptAt: number, nowMs: number, cause?: WaitCause) => boolean;
  /** Everyone behind the row was added to the target's project (T-2276), whatever its path, harness or age. */
  sendersInProject: (row: PeerMessageRow) => boolean;
  /** The target's oldest due row this member pays for (T-2276). Absent ⇒ none. */
  oldestDuePaidBy?: (toSessionId: string, runUserId: number, nowMs: number) => PeerMessageRow | undefined;
  /** The target session is closed (qa M3): its rows park until reopened and a human turn. Absent ⇒ never. */
  isSessionClosed?: (sessionId: string) => boolean;
  getRow: (id: string) => PeerMessageRow | undefined;
  isSessionRunLive: (sessionId: string) => boolean;
  /** P2 live steer is on (NASSAJ_PEER_RELAY_STEER). Absent ⇒ off (S1). */
  steerEnabled?: () => boolean;
  /** The target's live steerable run, or null. Absent ⇒ no steer (S1). */
  findSteerTarget?: (sessionId: string) => PeerSteerTarget | null;
  /** What a member's Stop, or a spend limit, on the row's target means for it; null when none holds it. Absent ⇒ never. */
  stopHold?: (row: PeerMessageRow) => PeerStopHold | null;
  /** Wall clock in ms, shared by the delivery turn, live guard and orphan recovery. */
  turnMaxMs?: () => number;
  /** True when the harness binary a resume turn would run can be launched (T-2188: any version). */
  harnessReachable: (sessionId: string) => Promise<boolean>;
  /** The target's harness takes no relayed messages now: its rows wait (ADR-280 §7). Absent ⇒ never. */
  receiveBlocked?: (sessionId: string) => boolean;
  /** Whether the target's record holds the delivery of the row since its claim. May throw: that is not knowing. */
  findProof: (row: PeerMessageRow, recordPath: string) => ProofState;
  /** Keeps a row that cannot be confirmed now `delivering` until `untilMs`; its claim time stays. */
  holdUnconfirmed: (id: string, from: RowState, untilMs: number) => boolean;
  /** Tells the asker of a row that could not be confirmed in time (peer-auto-reply.ts). Absent ⇒ never. */
  tellUnconfirmed?: (row: PeerMessageRow) => void;
  /** Tells the sending session that this row, now `failed`, was never delivered (peer-auto-reply.ts). Absent ⇒ never. */
  tellFailed?: (row: PeerMessageRow) => void;
  /** What stands against running the row for its target's owner now: wait, a refusal cause, or null. Absent ⇒ null. */
  ownerHold?: (row: PeerMessageRow) => string | null;
  /** The mode in the target's own record, when no spawn recorded one. Absent ⇒ unknown. */
  modeFromRecord?: (sessionId: string, jsonlPath: string) => string | null;
  /** The frame of a row between two harnesses; null (or absent) for Claude to Claude. */
  crossHarnessFrame?: (row: PeerMessageRow, memberName: string | null, midTurn: boolean) => PeerFrame | null;
  /** Sends the asker the answer a proven, woken turn left unsent (peer-auto-reply.ts). Absent ⇒ never. */
  autoReply?: (row: PeerMessageRow, end: PeerTurnEnd, personJoined?: boolean) => void;
  /** A read receipt for a joined question with no reply once the host turn ends. */
  tellRead?: (row: PeerMessageRow) => void;
  /** Original host of a push still waiting for late proof in this process. */
  pendingHosts?: Map<string, Promise<void>>;
  /** B-2323: only active steers whose transcript can free the single shared slot. */
  pollSteers?: Map<string, () => void>;
  /** The target's recorded effective mode for its owner, read once per delivery (null = unknown). */
  sessionMode: (sessionId: string, ownerUserId: number | null) => string | null;
  senderName: (sessionId: string) => string;
  transcriptPath: (sessionId: string) => string | null;
  transcriptSize: (jsonlPath: string, sessionId: string) => number | null;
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
  /** The member a session belongs to, null when not known (a frame never calls his session the reader's own). */
  sessionOwner: (sessionId: string) => number | null;
  /** Run at the start of every pass (parked-row expiry, qa L5). */
  sweep?: (nowMs: number) => void;
  /** Run once at start: retires the holds T-2212 left without a decider. */
  retireHolds?: () => number;
  /** Run once at start: requeues rows an older build left `deferred_quota` (B-2002); the count. */
  requeueQuotaDeferred?: (nowMs: number) => number;
};

/** Three answers (ADR-280 §5): a record that is gone or cannot be read never means "not delivered". */
type ProofDependencies = Pick<PeerDispatcherDependencies, 'transcriptPath' | 'findProof'>;

function proofOf(deps: ProofDependencies, row: PeerMessageRow): ProofState {
  try {
    const recordPath = deps.transcriptPath(row.to_session_id);
    return recordPath ? deps.findProof(row, recordPath) : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** B-2323: the precise resume, proven in this session and continued by a person on this account. */
export function provenJoinedWake(deps: ProofDependencies, target: PeerSteerTarget, sessionId: string,
  wake: PeerMessageRow | undefined): boolean {
  const { peerRun, steer } = target;
  return !!wake && wake.id === peerRun.wakeId && wake.state === 'delivering' && wake.delivery_path === 'resume'
    && wake.cause !== PEER_UNCONFIRMED_CAUSE && wake.to_session_id === sessionId && peerRun.sessionId === sessionId
    && peerRun.userId !== null && peerRun.userId === steer.starterUserId && deliveryAccount(wake).userId === peerRun.userId
    && steer.confirmedPerson() && proofOf(deps, wake) === 'proven';
}

/** A member pressed Stop on the target while `claimed` (its row since the claim) was in flight. */
function stoppedInFlight(deps: PeerDispatcherDependencies, claimed: PeerMessageRow): boolean {
  const stoppedAt = deps.stopHold?.(claimed)?.stoppedAt ?? null;
  return stoppedAt !== null && stoppedAt >= claimed.updated_at;
}

// Keep one end listener and only receipt ids + claim times, not message bodies, on a long Codex reply.
const hostReceipts = new WeakMap<Promise<void>, Map<string, number>>();

function deferReadReceipt(deps: PeerDispatcherDependencies, host: Promise<void>, id: string, claimedAt: number): void {
  const pending = hostReceipts.get(host);
  if (pending) { pending.set(id, claimedAt); return; }
  const receipts = new Map([[id, claimedAt]]);
  hostReceipts.set(host, receipts);
  void host.then(() => {
    hostReceipts.delete(host);
    for (const [rowId, since] of receipts) {
      try {
        const row = deps.getRow(rowId);
        if (row?.delivery_path === 'steer') replyFor(deps, { ...row, updated_at: since });
      } catch { deps.log('error', 'peer read receipt unavailable', { id: rowId }); }
    }
  });
}

/** The automatic answer of a proven row, before it settles. A fault never holds back the delivery itself. */
function replyFor(deps: PeerDispatcherDependencies, row: PeerMessageRow, code: string | null = null,
  hostEnded = deps.pendingHosts?.get(row.id), personJoined = false): void {
  if (row.delivery_path === 'steer' && hostEnded) {
    deps.pendingHosts?.delete(row.id);
    deferReadReceipt(deps, hostEnded, row.id, row.updated_at);
    return;
  }
  try {
    if (row.delivery_path === 'steer') { deps.tellRead?.(row); return; }
    const end = code === 'wall_clock_cap' ? code : stoppedInFlight(deps, row) ? 'stopped' : 'ended';
    deps.autoReply?.(row, end, personJoined);
  } catch (error) {
    deps.log('error', 'peer relay automatic reply failed', { id: row.id, error: error instanceof Error ? error.message : String(error) });
  }
}

/** The row's resume turn still works in a process the last server left behind: nothing about it is settled yet. */
function outlivedServer(deps: PeerDispatcherDependencies, row: PeerMessageRow): boolean {
  if (row.delivery_path === 'steer' || row.cause === PEER_UNCONFIRMED_CAUSE) return false;
  // Older builds left a null or already-due retry timestamp here. Never shorten an existing turn with a new setting.
  const deadline = row.next_attempt_at !== null && row.next_attempt_at > row.updated_at
    ? row.next_attempt_at : row.updated_at + PEER_TURN_DEFAULT_MINUTES * 60_000;
  return deps.now() < deadline && deps.isSessionRunLive(row.to_session_id);
}

/** A proven row nobody settled: ledger, answer, `delivered`. */
function settleRepaired(deps: PeerDispatcherDependencies, row: PeerMessageRow): void {
  deps.ledgerCommit(row.to_session_id, row);
  replyFor(deps, row);
  deps.transition(row.id, row.state, 'delivered', { cause: 'repaired', nowMs: deps.now(),
    costUsd: row.delivery_path === 'steer' ? 0 : null });
}

/** The target may have taken the row and its record cannot be read: it waits, once and not for ever, then fails. False: still waiting. */
function holdOrFail(deps: PeerDispatcherDependencies, row: PeerMessageRow): boolean {
  const nowMs = deps.now();
  const held = row.state === 'delivering' && row.cause === PEER_UNCONFIRMED_CAUSE;
  if (!held) return deps.holdUnconfirmed(row.id, row.state, nowMs + UNCONFIRMED_WAIT_MS);
  if (nowMs < (row.next_attempt_at ?? 0)) return false;
  try {
    deps.tellUnconfirmed?.(row);
  } catch (error) {
    deps.log('error', 'peer relay unconfirmed notice failed', { id: row.id, error: error instanceof Error ? error.message : String(error) });
  }
  return deps.transition(row.id, 'delivering', 'failed', { cause: PEER_UNCONFIRMED_CAUSE, nowMs });
}

/** Repairs one row left `delivering` (held when a member stopped it in flight); false when nothing changed. */
function repairRow(deps: PeerDispatcherDependencies, row: PeerMessageRow): boolean {
  const nowMs = deps.now();
  if (deps.ledgerHas(row.to_session_id, row.id)) {
    replyFor(deps, row);
    const cause = row.cause === PEER_UNCONFIRMED_CAUSE ? null : row.cause;
    return deps.transition(row.id, 'delivering', 'delivered', { cause: cause ?? 'repaired', nowMs,
      costUsd: row.delivery_path === 'steer' ? 0 : null });
  }
  const proof = proofOf(deps, row);
  if (proof === 'unknown') return holdOrFail(deps, row);
  if (proof === 'proven') {
    settleRepaired(deps, row);
    return true;
  }
  return deps.transition(row.id, 'delivering', 'queued', stoppedInFlight(deps, row)
    ? { cause: PEER_PARKED_CAUSE, nextAttemptAt: PEER_PARKED_UNTIL, nowMs }
    : { cause: 'repaired_requeue', nowMs });
}

/**
 * A row handed to its target before (an attempt not refunded) may have been taken after it was
 * given up: a turn can outlive its time cap. Looked for from the earlier claim's offset, which the
 * next claim overwrites. True when the row must not be claimed now.
 */
function tookItBefore(deps: PeerDispatcherDependencies, row: PeerMessageRow): boolean {
  if (row.attempts === 0) return false;
  const proof = proofOf(deps, row);
  if (proof === 'absent') return false;
  // `updated_at` is when the row went back to the queue here: an answer since it was sent counts.
  if (proof === 'proven') settleRepaired(deps, { ...row, updated_at: row.created_at });
  else holdOrFail(deps, row);
  publishById(deps, row.id);
  return true;
}

function publishById(deps: PeerDispatcherDependencies, id: string, expectedCause?: WaitCause): void {
  const row = deps.getRow(id);
  if (row && (!expectedCause || row.cause === expectedCause)) deps.publish(row);
}

/** The row failed and its message is not in the target's record: its sender is told. Never throws. */
function tellFailed(deps: PeerDispatcherDependencies, id: string): void {
  try {
    const row = deps.getRow(id);
    if (row) deps.tellFailed?.(row);
  } catch (error) {
    deps.log('error', 'peer relay failure notice failed', { id, error: error instanceof Error ? error.message : String(error) });
  }
}

function end(deps: PeerDispatcherDependencies, row: PeerMessageRow, to: RowState, cause: string,
  nextAttemptAt: number | null = null): void {
  if (!deps.transition(row.id, row.state, to, { cause, nextAttemptAt, nowMs: deps.now() })) return;
  publishById(deps, row.id);
  if (to === 'failed') tellFailed(deps, row.id);
}

/** Leaves the row waiting, not due for BUSY_RETRY_MS (qa M1: a busy target never starves the others). */
function wait(deps: PeerDispatcherDependencies, row: PeerMessageRow, cause: WaitCause): { go: false } {
  const nowMs = deps.now();
  // The repository may keep a more specific cause. Publish only a newly recorded reason.
  if (deps.defer(row.id, nowMs + BUSY_RETRY_MS, nowMs, cause) && row.cause !== cause) {
    publishById(deps, row.id, cause);
  }
  return { go: false };
}

type GateVerdict = { go: false } | { go: true; mode: string; jsonlPath: string; path: 'resume' | PeerSteerTarget };

/** Idle target ⇒ a resume turn; live ⇒ live steer when allowed for this row and run, else wait (null). */
function pathFor(deps: PeerDispatcherDependencies, row: PeerMessageRow): 'resume' | PeerSteerTarget | null {
  if (!deps.isSessionRunLive(row.to_session_id)) return 'resume';
  if (!deps.steerEnabled?.() || !rowMaySteer(row)) return null;
  return deps.findSteerTarget?.(row.to_session_id) ?? null;
}

/** A member's Stop keeps the row waiting now: a reply until its wake time, any other row until released. */
function blockedByStop(deps: PeerDispatcherDependencies, row: PeerMessageRow): boolean {
  const hold = deps.stopHold?.(row) ?? null;
  if (!hold) return false;
  if (hold.wakeAt === null) {
    end(deps, row, 'queued', PEER_PARKED_CAUSE, PEER_PARKED_UNTIL);
    return true;
  }
  const nowMs = deps.now();
  if (nowMs >= hold.wakeAt) return false;
  deps.defer(row.id, hold.wakeAt, nowMs);
  return true;
}

/** The target's own state, before any path: its harness takes no messages ⇒ wait; closed ⇒ parked (qa M3); stopped ⇒ blockedByStop; else the path or null. */
function targetPath(deps: PeerDispatcherDependencies, row: PeerMessageRow): 'resume' | PeerSteerTarget | null {
  if (deps.receiveBlocked?.(row.to_session_id)) { wait(deps, row, 'wait_unavailable'); return null; }
  if (deps.isSessionClosed?.(row.to_session_id)) {
    end(deps, row, 'queued', PEER_PARKED_CLOSED_CAUSE, PEER_PARKED_UNTIL);
    return null;
  }
  if (blockedByStop(deps, row)) return null;
  const path = pathFor(deps, row);
  if (!path) wait(deps, row, 'wait_busy');
  return path;
}

/**
 * Pre-claim gates. A closed target parks the row, a stopped one all but a reply; a live target that
 * cannot be steered, or an unreachable harness for a resume turn, leaves it waiting
 * (not due for BUSY_RETRY_MS); an owner the delivery cannot run for refuses it; no transcript fails it (no proof possible); the
 * harness version is never a gate (T-2188); a sender who is not
 * a member of the target's project (T-2276) refuses it; usage quota is never a gate (B-2002). The mode returned — the
 * target's recorded effective mode, else what its adapter reads in its own record (never
 * for Claude), never the sender's — is the ONE the turn runs under.
 */
async function gate(deps: PeerDispatcherDependencies, row: PeerMessageRow, steerOnly: boolean): Promise<GateVerdict> {
  const path = targetPath(deps, row);
  if (!path || (steerOnly && path === 'resume')) return { go: false };
  const hold = deps.ownerHold?.(row) ?? null;
  if (hold === 'wait') return wait(deps, row, 'wait_ready');
  if (hold) { end(deps, row, 'refused', hold); return { go: false }; }
  const jsonlPath = deps.transcriptPath(row.to_session_id);
  // A live run may not have its transcript recorded yet: wait; an idle target never will.
  if (!jsonlPath && path !== 'resume') return wait(deps, row, 'wait_ready');
  if (!jsonlPath) { end(deps, row, 'failed', 'no_transcript'); return { go: false }; }
  if (path === 'resume' && !(await deps.harnessReachable(row.to_session_id).catch(() => false))) return wait(deps, row, 'wait_unavailable');
  if (!deps.sendersInProject(row)) { end(deps, row, 'refused', PEER_NOT_IN_PROJECT); return { go: false }; }
  const mode = deps.sessionMode(row.to_session_id, row.to_user_id)
    ?? deps.modeFromRecord?.(row.to_session_id, jsonlPath) ?? UNRECORDED_MODE;
  // Snapshot the run identity. A provider can reuse its target object across the cost read.
  return { go: true, mode, jsonlPath, path: path === 'resume' ? path : { ...path } };
}

/** The run user (peer-payer.ts, computed once per delivery) and both cost baselines taken before the turn. */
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
 * Back to the queue. A row a human Stop caught in flight is held until the next human
 * message there, reply or not (ADR-280 D2); otherwise a busy target retries
 * soon, an unread steer at once, a steered row once its run is gone, a resume turn
 * after the back-off.
 */
function requeue(deps: PeerDispatcherDependencies, claimed: PeerMessageRow, outcome: PeerTurnOutcome, nowMs: number): void {
  const refundAttempt = isRefunded(outcome);
  if (stoppedInFlight(deps, claimed)) {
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
  results: PeerTurnResult[], costs: Costs, evidence?: { proof?: ProofState; hostEnded?: Promise<void>; personJoined?: boolean }): Promise<void> {
  const nowMs = deps.now();
  const proof = evidence?.proof ?? proofOf(deps, claimed);
  if (proof === 'unknown' && outcome.started) {
    if (evidence?.hostEnded && deps.pendingHosts) {
      const { id } = claimed;
      const hosts = deps.pendingHosts;
      hosts.set(id, evidence.hostEnded);
      void evidence.hostEnded.then(() => hosts.delete(id));
    }
    holdOrFail(deps, claimed);
  } else if (proof === 'proven') {
    deps.ledgerCommit(claimed.to_session_id, claimed);
    replyFor(deps, claimed, outcome.code, evidence?.hostEnded, evidence?.personJoined);
    // qa L7: a steered row started no turn of its own; the host run's spend is that run's.
    const costUsd = claimed.delivery_path === 'steer' ? 0 : await measureCharge(deps, claimed, results, costs);
    const budgetStop = results.some((r) => r.subtype === 'error_max_budget_usd');
    deps.transition(claimed.id, 'delivering', 'delivered', { cause: budgetStop ? 'budget_stop' : outcome.code, costUsd, nowMs });
  } else if (!isRefunded(outcome) && (outcome.permanent
    || (claimed.attempts >= MAX_ATTEMPTS && !stoppedInFlight(deps, claimed)))) {
    if (deps.transition(claimed.id, 'delivering', 'failed', { cause: outcome.code ?? 'no_delivery_proof', nowMs })) tellFailed(deps, claimed.id);
  } else {
    requeue(deps, claimed, outcome, nowMs);
  }
  publishById(deps, claimed.id);
}

async function runClaimed(deps: PeerDispatcherDependencies, claimed: PeerMessageRow, wrapped: string, mode: string,
  costs: Costs, leaveSlot?: () => void): Promise<void> {
  const results: PeerTurnResult[] = [];
  const turn = createPeerDeliveryTurn({ peerMessageId: claimed.id, fromSessionId: claimed.from_session_id, chainId: claimed.chain_id, hop: claimed.hop,
    ref: claimed.ref_token, fromMode: claimed.from_mode, wrapped, onResult: (result) => results.push(result),
    onCapLifted: leaveSlot });
  let outcome: PeerTurnOutcome;
  try {
    outcome = await deps.runTurn(claimed, turn, mode, costs.runUserId);
  } catch (error) {
    outcome = { started: turn.consumed, code: 'turn_threw', permanent: false };
    deps.log('error', 'peer relay turn threw', { id: claimed.id, error: error instanceof Error ? error.message : String(error) });
  }
  await settle(deps, claimed, outcome, results, costs, { personJoined: turn.personGates.some(gate => gate.personJoin() !== 'none') });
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
  const { jsonlPath, costs, onlyStarter, expected, wakeId } = input;
  if (!deps.enabled()) return;
  const row = deps.getRow(input.row.id);
  if (!row || row.state !== input.row.state || (row.next_attempt_at ?? 0) > deps.now()) return;
  if (row.from_user_id !== input.row.from_user_id || row.from_session_id !== input.row.from_session_id
    || row.to_session_id !== input.row.to_session_id || row.to_user_id !== input.row.to_user_id || row.run_user_id !== input.row.run_user_id) return;
  const target = targetPath(deps, row);
  if (!target || target === 'resume') return;
  if (target.peerRun !== expected.peerRun || target.deliveryProof !== expected.deliveryProof || target.turnId !== expected.turnId) return;
  if (target.deliveryProof !== 'witnessed' && target.steer !== expected.steer) return;
  if (wakeId !== null && (!steering.has(wakeId) || costs.runUserId !== target.peerRun.userId
    || !provenJoinedWake(deps, target, row.to_session_id, deps.getRow(wakeId)))) return;
  if (!deps.sendersInProject(row)) { end(deps, row, 'refused', PEER_NOT_IN_PROJECT); return; }
  const account = deliveryAccount(row);
  if (account.userId !== costs.runUserId || account.onlyStarter !== onlyStarter
    || (onlyStarter !== null && target.steer.starterUserId !== onlyStarter)) { wait(deps, row, 'wait_account'); return; }
  if (deps.ownerHold?.(row) || deps.transcriptPath(row.to_session_id) !== jsonlPath) { wait(deps, row, 'wait_ready'); return; }
  if (!runAcceptsRow(target, row, onlyStarter)) { wait(deps, row, 'wait_busy'); return; }
  const baselineUsd = steerBaseline(target, costs.baseline);
  if (baselineUsd === null) { wait(deps, row, 'wait_ready'); return; }
  // qa I1: the frame speaks to the turn's starter, so "same owner" only when the sender started it.
  const wrapped = wrapperFor(deps, row, 'steer', target.steer.starterUserId, target.peerRun.peerHop);
  if (!wrapped) { end(deps, row, 'failed', 'invalid_attributes'); return; }
  if (!deps.claim(row.id, deps.now(), deps.transcriptSize(jsonlPath, row.to_session_id), 'steer', undefined, wakeId)) return;
  const claimed = deps.getRow(row.id) as PeerMessageRow;
  const maxTurnMs = deps.turnMaxMs?.() ?? peerTurnMaxMs();
  const onProof = wakeId === null || target.deliveryProof === 'witnessed' ? undefined : (confirm: () => void) => {
    deps.pollSteers?.set(claimed.id, () => { if (proofOf(deps, claimed) === 'proven') confirm(); });
  };
  const settled = admitPeerSteer(target, { row: claimed, onlyStarter, wrapped, baselineUsd, maxTurnMs, onProof });
  if (!settled) {
    deps.transition(row.id, 'delivering', 'queued', { cause: STEER_NOT_TAKEN, nowMs: deps.now(), refundAttempt: true });
    return;
  }
  steering.add(row.id);
  deps.publish(claimed);
  void settled.then((s) => settle(deps, claimed, steerOutcome(s), s.results, { ...costs, baseline: s.baselineUsd },
    { proof: s.proof, hostEnded: target.deliveryProof === 'witnessed' ? target.peerRun.ended : undefined }))
    .catch((error: unknown) => {
      deps.log('error', 'peer relay steer settle failed', { id: row.id, error: error instanceof Error ? error.message : String(error) });
    }).finally(() => { deps.pollSteers?.delete(row.id); steering.delete(row.id); });
}

type SteerInput = { row: PeerMessageRow; jsonlPath: string; costs: Costs; onlyStarter: number | null; expected: PeerSteerTarget;
  wakeId: string | null };

/**
 * The member a frame names, or null for "same owner": that needs one member behind the message,
 * the session it comes from, the session it reaches and the turn that takes it (T-2276: a reply
 * from another member's session runs on, and is attributed to, the asker).
 */
function namedMember(deps: PeerDispatcherDependencies, row: PeerMessageRow, receiverUserId: number | null): number | null {
  if (row.from_user_id !== row.to_user_id) return row.from_user_id;
  const sendingOwner = deps.sessionOwner(row.from_session_id);
  if (sendingOwner !== null && sendingOwner !== row.to_user_id) return sendingOwner;
  return row.from_user_id === receiverUserId ? null : row.from_user_id;
}

/**
 * The frame of a row, from the row, path and the member the turn runs for (never from
 * text): another member behind it is named (cross-member frame), and another
 * harness on either side has its own frame (ADR-280).
 */
function frameFor(deps: PeerDispatcherDependencies, row: PeerMessageRow, path: PeerDeliveryPath,
  receiverUserId: number | null): PeerFrame {
  const midTurn = path === 'steer';
  const named = namedMember(deps, row, receiverUserId);
  const memberName = named === null ? null : deps.memberName(named);
  const crossHarness = deps.crossHarnessFrame?.(row, memberName, midTurn) ?? null;
  if (crossHarness) return crossHarness;
  if (memberName !== null) return { kind: 'cross_member', memberName, midTurn };
  return midTurn ? { kind: 'steer' } : { kind: 'same_user' };
}

/** The exact wrapper of a row (frame per frameFor). */
function wrapperFor(deps: PeerDispatcherDependencies, row: PeerMessageRow, path: PeerDeliveryPath,
  receiverUserId: number | null, hostHop = 0): string | null {
  const frame = frameFor(deps, row, path, receiverUserId);
  // A lower-hop steer cannot reopen a capped turn. Preserve any blocker of the row itself.
  if (frame.kind === 'cross_harness' && typeof frame.reply !== 'string' && nextHop(hostHop) === null) {
    frame.reply = 'turn_limit';
  }
  return buildPeerWrapper({ fromSessionId: row.from_session_id, fromName: deps.senderName(row.from_session_id),
    fromMode: row.from_mode, ref: row.ref_token, body: row.body, frame });
}

/**
 * A row that may not join the running turn because another member pays for it (H1) does not hold
 * back the turn starter's own: his oldest one goes now. The row keeps its place, first in line once
 * the turn ends; one row at a time joins a turn, so that end is not put off again and again.
 */
function rowForRunningTurn(deps: PeerDispatcherDependencies, row: PeerMessageRow): PeerMessageRow {
  const { onlyStarter } = deliveryAccount(row);
  if (onlyStarter === null || !deps.steerEnabled?.() || !deps.isSessionRunLive(row.to_session_id)) return row;
  const starter = deps.findSteerTarget?.(row.to_session_id)?.steer.starterUserId ?? null;
  if (starter === null || starter === onlyStarter) return row;
  const own = deps.oldestDuePaidBy?.(row.to_session_id, starter, deps.now());
  if (!own) return row;
  wait(deps, row, 'wait_account');
  return own;
}

/**
 * Delivers one row end to end; a failed turn returns the row to the queue (or fails it).
 * `settling` holds the ids of the rows this process is settling (a fresh set when absent).
 * `leaveSlot` frees the row's delivery slot once a person lifted its turn's time cap (B-2322).
 */
export async function deliverPeerRow(deps: PeerDispatcherDependencies, listed: PeerMessageRow,
  settling: Set<string> = new Set(), steerOnly = false, leaveSlot?: () => void, wakeId: string | null = null): Promise<void> {
  const row = rowForRunningTurn(deps, listed);
  const verdict = await gate(deps, row, steerOnly);
  if (!verdict.go || tookItBefore(deps, row)) return;
  const { userId: runUserId, onlyStarter } = deliveryAccount(row);
  // Both baselines before the turn: the total delta first, the cost ledger for a missing/negative one.
  const push = verdict.path !== 'resume' && verdict.path.deliveryProof === 'witnessed';
  const costs: Costs = { runUserId, baseline: push ? null : deps.costBaseline(row.to_session_id),
    ledgerBefore: push || runUserId === null ? null : await deps.ledgerCostUsd(row.to_session_id, runUserId).catch(() => null) };
  if (verdict.path !== 'resume') {
    steerRow(deps, settling, { row, jsonlPath: verdict.jsonlPath, costs, onlyStarter, expected: verdict.path, wakeId });
    return;
  }
  const wrapped = wrapperFor(deps, row, 'resume', runUserId);
  if (!wrapped) { end(deps, row, 'failed', 'invalid_attributes'); return; }
  // qa L3: the kill switch and drain are re-read after the last await, as on the steer path.
  if (!deps.enabled()) return;
  // Human wins: re-checked after every await, immediately before the claim (a Stop too).
  if (blockedByStop(deps, row)) return;
  if (deps.isSessionRunLive(row.to_session_id)) { wait(deps, row, 'wait_busy'); return; }
  const nowMs = deps.now();
  const deadline = Math.min(Number.MAX_SAFE_INTEGER, nowMs + (deps.turnMaxMs?.() ?? peerTurnMaxMs()));
  if (!deps.claim(row.id, nowMs, deps.transcriptSize(verdict.jsonlPath, row.to_session_id), 'resume', deadline)) return;
  const claimed = deps.getRow(row.id) as PeerMessageRow;
  settling.add(row.id);
  try {
    deps.publish(claimed);
    await runClaimed(deps, claimed, wrapped, verdict.mode, costs, leaveSlot);
  } finally { settling.delete(row.id); }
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
  /** One pass (tests and the timer): resolves when the rows due now were each tried. */
  tick: () => Promise<void>;
  repairOnBoot: () => number;
};

/** Rows still `delivering` that this process is not settling (a lost run end, or a turn that outlived the last server): repaired. */
function repairOrphans(deps: PeerDispatcherDependencies, settling: ReadonlySet<string>): void {
  for (const row of deps.listDelivering()) {
    if (settling.has(row.id) || outlivedServer(deps, row)) continue;
    if (repairRow(deps, row)) publishById(deps, row.id);
  }
}

function repairAll(deps: PeerDispatcherDependencies): number {
  let repaired = 0;
  for (const row of deps.listDelivering()) {
    if (outlivedServer(deps, row)) continue;
    if (repairRow(deps, row)) repaired++;
  }
  return repaired;
}

/** A fault outside a turn: logged, and the row (when one is known) is retried like a busy target. Never throws. */
function deliveryFailed(deps: PeerDispatcherDependencies, row: PeerMessageRow | null, error: unknown): void {
  deps.log('error', 'peer relay delivery failed', { id: row?.id ?? null, error: error instanceof Error ? error.message : String(error) });
  try {
    if (row) wait(deps, row, 'wait_ready');
  } catch { /* the database is down: the next tick tries again */ }
}

/** Creates the dispatcher; nothing runs until start(). */
export function createPeerDispatcher(deps: PeerDispatcherDependencies): PeerDispatcher {
  let paused = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const settling = new Set<string>();
  // The steer admission re-reads the switch and drain after its last await (deps.enabled()).
  const pollSteers = new Map<string, () => void>();
  const live: PeerDispatcherDependencies = { ...deps, pollSteers, pendingHosts: new Map(), enabled: () => !paused && deps.enabled() };
  const slots = createPeerSlots({
    limit: SLOTS, open: live.enabled, listDue: (limit) => deps.listDeliverable(deps.now(), limit),
    listSteerable: (limit, free) => live.steerEnabled?.() ? live.listSteerable?.(deps.now(), limit, free) ?? [] : [],
    deliver: (row, steerOnly, leaveSlot, wakeId) => deliverPeerRow(live, row, settling, steerOnly, leaveSlot, wakeId),
    onError: (row, error) => deliveryFailed(deps, row, error),
  });
  const pass = async (): Promise<void> => {
    try {
      deps.sweep?.(deps.now());
      for (const poll of pollSteers.values()) poll();
      repairOrphans(live, settling);
    } catch (error) {
      deps.log('error', 'peer relay sweep failed', { error: error instanceof Error ? error.message : String(error) });
    }
    await slots.run();
  };
  const tick = async (): Promise<void> => {
    if (!live.enabled()) return slots.settled();
    return pass().catch((error: unknown) => { deliveryFailed(deps, null, error); });
  };
  return {
    start: () => {
      if (timer) return;
      try {
        const repaired = repairAll(live);
        if (repaired > 0) deps.log('info', 'peer relay boot repair', { repaired });
        const retired = deps.retireHolds?.() ?? 0;
        if (retired > 0) deps.log('info', 'peer relay holds retired (T-2212)', { retired });
        const requeued = deps.requeueQuotaDeferred?.(deps.now()) ?? 0;
        if (requeued > 0) deps.log('info', 'peer relay quota-deferred rows requeued (B-2002)', { requeued });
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
    repairOnBoot: () => repairAll(live),
  };
}
