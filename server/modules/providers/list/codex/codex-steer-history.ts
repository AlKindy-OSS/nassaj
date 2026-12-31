/**
 * codex-steer-history (B-2038 D9): stamps the Codex rollout user messages that
 * are mid-turn steers, so a reloaded chat shows the sender's steer bubble the
 * way Claude's history does (T-1903, B-1697).
 *
 * Identity is the ingress row's payload hash: the rollout canonical form
 * (`codexReceiptPayloadHash(text, image data URLs)`), the same hash the steer
 * adapter stored at admission. Text is never parsed for identity; a look-alike
 * wrapper without a row stays an ordinary message. A steer found in the rollout
 * was delivered, whatever its live status was.
 *
 * The hash alone is not enough (identical text recurs), so a row matches only a
 * message of its thread (rows are per session) recorded inside its run window:
 * not before the steer was admitted, and not after a later run of the thread began.
 */
import type { NormalizedMessage } from '@/shared/types.js';

import { codexReceiptPayloadHash } from './codex-receipt-proof.js';

/** The ingress row fields history needs (listSteerBySession). */
export type CodexSteerHistoryRow = {
  clientMsgId: string; userId: number; payloadSha256: string; text: string; deliveryStatus: string;
  /** The steer run that admitted it (one nassaj run of this thread; runs of a thread never overlap). */
  turnId: string;
  images?: ReadonlyArray<{ bucket: string; name: string }>;
  files?: ReadonlyArray<{ name: string; size: number }>;
  createdAt?: string;
};

/** Rollout time may trail the admission clock by rounding only (same host); this absorbs it. */
const ADMISSION_SKEW_MS = 1_000;

/** A row with the time window its steer could have reached the rollout in. */
type WindowedRow = { row: CodexSteerHistoryRow; from: number; until: number };

/** The rollout-canonical hash of a history user message, or null when it cannot be computed. */
function messageHash(message: NormalizedMessage): string | null {
  // An ordinary ingress match has already restored the typed text, not the rollout bytes.
  if (message.coordinationLevel !== undefined) return null;
  if (message.kind !== 'text' || message.role !== 'user' || typeof message.content !== 'string' || message.imagesOmitted) return null;
  return codexReceiptPayloadHash(message.content, Array.isArray(message.images) ? message.images : []);
}

/**
 * Each row's window: from its admission (less the skew) until the first steer of a
 * LATER run of the thread was admitted. A run of the thread had ended by then, so
 * its steers cannot be in the rollout after that point. Rows without a valid
 * admission time get no window (never matched).
 */
function windowedRows(rows: readonly CodexSteerHistoryRow[]): Map<string, WindowedRow[]> {
  const timed = rows.flatMap(row => {
    const at = Date.parse(row.createdAt ?? '');
    return row.deliveryStatus !== 'rejected' && Number.isFinite(at) ? [{ row, at }] : [];
  });
  const lastOfRun = new Map<string, number>();
  for (const { row, at } of timed) lastOfRun.set(row.turnId, Math.max(lastOfRun.get(row.turnId) ?? at, at));
  // Admission times in order: a run's window closes at the first admission after its last one by another run.
  const ordered = [...timed].sort((a, b) => a.at - b.at);
  const untilOfRun = new Map<string, number>();
  for (const [run, last] of lastOfRun) {
    untilOfRun.set(run, ordered.find(other => other.at > last && other.row.turnId !== run)?.at ?? Infinity);
  }
  const byHash = new Map<string, WindowedRow[]>();
  for (const { row, at } of timed) {
    const entry = { row, from: at - ADMISSION_SKEW_MS, until: untilOfRun.get(row.turnId)! };
    byHash.set(row.payloadSha256, [...(byHash.get(row.payloadSha256) ?? []), entry]);
  }
  return byHash;
}

function stamp(message: NormalizedMessage, row: CodexSteerHistoryRow): void {
  message.injected = true;
  message.userId = row.userId;
  message.content = row.text;
  message.deliveryStatus = 'delivered';
  message.steerClientMsgId = row.clientMsgId;
  if (row.images?.length) message.images = row.images.map(({ bucket, name }) => ({ bucket, name }));
  else delete message.images;
  if (row.files?.length) message.steerFiles = row.files.map(({ name, size }) => ({ name, size }));
  if (row.createdAt && !Number.isNaN(Date.parse(row.createdAt))) message.queuedAt = row.createdAt;
}

/**
 * Stamps every user message whose hash matches an unused steer row whose run
 * window contains the message's rollout time (the earliest such row first).
 * A message without a usable time is never stamped. Never throws.
 */
export function applyCodexSteerInjections(messages: NormalizedMessage[], rows: readonly CodexSteerHistoryRow[]): NormalizedMessage[] {
  const byHash = windowedRows(rows);
  if (byHash.size === 0) return messages;
  for (const message of messages) {
    const hash = messageHash(message);
    const candidates = hash ? byHash.get(hash) : undefined;
    const at = Date.parse(message.timestamp ?? '');
    if (!candidates || !Number.isFinite(at)) continue;
    const index = candidates.findIndex(entry => entry.from <= at && at < entry.until);
    if (index < 0) continue;
    const [{ row }] = candidates.splice(index, 1);
    stamp(message, row);
  }
  return messages;
}
