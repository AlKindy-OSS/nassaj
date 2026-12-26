/**
 * ADR-219 P2 live steer (T-2208) — a peer row delivered INTO the target's running
 * turn through the T-1903 steer path, instead of waiting for that turn to end. Since
 * T-2212 the row may come from any member who can write the target's project; into a
 * run another member started it needs that starter's steer consent (ADR-235), as a
 * human steer does. Since T-2276 it joins only a run on its payer's own account.
 *
 * ONE synchronous admission on the run entry: the steer controller's close sets
 * its closed flag before anything else, and `enqueue` refuses once it is set, so
 * a row is either in the run's input queue before the input closes or not
 * admitted at all. An admitted row taints the run: its hop is raised, so the
 * relay hook denies the scheduling tools for the rest of the run, subagents
 * included (ح-2); a USD watch trips once the run's spend since admission exceeds
 * the per-turn cap (ح-1, "live steer" in the ADR budget), and a wall-clock cap from
 * admission backs it up. A trip interrupts only a run a peer delivery woke; a
 * human-started run is never aborted by a row that joined it (qa H1): the trip only
 * ends the row's own accounting. Claude is judged at exit by transcript proof.
 * Codex App Server can prove a push during its turn (ADR-280 R2). A row a human's turn
 * released from a park never joins that turn (qa H1): it waits for a resume turn.
 */

import { randomUUID } from 'node:crypto';

import { PEER_RELEASED_CAUSE, type PeerMessageRow } from '@/modules/database/index.js';
import { isSteeringAllowedFor, type SteerRun } from '@/modules/session-steer/index.js';
import type { ProofState } from '@/modules/workflow-supervisor/index.js';

import { getPeerTurnBudgetUsd } from './peer-turn-budget.js';
import type { PeerRunState, PeerTurnResult } from './peer-run.js';

/** The part of a run's T-1903 steer controller the relay uses. */
export type PeerSteerController = Pick<SteerRun,
  'starterUserId' | 'isClosed' | 'injectionArmed' | 'enqueue' | 'usage'>;

/** Why a steered row's guard stopped its host run. */
export type PeerSteerStopCode = 'budget_stop' | 'wall_clock_cap';

/**
 * A live run with its hook or MCP relay state. A push transport must bind a witness to
 * its native turn. Pull transports settle at exit using the transcript and USD watch.
 */
export type PeerSteerTarget = {
  peerRun: PeerRunState;
  steer: PeerSteerController;
  /** Stops exactly this run like the user's STOP and tells its viewers why. */
  interrupt: (code: PeerSteerStopCode) => void;
} & ({ deliveryProof?: 'transcript'; turnId?: never } | { deliveryProof: 'witnessed'; turnId: string });

export type PeerSteerSettlement = {
  /** A push witness is authoritative before the rollout is flushed. A lost acknowledgement is never a refusal. */
  proof?: ProofState;
  /** The run read the row from its input (false: the input closed first). */
  taken: boolean;
  /** The guard that stopped the run, if any. */
  stop: PeerSteerStopCode | null;
  /** Top-level results of the run since admission (the last carries the running total). */
  results: PeerTurnResult[];
  /** The USD baseline the guard ended up using (reset when the CLI did not restore the session total). */
  baselineUsd: number;
};

/** Live steer is on unless NASSAJ_PEER_RELAY_STEER=0 (then S1: the row waits for the turn to end). */
export function isPeerSteerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NASSAJ_PEER_RELAY_STEER !== '0';
}

/** A row with a target owner may be steered, unless a human's turn released it from a park (read from the row only). */
export function rowMaySteer(row: PeerMessageRow): boolean {
  return row.to_user_id !== null && row.cause !== PEER_RELEASED_CAUSE;
}

/** The row's sender may steer this run: its starter, or another member the starter consented to (ADR-235). */
function senderMaySteer(starterUserId: number | null, senderUserId: number): boolean {
  if (starterUserId !== null && starterUserId === senderUserId) return true;
  try {
    return isSteeringAllowedFor(starterUserId, senderUserId).allowed;
  } catch {
    return false;
  }
}

/**
 * The run takes this row now, whatever mode either session runs in (ADR-280 D1): a
 * relay-mode run whose relay hook is registered, with an armed, open input, whose
 * starter is the row's sender or consented to other members' steers. `onlyStarter`: the
 * member the row runs as; joining anyone else's turn would spend that member's account
 * (T-2276). Null when the row runs as the session's owner whoever sent it.
 */
export function runAcceptsRow(target: PeerSteerTarget, row: PeerMessageRow, onlyStarter: number | null): boolean {
  const { peerRun, steer } = target;
  if (onlyStarter !== null && steer.starterUserId !== onlyStarter) return false;
  if (target.deliveryProof === 'witnessed' && (!target.turnId || peerRun.sessionId !== row.to_session_id
    || peerRun.userId === null || peerRun.userId !== steer.starterUserId || peerRun.userId !== (onlyStarter ?? row.to_user_id))) return false;
  return peerRun.relayMode === 'relay' && peerRun.hookArmed
    && steer.injectionArmed() && !steer.isClosed() && senderMaySteer(steer.starterUserId, row.from_user_id);
}

/** The USD baseline at admission: the larger of the run's and the session's latest totals; null when neither. */
export function steerBaseline(target: PeerSteerTarget, recordedUsd: number | null): number | null {
  if (target.deliveryProof === 'witnessed') return 0;
  const values = [target.steer.usage().totalCostUsd, recordedUsd].filter((v): v is number => v !== null && Number.isFinite(v));
  return values.length > 0 ? Math.max(...values) : null;
}

type Guards = { results: PeerTurnResult[]; stop: () => PeerSteerStopCode | null; baseline: () => number };

/**
 * Collects the run's results after admission until a guard trips (past the USD cap
 * or the wall clock); a trip interrupts the run only when a peer delivery woke it
 * (qa H1). A first result below the baseline means the CLI did not carry the
 * session's earlier total: the baseline falls back to the run's own total at
 * admission (0 when it had none), so the error stays on the stopping side (qa M2).
 */
function guardRun(target: PeerSteerTarget, admission: { baselineUsd: number; runTotalUsd: number | null; maxTurnMs: number }): Guards {
  const results: PeerTurnResult[] = [];
  let stop: PeerSteerStopCode | null = null;
  let baselineUsd = admission.baselineUsd;
  const capUsd = getPeerTurnBudgetUsd(); // the owner's cap as of admission (T-2214)
  const trip = (code: PeerSteerStopCode) => {
    if (stop) return;
    stop = code;
    if (target.peerRun.peerWoken) target.interrupt(code);
  };
  target.peerRun.steerWatches.push({ onResult: (result) => {
    if (stop) return;
    results.push(result);
    const total = result.totalCostUsd;
    if (total === null) return;
    if (results.length === 1 && total < baselineUsd) baselineUsd = admission.runTotalUsd ?? 0;
    if (total - baselineUsd > capUsd) trip('budget_stop');
  } });
  if (Number.isFinite(admission.maxTurnMs)) {
    const timer = setTimeout(() => trip('wall_clock_cap'), admission.maxTurnMs);
    timer.unref?.();
    void target.peerRun.ended.then(() => clearTimeout(timer));
  }
  return { results, stop: () => stop, baseline: () => baselineUsd };
}

export type PeerSteerAdmission = { row: PeerMessageRow; onlyStarter: number | null; wrapped: string; baselineUsd: number; maxTurnMs: number };

/** A bounded wait for push evidence even on an unlimited human turn. Never interrupts the host. */
function awaitPushProof(status: Promise<string>): Promise<PeerSteerSettlement> {
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve('unconfirmed'), 15 * 60_000);
    timer.unref?.();
  });
  return Promise.race([status, expired]).then((settled) => {
    clearTimeout(timer);
    const proof = settled === 'delivered' ? 'proven' : settled === 'rejected' ? 'absent' : 'unknown';
    return { proof, taken: settled !== 'rejected', stop: null, results: [], baselineUsd: 0 };
  });
}

/**
 * Admits one row into the live run, synchronously; null when the run no longer
 * takes it (the row then waits for a resume turn). Admission raises the run's hop
 * (never lowers it) and makes the row the run's chain and parent. The promise
 * settles on a push witness, a refusal, or when the Claude run is over.
 */
export function admitPeerSteer(target: PeerSteerTarget, admission: PeerSteerAdmission): Promise<PeerSteerSettlement> | null {
  const { row, onlyStarter, wrapped, baselineUsd, maxTurnMs } = admission;
  if (!runAcceptsRow(target, row, onlyStarter)) return null;
  const runTotalUsd = target.steer.usage().totalCostUsd;
  let onSettled: (status: string) => void = () => undefined;
  const status = new Promise<string>((resolve) => { onSettled = resolve; });
  const run = target.peerRun;
  // A push transport can write inside enqueue. Its tool restrictions and reply identity must already apply.
  const previous = { peerHop: run.peerHop, chainId: run.chainId, parentId: run.parentId };
  run.peerHop = Math.max(run.peerHop, row.hop);
  run.chainId = row.chain_id;
  run.parentId = row.id;
  const queued = target.steer.enqueue({ clientMsgId: `peer:${row.id}`, senderUserId: row.from_user_id,
    senderName: 'peer', text: '', wrapped, uuid: randomUUID(), peer: { onSettled } });
  if (!queued.ok) { Object.assign(run, previous); return null; }
  if (target.deliveryProof === 'witnessed') {
    const sender = row.from_session_id;
    const prior = run.replyParents.get(sender);
    run.replyParents.set(sender, { parentId: row.id, chainId: row.chain_id });
    return awaitPushProof(status).then((settled) => {
      // A definite transport refusal restores reply routing. The run's maximum hop never decreases.
      if (settled.taken || run.replyParents.get(sender)?.parentId !== row.id) return settled;
      if (prior) run.replyParents.set(sender, prior);
      else run.replyParents.delete(sender);
      if (run.parentId === row.id) { run.parentId = previous.parentId; run.chainId = previous.chainId; }
      return settled;
    });
  }
  const guards = guardRun(target, { baselineUsd, runTotalUsd, maxTurnMs });
  return status.then(async (settled) => {
    const taken = settled !== 'rejected';
    if (taken) await run.ended;
    return { taken, stop: guards.stop(), results: [...guards.results], baselineUsd: guards.baseline() };
  });
}

/** Feeds one top-level result of a run to the rows steered into it. Never throws. */
export function notePeerSteerResult(run: PeerRunState, result: PeerTurnResult): void {
  for (const watch of run.steerWatches) {
    try {
      watch.onResult(result);
    } catch {
      /* one watch must never break the run or the others */
    }
  }
}
