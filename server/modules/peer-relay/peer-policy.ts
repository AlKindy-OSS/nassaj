/**
 * ADR-219 policy — pure decisions over server-derived facts.
 *
 * A send is queued when its sender can write the target session's project, whoever the
 * sender is (T-2212, owner 2026-12-14: no hold, no approval, no trust list) and whatever
 * the two sessions' permission modes (ADR-280 D1, owner 2026-12-22: the turn runs in the
 * target's own mode); everything else is refused with an explicit reason. Hop is a run property capped at 4; sends have no hourly
 * limit (T-2210) but a session pair has a loop guard and a target a queue cap (P2d).
 * All numbers are provisional (ADR-219 "Estimate").
 */

import { declaredCapabilitiesOf } from '../../../shared/harness-capabilities.contract.js';

import { sessionLabel } from './peer-wire.js';

export const PEER_HOP_MAX = 4;
/** Reserved `from_agent_id` of an automatic reply (ADR-280 §6): written by the server only, never from a caller's value. */
export const PEER_AUTO_REPLY_AGENT = 'nassaj-auto-reply';
const DELIVERY_NOTICE_ID = 'pm_notice_';

/** The id of nassaj's own notice that it could not confirm `rowId`'s delivery: one per message. */
export const deliveryNoticeId = (rowId: string): string => `${DELIVERY_NOTICE_ID}${rowId}`;

/** The row is such a notice: written by nassaj, not left by the session it is about. */
export function isDeliveryNotice(row: { id: string; from_agent_id: string | null }): boolean {
  return row.from_agent_id === PEER_AUTO_REPLY_AGENT && row.id.startsWith(DELIVERY_NOTICE_ID);
}
/**
 * Per-turn USD cap of a peer-woken resume turn (ح-1). The owner sets it (T-2214,
 * owner 2026-12-14); it is read at turn time from `peer-turn-budget.ts`. The
 * default and bounds below stay provisional (ADR-219 "Estimate").
 */
export const PEER_TURN_DEFAULT_BUDGET_USD = 5;
export const PEER_TURN_BUDGET_MIN_USD = 0.5;
export const PEER_TURN_BUDGET_MAX_USD = 50;

/** Clamps a finite USD cap into the allowed range; a non-finite value is the default. */
export function clampPeerTurnBudgetUsd(value: number): number {
  if (!Number.isFinite(value)) return PEER_TURN_DEFAULT_BUDGET_USD;
  return Math.min(Math.max(value, PEER_TURN_BUDGET_MIN_USD), PEER_TURN_BUDGET_MAX_USD);
}

/** Tools a peer-woken turn may never call (ح-2 a). */
export const PEER_SCHEDULING_TOOLS = ['CronCreate', 'ScheduleWakeup', 'RemoteTrigger', 'Workflow'] as const;

/**
 * Permission-mode category (the `from-mode` attribute). `bypassPermissions`
 * runs tools without asking; `auto` lets a classifier decide; `plan` cannot act;
 * `acceptEdits` writes files without asking (qa م-1); the asking modes
 * (default, dontAsk) are `prompting`. `asks_sometimes` is a Codex run with full access
 * that asks on request: most of its commands run without a prompt (ADR-280).
 */
export type PeerModeCategory = 'bypass' | 'auto' | 'plan' | 'acceptEdits' | 'prompting' | 'asks_sometimes';

/** Maps a CLI permission mode to its relay category; unknown → prompting. */
export function modeCategory(mode: unknown): PeerModeCategory {
  if (mode === 'bypassPermissions') return 'bypass';
  if (mode === 'auto' || mode === 'plan' || mode === 'acceptEdits') return mode;
  return 'prompting';
}

/** ADR-280 §7: NASSAJ_PEER_RELAY_CROSS_HARNESS=0 leaves the relay to Claude sessions only. */
export function isCrossHarnessRelayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NASSAJ_PEER_RELAY_CROSS_HARNESS !== '0';
}

/**
 * Why sessions of this harness cannot receive a relayed message, or null when they can.
 * The ONE capability check (list marks, intake and the delivery gate read it), over the
 * `relay` cell of the harness capability matrix and the kill switch.
 */
export function peerReceiveBlocker(provider: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const receive = declaredCapabilitiesOf(provider)?.relay.receive ?? 'none';
  const receives = receive === 'native' || (receive === 'cross_harness' && isCrossHarnessRelayEnabled(env));
  return receives ? null : `delivery to ${sessionLabel(provider)} sessions is not available`;
}

export type AclFacts = {
  senderUserId: number;
  /** Strict spawn owner of the target session, null when unresolved. */
  targetUserId: number | null;
  /** Everyone behind the sending run can see the target session (read access). */
  senderCanSeeTarget: boolean;
  /** Every member behind the message was added to the target's project (T-2276, owner 2026-12-23). */
  sendersInProject: boolean;
};

/** The effective hop a send is computed from: max(agent origin hop, run hop) (ح-2 b, c). */
export function effectiveHop(runPeerHop: number, agentOriginHop: number): number {
  return Math.max(0, runPeerHop, agentOriginHop);
}

/** The hop a new send gets, or null when it would exceed the cap. */
export function nextHop(effective: number): number | null {
  const hop = effective + 1;
  return hop > PEER_HOP_MAX ? null : hop;
}

/** True while scheduling tools must be denied (a peer-woken run, or an agent born in one). */
export function schedulingDenied(effective: number): boolean {
  return effective > 0;
}

/** Charge of a peer turn: last total minus the baseline, clamped at ≥ 0; null when unmeasurable. */
export function chargeFromTotals(lastTotal: number | null, baseline: number | null): number | null {
  if (lastTotal === null || !Number.isFinite(lastTotal) || baseline === null || !Number.isFinite(baseline)) return null;
  const delta = lastTotal - baseline;
  return delta >= 0 ? delta : null;
}

/** A row parked after a Stop (or a close) that no human released within this time fails `parked_expired` (L5). */
export const PEER_PARKED_TTL_MS = 72 * 60 * 60 * 1000;

/** ADR-280 D2: a message answers one the stopped session sent its sender at most this long before. */
export const PEER_REPLY_WINDOW_MS = 72 * 60 * 60 * 1000;
/** ADR-280 D2: a reply wakes a stopped session no sooner than this after the Stop. */
export const PEER_REPLY_WAKE_DELAY_MS = 60 * 1000;
/** B-2322: once a reply a person joined ended at its spend limit, the session's waiting rows let him go first for this long. */
export const PEER_SPEND_LIMIT_HOLD_MS = 10 * 60 * 1000;

/** P2d loop guard: more than `perOrderedPair` sends from one session to another within `windowMs` are refused. */
export const PEER_LOOP_GUARD = { perOrderedPair: 6, windowMs: 10 * 60 * 1000 } as const;

/** At most this many rows wait (queued, deferred or delivering) for one target session; the newest beyond is refused. */
export const PEER_TARGET_QUEUE_MAX = 50;
/** A reply is counted against the rows that are not held (they never hide the answer a session waits for), up to this total. */
export const PEER_TARGET_QUEUE_HARD_MAX = 2 * PEER_TARGET_QUEUE_MAX;

/** Why a target's owner cannot be the one its delivery runs for (ADR-280 §5, relay-adapters.ts). */
export type TargetOwnerBlocker = 'owner_unknown' | 'owner_inferred' | 'not_in_owner_store';

export type IntakeFacts = AclFacts & {
  /** What stands against running the delivery for the target's owner; absent ⇒ nothing. */
  ownerBlocker?: TargetOwnerBlocker | null;
  /** IS_PLATFORM: every session authenticates as the first user, so a target owner cannot be told apart. */
  platform: boolean;
};

/** A member behind the message was not added to the target's project: refused on every path, whoever's account it would run on. */
export const PEER_NOT_IN_PROJECT = 'sender_not_in_project';

export type IntakeRefusalCause = 'not_visible' | TargetOwnerBlocker | 'cross_user' | typeof PEER_NOT_IN_PROJECT;

export type IntakeVerdict = { kind: 'queue' } | { kind: 'refuse'; cause: IntakeRefusalCause };

/**
 * Intake (T-2212): a sender who can write the target's project is queued like the
 * target's own owner; a null owner is
 * `owner_unknown` (no profile to run the turn on), and an owner the delivery cannot run
 * for is refused with that reason; under IS_PLATFORM another
 * member's send is refused (`cross_user`: owners cannot be told apart there). Owner rule of
 * 2026-12-23 (T-2276): a member not added to that project never writes there through the relay.
 */
export function decideIntake(facts: IntakeFacts): IntakeVerdict {
  if (!facts.senderCanSeeTarget) return { kind: 'refuse', cause: 'not_visible' };
  if (!facts.sendersInProject) return { kind: 'refuse', cause: PEER_NOT_IN_PROJECT };
  if (facts.targetUserId === null) return { kind: 'refuse', cause: 'owner_unknown' };
  if (facts.ownerBlocker) return { kind: 'refuse', cause: facts.ownerBlocker };
  if (facts.targetUserId !== facts.senderUserId && facts.platform) return { kind: 'refuse', cause: 'cross_user' };
  return { kind: 'queue' };
}
