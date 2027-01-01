import { useEffect } from 'react';

import { readSteerFileRefs } from '../../../shared/session-steer.contract';
import type { SteerDeliveryStatus, SteerEvent } from '../../../shared/session-steer.contract';
import type { ChatMessage } from '../chat/types/types';
import { chatImagesFromRefs } from '../chat/utils/chatImageNote';

import type { TrackedSteerInjection } from './steerDuplicateDetection';

/**
 * Steer clientMsgIds already turned into a local SteerBubble, app-wide.
 *
 * Why module scope and not a component ref: `useSessionSteer` replays the
 * control-events log from its first entry on every mount, and that log lives in
 * WebSocketContext for the whole page life (up to 256 entries). A steered run
 * that continues through background-task notifications emits no `complete`, so
 * its `steer-queued` event stays in the replayed events. A per-mount ref was
 * empty again after a ChatInterface remount, so the replay re-inserted the
 * steer as a second, "queued" bubble — the "steer re-sends itself" report
 * (one server row, two cards). The set must live as long as the log it guards.
 */
const insertedSteerClientMsgIds = new Set<string>();
const MAX_TRACKED_INSERTIONS = 512;

/** Records `clientMsgId` as inserted; false when it already was. */
export function claimSteerInsertion(clientMsgId: string): boolean {
  if (insertedSteerClientMsgIds.has(clientMsgId)) return false;
  insertedSteerClientMsgIds.add(clientMsgId);
  if (insertedSteerClientMsgIds.size > MAX_TRACKED_INSERTIONS) {
    const oldest = insertedSteerClientMsgIds.values().next().value;
    if (oldest !== undefined) insertedSteerClientMsgIds.delete(oldest);
  }
  return true;
}

/** Test-only: forget every recorded insertion. */
export function resetSteerInsertionsForTests(): void {
  insertedSteerClientMsgIds.clear();
}

export interface UseSteerQueuedInsertionArgs {
  events: readonly SteerEvent[];
  sessionId: string | undefined;
  addMessage: (message: ChatMessage) => void;
  /** Feeds isDuplicateSteerInjectionMatch for the live transcript echo. */
  trackedInjections: Map<string, TrackedSteerInjection>;
  /**
   * B-1989: sets the shown bubble's status once the steer is delivered or rejected. `unanswered`
   * (B-2322): the reply ended without answering it, whatever was shown before.
   */
  applyDeliveryStatus: (clientMsgId: string, status: SteerDeliveryStatus, unanswered?: true) => void;
}

/** Latest settled status of each steer in `events` (steer-delivered / steer-rejected), in log order. */
function settledSteerStatuses(events: readonly SteerEvent[]): Map<string, Pick<SteerEvent, 'deliveryStatus' | 'unanswered'>> {
  const statuses = new Map<string, Pick<SteerEvent, 'deliveryStatus' | 'unanswered'>>();
  for (const event of events) {
    if (event.type !== 'steer-queued') statuses.set(event.clientMsgId, event);
  }
  return statuses;
}

/**
 * B-1989: when the steer was sent. A viewer that meets the event late (a log
 * replay on switching back to the session) must not stamp it with its own clock;
 * a frame from a server without `queuedAt` falls back to the arrival time.
 */
export function steerQueuedTime(event: SteerEvent): number {
  const sentAt = event.queuedAt ? Date.parse(event.queuedAt) : Number.NaN;
  return Number.isFinite(sentAt) ? sentAt : Date.now();
}

function steerBubble(event: SteerEvent, sessionId: string | undefined, status: SteerDeliveryStatus): ChatMessage {
  const images = chatImagesFromRefs(event.images);
  const files = readSteerFileRefs(event.files);
  return {
    type: 'user',
    content: event.text ?? '',
    ...(images.length > 0 ? { images } : {}),
    ...(files.length > 0 ? { steerFiles: files } : {}),
    userId: event.sender.userId,
    injected: true,
    deliveryStatus: status,
    steerClientMsgId: event.clientMsgId,
    // T-1904 e2e: a direct name, not dependent on the participant roster
    // having loaded (the "?" avatar when the bubble beat the roster).
    steerSenderDisplayName: event.sender.displayName,
    timestamp: steerQueuedTime(event),
    sessionId,
  };
}

/**
 * T-1903 (ADR-190): shows a live steer at once as a SteerBubble, before the
 * server's history returns it (`injected:true`). Each steer is inserted at most
 * once per page life, whatever the number of mounts or log replays, with its
 * send time and its latest known delivery status (B-1989).
 */
export function useSteerQueuedInsertion({
  events,
  sessionId,
  addMessage,
  trackedInjections,
  applyDeliveryStatus,
}: UseSteerQueuedInsertionArgs): void {
  useEffect(() => {
    const statuses = settledSteerStatuses(events);
    for (const event of events) {
      if (event.type !== 'steer-queued' || (!event.text && !event.images?.length && !event.files?.length)) continue;
      if (!claimSteerInsertion(event.clientMsgId)) continue;
      trackedInjections.set(event.clientMsgId, {
        text: event.text ?? '',
        sessionId: sessionId ?? '',
        at: Date.now(),
      });
      addMessage(steerBubble(event, sessionId, statuses.get(event.clientMsgId)?.deliveryStatus ?? 'queued'));
    }
    for (const [clientMsgId, { deliveryStatus, unanswered }] of statuses) {
      if (unanswered) applyDeliveryStatus(clientMsgId, deliveryStatus, unanswered);
      else applyDeliveryStatus(clientMsgId, deliveryStatus);
    }
  }, [events, addMessage, sessionId, trackedInjections, applyDeliveryStatus]);
}
