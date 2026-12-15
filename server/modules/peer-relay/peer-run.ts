/**
 * ADR-219 D1 + ح-2 — the relay's per-run state.
 *
 * `relayMode` is computed once per spawn (`native` with one member, `relay`
 * with more) and kept for the run's life, with the `crossSessionInbound` it was
 * launched with. `peerHop` is a run property: 0 for a human-started run, the
 * delivered row's hop for a peer-woken resume turn, raised to a steered row's hop
 * when P2 live steer admits it (T-2208); it never decreases.
 *
 * Also the server-only marker a peer delivery turn carries through the normal
 * dispatch path: a Symbol key cannot arrive over JSON, so no client can set it.
 */

import type { PeerMessageRow } from '@/modules/database/index.js';
import { SESSION_CONTROL_TOOL } from '@/modules/session-control/index.js';

import { PEER_SCHEDULING_TOOLS, modeCategory, type PeerModeCategory } from './peer-policy.js';
import { getPeerTurnBudgetUsd } from './peer-turn-budget.js';
import { relayModeNow, type RelayMode } from './peer-spawn-policy.js';

export { computeRelayMode, relaySdkSettings, type RelayMode } from './peer-spawn-policy.js';

export type PeerRunState = {
  readonly relayMode: RelayMode;
  readonly userId: number | null;
  /** Category of the FINAL mode the SDK gets (settled by settlePeerRunMode before query). */
  modeCategory: PeerModeCategory;
  permissionMode: string;
  /** max(hop) of the rows accepted into this run; 0 for a human run. Never decreases. */
  peerHop: number;
  /** The run was spawned for a peer delivery (a resume turn); false for a human-started run (qa H1). */
  readonly peerWoken: boolean;
  /**
   * Every member other than the starter whose steer this run accepted, the latest last
   * (qa H2/C1; claude-sdk.js wires it to the run's steer controller). Null when the run has no steer.
   */
  foreignSenders: (() => readonly number[]) | null;
  /** Chain of the last row accepted into this run; a send from it continues the chain. */
  chainId: string | null;
  /** Id of the last row accepted into this run (parent of its sends). */
  parentId: string | null;
  sessionId: string | null;
  /** P2 live steer: one watch per peer row admitted into this live run (T-2208). */
  readonly steerWatches: PeerSteerWatch[];
  /** The relay hook is registered on this run's query (false on the no-hook retry path). */
  hookArmed: boolean;
  /** Resolves once the run's message loop is over (markPeerRunEnded): the P2 steer settle point. */
  readonly ended: Promise<void>;
};

const enders = new WeakMap<PeerRunState, () => void>();

/** Marks the run over (claude-sdk.js finally, once the CLI's stream ended). Idempotent. */
export function markPeerRunEnded(run: PeerRunState | null | undefined): void {
  if (run) enders.get(run)?.();
}

/** What a steered row watches on its host run: every top-level result after admission. */
export type PeerSteerWatch = { onResult: (result: PeerTurnResult) => void };

export type PeerRunInput = {
  activeMemberCount: number;
  userId: number | null;
  sessionId: string | null;
  permissionMode: string | null | undefined;
  delivery?: PeerDeliveryTurn | null;
};

/** Creates the run's relay state at spawn. */
export function createPeerRunState(input: PeerRunInput): PeerRunState {
  const permissionMode = input.permissionMode || 'default';
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const run: PeerRunState = {
    relayMode: relayModeNow(input.activeMemberCount),
    userId: Number.isInteger(input.userId) && (input.userId as number) > 0 ? input.userId as number : null,
    modeCategory: modeCategory(permissionMode),
    permissionMode,
    peerHop: input.delivery ? Math.max(1, input.delivery.hop) : 0,
    peerWoken: Boolean(input.delivery),
    foreignSenders: null,
    chainId: input.delivery?.chainId ?? null,
    parentId: input.delivery?.peerMessageId ?? null,
    sessionId: input.sessionId,
    steerWatches: [],
    hookArmed: false,
    ended,
  };
  enders.set(run, end);
  return run;
}

/**
 * qa م-A: re-settles the run's mode to the FINAL one handed to the SDK (after parity
 * and the settings defaultMode), so the sender category is what the CLI really runs.
 */
export function settlePeerRunMode(run: PeerRunState, finalMode: string | null | undefined): void {
  run.permissionMode = finalMode || 'default';
  run.modeCategory = modeCategory(run.permissionMode);
}

/**
 * The ONE member a delivery runs as — identity, Claude tree, quota and cost: the
 * target's spawn owner, for every row (T-2212: another member's row too; the ADR-255
 * "presser" left with the holds). Null ⇒ nobody (the runner refuses, permanently).
 */
export function peerRunUserId(row: Pick<PeerMessageRow, 'to_user_id'>): number | null {
  const userId = row.to_user_id;
  return Number.isSafeInteger(userId) && (userId as number) > 0 ? userId : null;
}

/** Who stands behind a relay send: the member it is attributed to, and every member whose rights it needs. */
export type PeerSenders = { sender: number; writers: number[] };

/**
 * The members behind a relay send from `run` (qa H2, C1). Attribution: the latest other
 * member whose steer joined the run, else the run's user. Admission needs the write
 * right of the run's user AND of every member whose steer joined it, so a steer never
 * lends anyone its rights (no escalation either way). Never throws; null (no identity,
 * the send is refused) when the run has no user or its steer state is unreadable.
 */
export function peerSenders(run: PeerRunState): PeerSenders | null {
  if (run.userId === null) return null;
  let foreign: readonly number[];
  try {
    foreign = run.foreignSenders?.() ?? [];
  } catch {
    return null;
  }
  const valid = foreign.filter((id) => Number.isSafeInteger(id) && id > 0);
  return { sender: valid.at(-1) ?? run.userId, writers: [...new Set([run.userId, ...valid])] };
}

/** Server-only key of the delivery descriptor on dispatch options (never JSON-reachable). */
export const PEER_DELIVERY_TURN = Symbol.for('nassaj.peer-relay.delivery-turn');

export type PeerTurnResult = { subtype: string | null; totalCostUsd: number | null; isError: boolean };

/** What a peer delivery turn asks of the Claude runner. */
export type PeerDeliveryTurn = {
  peerMessageId: string;
  chainId: string;
  hop: number;
  ref: string;
  /** The row's `from_mode`: the final mode of the delivery turn must be in this category (qa ح-A). */
  fromMode: string;
  /** The exact wrapper text, sent as an `isSynthetic` SDK user message. */
  wrapped: string;
  maxBudgetUsd: number;
  disallowedTools: readonly string[];
  /** Set by the runner when it took this descriptor (an unsupported path never sets it). */
  consumed: boolean;
  /** Every top-level `result` of the turn (the last one carries the running total). */
  onResult: (result: PeerTurnResult) => void;
};

/** Builds a delivery descriptor: owner's budget (T-2214), scheduling ban, no session control (ADR-254). */
export function createPeerDeliveryTurn(input: {
  peerMessageId: string; chainId: string; hop: number; ref: string; fromMode: string; wrapped: string;
  onResult: (result: PeerTurnResult) => void;
}): PeerDeliveryTurn {
  return {
    ...input,
    maxBudgetUsd: getPeerTurnBudgetUsd(),
    disallowedTools: [...PEER_SCHEDULING_TOOLS, SESSION_CONTROL_TOOL],
    consumed: false,
  };
}

/** Reads the delivery descriptor from dispatch options; null for every normal turn. */
export function readPeerDeliveryTurn(options: unknown): PeerDeliveryTurn | null {
  if (!options || typeof options !== 'object') return null;
  const value = (options as Record<symbol, unknown>)[PEER_DELIVERY_TURN];
  if (!value || typeof value !== 'object') return null;
  const turn = value as PeerDeliveryTurn;
  return typeof turn.wrapped === 'string' && typeof turn.onResult === 'function' ? turn : null;
}

/** Maps an SDK result message to the fields the charge needs. */
export function toPeerTurnResult(message: Record<string, unknown>): PeerTurnResult {
  const total = message.total_cost_usd;
  return {
    subtype: typeof message.subtype === 'string' ? message.subtype : null,
    totalCostUsd: typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null,
    isError: message.is_error === true,
  };
}
