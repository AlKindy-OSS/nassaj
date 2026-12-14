/**
 * ADR-219 P2 (T-2208, owner 2026-12-14) — park after a Stop.
 *
 * When a member stops a turn of a session with the Stop control, or a member's agent
 * stops it with `control_sessions` (qa M3), no relayed message may restart that
 * session on its own: every waiting row to it is parked (`queued`, cause
 * `parked_after_stop`, never due), a row still in flight is parked when it settles
 * unproven, and rows sent later wait behind them. A Stop that stopped nothing parks
 * nothing (qa L2: the caller undoes the park). The next INTERACTIVE human turn in
 * that session (a signed-in member, `session` or `device_session`; never a scheduled
 * message or the agent API, qa L1) releases them. Stops by a guard (USD cap,
 * wall-clock cap, drain, a run fence) never park. A row parked for 72 h expires
 * (dispatcher sweep, qa L5). A closed session parks its rows at the gate (qa M3).
 *
 * The mark is persisted on the session's mode records (`peer_parked_at`), so a
 * restart keeps the session parked even when nothing was waiting at the Stop; the
 * in-memory mark covers a session with no mode record. Never throws.
 */

// eslint-disable-next-line boundaries/dependencies -- ADR-219: the relay's own table as a leaf (see peer-relay.service.ts).
import { peerMessagesDb } from '@/modules/database/repositories/peer-messages.db.js';
import { isVerifiedActorKind } from '@/shared/verified-actor-kinds.js';

import { peerRelayDeps, publishPeerMessage } from './peer-relay.service.js';

const stoppedSessions = new Set<string>();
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

/**
 * A member (or their agent) is stopping a turn of `sessionId`: parks its waiting peer
 * rows BEFORE the stop (no relay pass can claim in between). Returns the undo the
 * caller runs when the stop stopped nothing (a session already parked stays parked).
 */
export function parkPeerRowsAfterHumanStop(sessionId: string): () => void {
  if (!sessionId) return () => undefined;
  const wasParked = isPeerSessionParked(sessionId);
  stoppedSessions.add(sessionId);
  let parkedIds: string[] = [];
  try {
    const now = peerRelayDeps().now();
    peerMessagesDb.setSessionParked(sessionId, now);
    parkedIds = peerMessagesDb.parkForSession(sessionId, now);
    if (parkedIds.length > 0) publishWaiting(sessionId);
  } catch (error) {
    logFailure('peer park failed', sessionId, error);
  }
  return () => { if (!wasParked) undoPark(sessionId, parkedIds); };
}

/** Releases the session's parked rows and wakes the dispatcher; the count released. */
function releaseParkedPeerRows(sessionId: string): number {
  if (!sessionId) return 0;
  stoppedSessions.delete(sessionId);
  try {
    peerMessagesDb.setSessionParked(sessionId, null);
    const released = peerMessagesDb.releaseParked(sessionId, peerRelayDeps().now());
    if (released > 0) {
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
 * A human turn started in `sessionId` on `principal`: only an interactive signed-in
 * member's turn releases the parked rows (qa L1); the count released.
 */
export function releaseParkedPeerRowsForTurn(sessionId: string, principal: unknown): number {
  const kind = principal && typeof principal === 'object' ? (principal as { authenticationKind?: unknown }).authenticationKind : null;
  return isVerifiedActorKind(kind) ? releaseParkedPeerRows(sessionId) : 0;
}

/** True while a member's Stop on `sessionId` has not been followed by a human turn there. */
export function isPeerSessionParked(sessionId: string): boolean {
  if (stoppedSessions.has(sessionId)) return true;
  try {
    return peerMessagesDb.isSessionParked(sessionId) || peerMessagesDb.hasParked(sessionId);
  } catch {
    return false;
  }
}

/** Test seam: forgets the in-memory marks (as a restart does; the persisted marker stays). */
export function resetPeerParkForTests(): void {
  stoppedSessions.clear();
}
