/**
 * B-2278 — what each recent message looked like in the composer when it left, so a message
 * the server refuses before it starts comes back whole, attachments included. In memory
 * only: after a reload the outbox card is the copy.
 */
import { createClientMsgId, recordOutboxEntryDurably, type OutboxEntry } from './messageOutbox';

export type SentSnapshot = { draftKey: string | null; text: string; images: File[]; files: File[] };

const MAX_SNAPSHOTS = 20;
const snapshots = new Map<string, SentSnapshot>();

/** Remembers a message as it left the composer. */
export function rememberSent(clientMsgId: string, snapshot: SentSnapshot): void {
  snapshots.set(clientMsgId, snapshot);
  if (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value as string);
}

/** What the message looked like when it left, if this page sent it. */
export const readSent = (clientMsgId: string): SentSnapshot | null => snapshots.get(clientMsgId) ?? null;

if (typeof window !== 'undefined') {
  window.addEventListener('auth:identity-changing', () => snapshots.clear());
}

/**
 * Puts a refused message back as a failed card when the composer could not take it, because
 * it already holds newer text. The message never started, so the card gets an id of its own.
 */
export function keepRefusedAsCard(entry: OutboxEntry, reasonCode: string | null): void {
  void recordOutboxEntryDurably({
    id: createClientMsgId(), projectId: entry.projectId, sessionId: entry.sessionId, text: entry.text,
    images: readSent(entry.id)?.images, fileNames: entry.fileNames, intent: entry.intent,
    historyEligibility: entry.historyEligibility, status: 'failed', reasonCode,
  });
}
