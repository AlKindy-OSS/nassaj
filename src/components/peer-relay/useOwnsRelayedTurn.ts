import { usePeerMessagesForSession } from './peerMessageStore';

/**
 * T-2276: the running turn was started by another session's message, in a session the viewer
 * started. It runs on the sender's account, so he is not its starter, yet the server lets him stop
 * it (`relayed_turn_owner`). False while either member is unknown.
 */
export function useOwnsRelayedTurn(sessionId: string | null, ownerUserId: number | null | undefined, viewerUserId: number | null): boolean {
  const messages = usePeerMessagesForSession(sessionId);
  if (viewerUserId == null || ownerUserId !== viewerUserId) return false;
  return messages.some((m) => m.toSessionId === sessionId && m.state === 'delivering' && m.deliveryPath === 'resume');
}
