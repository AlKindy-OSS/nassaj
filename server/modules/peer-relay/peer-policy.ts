/**
 * ADR-219 policy — pure decisions over server-derived facts.
 *
 * A send is queued when its sender can write the target session's project and both
 * sessions run in the SAME permission-mode category, whoever the sender is (T-2212,
 * owner 2026-12-14: no hold, no approval, no trust list); everything else is refused
 * with an explicit reason. Hop is a run property capped at 4; sends have no hourly
 * limit (T-2210) but a session pair has a loop guard and a target a queue cap (P2d).
 * All numbers are provisional (ADR-219 "Estimate").
 */

export const PEER_HOP_MAX = 4;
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
 * (default, dontAsk) are `prompting`.
 */
export type PeerModeCategory = 'bypass' | 'auto' | 'plan' | 'acceptEdits' | 'prompting';

/** Maps a CLI permission mode to its relay category; unknown → prompting. */
export function modeCategory(mode: unknown): PeerModeCategory {
  if (mode === 'bypassPermissions') return 'bypass';
  if (mode === 'auto' || mode === 'plan' || mode === 'acceptEdits') return mode;
  return 'prompting';
}

export type AclFacts = {
  senderUserId: number;
  senderMode: PeerModeCategory;
  /** Strict spawn owner of the target session, null when unresolved. */
  targetUserId: number | null;
  /** Category of the target's recorded effective mode; null when no spawn was recorded. */
  targetMode: PeerModeCategory | null;
  /** The sender may write the target's project (ADR-089 predicate). */
  senderCanWriteTarget: boolean;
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

/** P2d loop guard: more than `perOrderedPair` sends from one session to another within `windowMs` are refused. */
export const PEER_LOOP_GUARD = { perOrderedPair: 6, windowMs: 10 * 60 * 1000 } as const;

/** At most this many rows wait (queued, deferred or delivering) for one target session; the newest beyond is refused. */
export const PEER_TARGET_QUEUE_MAX = 50;

export type IntakeFacts = AclFacts & {
  /** IS_PLATFORM: every session authenticates as the first user, so a target owner cannot be told apart. */
  platform: boolean;
};

export type IntakeRefusalCause = 'unwritable' | 'owner_unknown' | 'cross_user' | 'mode_unknown' | 'mode_mismatch';

export type IntakeVerdict = { kind: 'queue' } | { kind: 'refuse'; cause: IntakeRefusalCause };

/**
 * Intake (T-2212): a sender who can write the target's project is queued like the
 * target's own owner, when both modes are in one category; a null owner is
 * `owner_unknown` (no profile to run the turn on); under IS_PLATFORM another
 * member's send is refused (`cross_user`: owners cannot be told apart there).
 */
export function decideIntake(facts: IntakeFacts): IntakeVerdict {
  if (!facts.senderCanWriteTarget) return { kind: 'refuse', cause: 'unwritable' };
  if (facts.targetUserId === null) return { kind: 'refuse', cause: 'owner_unknown' };
  if (facts.targetUserId !== facts.senderUserId && facts.platform) return { kind: 'refuse', cause: 'cross_user' };
  if (facts.targetMode === null) return { kind: 'refuse', cause: 'mode_unknown' };
  if (facts.targetMode !== facts.senderMode) return { kind: 'refuse', cause: 'mode_mismatch' };
  return { kind: 'queue' };
}
