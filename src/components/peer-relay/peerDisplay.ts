import type { ChatMessage } from '../chat/types/types';

import type { PeerMessageView } from './peerMessageStore';

/** What a viewer sees: display states folded from the server's state, cause and delivery path. */
export type PeerDisplayState = 'queued' | 'deferred' | 'parked' | 'delivering' | 'joined' | 'delivered' | 'refused'
  | 'failed';

/** Causes of a `queued` row that still read as plainly queued (a restart, a human's release, qa L4). */
const PLAIN_QUEUED_CAUSES = new Set(['repaired_requeue', 'released_by_human']);
/** Current queue conditions explain the wait without turning it into a deferral. */
const WAIT_CAUSES = new Set(['wait_busy', 'wait_unavailable', 'wait_ready', 'wait_account']);
/** Causes of a row parked until a member writes in the target again (T-2208 Stop, qa M3 close, ADR-280 D2). */
const PARKED_CAUSES = new Set(['parked_after_stop', 'parked_session_closed']);

/** Queue metadata can outlive a claim. Keep only the reason applicable to the current state. */
export function peerDisplayCause(message: PeerMessageView, state: PeerDisplayState): string | null {
  const { cause } = message;
  if (!cause || state === 'joined' || PLAIN_QUEUED_CAUSES.has(cause)) return null;
  if (WAIT_CAUSES.has(cause)) return state === 'queued' ? cause : null;
  if (state === 'delivered' && cause === 'repaired') return null;
  if (message.bodyPurged && cause === 'session_deleted') return null;
  return cause;
}

function queuedDisplay(cause: string | null): PeerDisplayState {
  if (!cause || PLAIN_QUEUED_CAUSES.has(cause) || WAIT_CAUSES.has(cause)) return 'queued';
  return PARKED_CAUSES.has(cause) ? 'parked' : 'deferred';
}

/**
 * Folds the server state into the display state. A `queued` row carrying a retry cause
 * is a retry after a deferral (maintenance drain, a turn that did not start), so it
 * reads as deferred, like `deferred_quota`; a parked one reads as parked. A row
 * that joined the target's running turn (steer) reads as joined, not delivering:
 * it stays `delivering` until that turn ends, which may be hours (qa L4).
 */
export function peerDisplayState(message: Pick<PeerMessageView, 'state' | 'cause' | 'deliveryPath'>): PeerDisplayState {
  switch (message.state) {
    case 'deferred_quota': return 'deferred';
    case 'queued': return queuedDisplay(message.cause);
    case 'delivering': return message.deliveryPath === 'steer' ? 'joined' : 'delivering';
    default: return message.state;
  }
}

/**
 * ADR-219 S1: the first reply row of a live delivery turn. The id comes from
 * the server's delivery clientMsgId and must name a peer message the relay
 * frame addressed to this session; the user-role echo never counts.
 */
export function isPeerTurnStart(
  message: ChatMessage, prev: ChatMessage | null, inboundIds: ReadonlySet<string>,
): boolean {
  const id = message.peerDeliveryId;
  if (message.type === 'user' || !id || !inboundIds.has(id)) return false;
  return !(prev && prev.type !== 'user' && prev.peerDeliveryId === id);
}

/** Short local time of an epoch-ms instant, or null when it is not a valid date. */
export const timeOf = (ms: number, locale: string): string | null => {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
};
