/**
 * ADR-219 P2 (T-2208, owner 2026-12-14) — park after a Stop.
 *
 * When a member stops a turn of a session with the Stop control, or a member's agent
 * stops it with `control_sessions` (qa M3), only an answer may restart that session on
 * its own (ADR-280 D2, owner 2026-12-22): a REPLY to a message it sent wakes it once
 * PEER_REPLY_WAKE_DELAY_MS passed since the Stop. Every other row to it is parked
 * (`queued`, cause `parked_after_stop`, never due), waiting or sent later, and a row in
 * flight at the Stop, reply or not, is parked when it settles unproven. One
 * cause for both: a release that does not know a cause would never release its rows.
 * A wake does not clear the mark. A Stop that stopped nothing parks
 * nothing (qa L2: the caller undoes the park). The next INTERACTIVE human turn in
 * that session (a signed-in member, `session` or `device_session`; never a scheduled
 * message or the agent API, qa L1) releases them. Stops by a guard (USD cap,
 * wall-clock cap, drain, a run fence) never park. A row parked for 72 h expires
 * (dispatcher sweep, qa L5). A closed session parks its rows at the gate (qa M3).
 *
 * The mark is the time of the Stop, persisted on the session's mode records
 * (`peer_parked_at`), so a restart keeps the session stopped even when nothing was
 * waiting; the in-memory mark covers a session with no single owner. Never throws.
 *
 * B-2322: the end of a reply a person had joined, at its spend limit, holds the session's rows too,
 * for PEER_SPEND_LIMIT_HOLD_MS or until such a turn starts. Nothing is parked: each row tried in that
 * time is deferred to its end, attempts unchanged. The hold itself is in memory: after a restart, rows
 * already deferred keep that time (a person's turn no longer brings them forward) and new ones are not held.
 */

// eslint-disable-next-line boundaries/dependencies -- ADR-219: the relay's own table as a leaf (see peer-relay.service.ts).
import { peerMessagesDb, type PeerMessageRow } from '@/modules/database/repositories/peer-messages.db.js';
import { isVerifiedActorKind } from '@/shared/verified-actor-kinds.js';

import { PEER_REPLY_WAKE_DELAY_MS, PEER_REPLY_WINDOW_MS, PEER_SPEND_LIMIT_HOLD_MS } from './peer-policy.js';
import type { PeerStopHold } from './peer-dispatcher.js';
import { peerRelayDeps, publishPeerMessage } from './peer-relay.service.js';

/** Session id → time of its Stop. */
const stoppedSessions = new Map<string, number>();
/** Session id → until when its rows stay behind a person, its reply having ended at the spend limit (B-2322). */
const spendLimitHolds = new Map<string, number>();
const VIEW_LIMIT = 200;

/** Republishes the session's waiting rows so both sides see the new cause. */
function publishWaiting(sessionId: string): void {
  for (const row of peerMessagesDb.listForSession(sessionId, VIEW_LIMIT)) {
    if (row.to_session_id === sessionId && row.state === 'queued') publishPeerMessage(row);
  }
}

function logFailure(msg: string, sessionId: string, error: unknown): void {
  console.error(JSON.stringify({ level: 'error', msg, component: 'peer-relay', sessionId,
    error: error instanceof Error ? error.message : String(error) }));
}

/** When `sessionId` was stopped, or null. Throws on a database fault. */
function stoppedAtOf(sessionId: string): number | null {
  return stoppedSessions.get(sessionId) ?? peerMessagesDb.sessionParkedAt(sessionId);
}

/** When the spend-limit hold on `sessionId` ends, or null when there is none (any more). */
function spendLimitHoldEnd(sessionId: string): number | null {
  const until = spendLimitHolds.get(sessionId);
  if (until === undefined || until > peerRelayDeps().now()) return until ?? null;
  spendLimitHolds.delete(sessionId);
  return null;
}

/** A reply a person had joined in `sessionId` is ending at its spend limit: the session's rows let him go first (B-2322). */
export function holdPeerRowsAfterSpendLimit(sessionId: string): void {
  spendLimitHolds.set(sessionId, peerRelayDeps().now() + PEER_SPEND_LIMIT_HOLD_MS);
}

/** Undoes one park (the Stop stopped nothing): clears the mark and frees exactly the rows it parked. */
function undoPark(sessionId: string, parkedIds: readonly string[]): void {
  stoppedSessions.delete(sessionId);
  try {
    peerMessagesDb.setSessionParked(sessionId, null);
    if (peerMessagesDb.releaseParked(sessionId, peerRelayDeps().now(), { ids: parkedIds }) > 0) {
      publishWaiting(sessionId);
      peerRelayDeps().kickDispatcher();
    }
  } catch (error) {
    logFailure('peer park undo failed', sessionId, error);
  }
}

/** Undoes the later of two Stops: the session stays stopped since the earlier one. */
function restoreMark(sessionId: string, stoppedAt: number | null): void {
  if (stoppedAt === null) stoppedSessions.delete(sessionId);
  else stoppedSessions.set(sessionId, stoppedAt);
  try {
    peerMessagesDb.setSessionParked(sessionId, stoppedAt);
  } catch (error) {
    logFailure('peer park undo failed', sessionId, error);
  }
}

/**
 * A member (or their agent) is stopping a turn of `sessionId`: parks its waiting peer
 * rows BEFORE the stop (no relay pass can claim in between). Returns the undo the
 * caller runs when the stop stopped nothing (a session already parked stays parked).
 */
export function parkPeerRowsAfterHumanStop(sessionId: string): () => void {
  if (!sessionId) return () => undefined;
  const wasParked = isPeerSessionParked(sessionId);
  const now = peerRelayDeps().now();
  let previous: number | null = null;
  let parkedIds: string[] = [];
  try {
    previous = stoppedAtOf(sessionId);
    stoppedSessions.set(sessionId, now);
    peerMessagesDb.setSessionParked(sessionId, now);
    parkedIds = peerMessagesDb.parkForSession(sessionId, now, (row) => !peerMessagesDb.isWakeReply(row, PEER_REPLY_WINDOW_MS));
    if (parkedIds.length > 0) publishWaiting(sessionId);
  } catch (error) {
    stoppedSessions.set(sessionId, now);
    logFailure('peer park failed', sessionId, error);
  }
  return () => { if (wasParked) restoreMark(sessionId, previous); else undoPark(sessionId, parkedIds); };
}

/** A Stop pressed while the conversation still had its launch's temporary id, moved to its own (Antigravity's first turn). */
export function carryPeerStop(fromSessionId: string, toSessionId: string): void {
  try {
    const stoppedAt = stoppedAtOf(fromSessionId);
    if (stoppedAt === null) return;
    restoreMark(toSessionId, stoppedAt);
    restoreMark(fromSessionId, null);
  } catch (error) {
    logFailure('peer stop carry failed', toSessionId, error);
  }
}

/** Releases what the Stop or the spend limit held (parked rows, and rows timed to wake the session); the count of parked ones. */
function releaseParkedPeerRows(sessionId: string, turnStartedAtMs: number): number {
  if (!sessionId) return 0;
  try {
    const stoppedAt = stoppedAtOf(sessionId);
    if (stoppedAt !== null && stoppedAt >= turnStartedAtMs) return 0;
    stoppedSessions.delete(sessionId);
    peerMessagesDb.setSessionParked(sessionId, null);
    const now = peerRelayDeps().now();
    const released = peerMessagesDb.releaseParked(sessionId, now);
    const wakeTimes = [stoppedAt === null ? null : stoppedAt + PEER_REPLY_WAKE_DELAY_MS, spendLimitHoldEnd(sessionId)];
    spendLimitHolds.delete(sessionId);
    const waiting = wakeTimes.reduce<number>((count, wakeAt) =>
      (wakeAt === null ? count : count + peerMessagesDb.releaseWaiting(sessionId, wakeAt, now)), 0);
    if (released + waiting > 0) {
      publishWaiting(sessionId);
      peerRelayDeps().kickDispatcher();
    }
    return released;
  } catch (error) {
    logFailure('peer release failed', sessionId, error);
    return 0;
  }
}

/**
 * The provider accepted a turn in `sessionId` on `principal` (the shared step of every
 * harness, chat-websocket dispatch): only an interactive signed-in member's turn releases
 * (qa L1), and never a Stop pressed after that turn began (`turnStartedAtMs`). The count of
 * parked rows released.
 */
export function releaseParkedPeerRowsForTurn(sessionId: string, principal: unknown,
  turnStartedAtMs: number = Number.POSITIVE_INFINITY): number {
  const kind = principal && typeof principal === 'object' ? (principal as { authenticationKind?: unknown }).authenticationKind : null;
  return isVerifiedActorKind(kind) ? releaseParkedPeerRows(sessionId, turnStartedAtMs) : 0;
}

/** True while a member's Stop on `sessionId` has not been followed by a human turn there. */
export function isPeerSessionParked(sessionId: string): boolean {
  try {
    return stoppedAtOf(sessionId) !== null || peerMessagesDb.hasParked(sessionId);
  } catch {
    return false;
  }
}

/**
 * What the target's Stop, or its reply's end at the spend limit, means for `row`; null when
 * neither holds it: the time of the Stop (null without one, or when only parked rows remain),
 * and when the row may wake the session or null when it waits for a member. Never throws.
 */
export function peerStopHold(row: PeerMessageRow): PeerStopHold | null {
  const sessionId = row.to_session_id;
  try {
    const stoppedAt = stoppedAtOf(sessionId);
    const heldUntil = spendLimitHoldEnd(sessionId);
    if (stoppedAt === null) {
      if (peerMessagesDb.hasParked(sessionId)) return { stoppedAt: null, wakeAt: null };
      return heldUntil === null ? null : { stoppedAt: null, wakeAt: heldUntil };
    }
    return { stoppedAt, wakeAt: peerMessagesDb.isWakeReply(row, PEER_REPLY_WINDOW_MS)
      ? Math.max(stoppedAt + PEER_REPLY_WAKE_DELAY_MS, heldUntil ?? 0) : null };
  } catch (error) {
    logFailure('peer stop check failed', sessionId, error);
    return { stoppedAt: null, wakeAt: null };
  }
}

/** Test seam: forgets the in-memory marks (as a restart does; the persisted marker stays). */
export function resetPeerParkForTests(): void {
  stoppedSessions.clear();
  spendLimitHolds.clear();
}
