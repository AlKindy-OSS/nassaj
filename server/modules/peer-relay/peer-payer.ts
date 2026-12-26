/**
 * ADR-219 P2, T-2276 (owner 2026-12-23) — whose account a relayed message runs on: its PAYER's,
 * the member whose account the sending run is on. `from_user_id` stays who it is attributed to
 * (after a steer, the steerer) and `to_user_id` the target session's owner.
 *
 * A conversation only its creator can continue still runs on the owner's account; the send
 * result says so. A member's own problem (no linked account) never moves the cost to another.
 * Who may send at all is a different question, asked first and for every path: the relay's
 * `isProjectMember` (peer-relay.service.ts).
 */

import { sessionsDb, type PeerMessageRow } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-219: the relay's own table as a leaf (see peer-relay.service.ts).
import { peerMessagesDb } from '@/modules/database/repositories/peer-messages.db.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-173: the one switch of shared writing, as a leaf (no provider graph).
import { isSharedSessionWritingEnabled } from '@/modules/providers/list/claude/shared-session-writing-flag.js';
import { parseLocalEnginePin } from '@/services/isolation/local-engine-pin.js';

import { sharedWritingOf } from '../../../shared/harness-capabilities.contract.js';

import type { PeerRunState } from './peer-run.js';

/** The member a delivery runs as; `onlyStarter`: the one member whose live turn it may join (null: today's consent rule). */
export type DeliveryAccount = { userId: number | null; onlyStarter: number | null };

/**
 * Who pays for a message `run` sends to `targetSessionId`: the run's own member, or, when it goes
 * back to a session whose message the run took, whoever paid for that one (null included).
 */
export function payerOf(run: PeerRunState, targetSessionId: string): number | null {
  const { parentId } = run.replyParents.get(targetSessionId) ?? run;
  const parent = parentId ? peerMessagesDb.get(parentId) : undefined;
  return parent?.from_session_id === targetSessionId ? parent.run_user_id : run.userId;
}

/**
 * Nobody but its creator can continue this conversation: its harness keeps it in his own store
 * (OpenCode, Antigravity), it runs on his local model server, or shared writing is switched off.
 */
function onlyOwnerContinues(sessionId: string): boolean {
  return !isSharedSessionWritingEnabled()
    || sharedWritingOf(sessionsDb.getSessionById(sessionId)?.provider) !== 'supported'
    || parseLocalEnginePin(sessionsDb.getSessionEnginePin(sessionId)?.engine) !== null;
}

/** Whose account a row runs on. A null payer (a row queued by an older build): the session's owner, as then. */
export function deliveryAccount(row: Pick<PeerMessageRow, 'run_user_id' | 'to_user_id' | 'to_session_id'>): DeliveryAccount {
  const payer = row.run_user_id;
  if (payer === null || (payer !== row.to_user_id && onlyOwnerContinues(row.to_session_id))) {
    return { userId: row.to_user_id, onlyStarter: null };
  }
  return { userId: payer, onlyStarter: payer };
}
