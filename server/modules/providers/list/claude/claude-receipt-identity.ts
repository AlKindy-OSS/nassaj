import { createHash, randomUUID } from 'node:crypto';

import type { FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import { messageCoordinationDb } from '@/modules/database/index.js';
import { readVendorReceiptInvocation } from '@/modules/providers/shared/vendor/vendor-receipt-identity.js';

import type { HistoryReadLease } from '../../services/history-budget.service.js';

const MAX_BYTES = 1024 * 1024;
const MAX_BLOCKS = 64;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
type ObjectRow = Record<string, any>;
type NativeReceipt = { uuid: string; payloadSha256: string; messageIds: string[] };
const histories = new WeakMap<FetchHistoryResult, readonly NativeReceipt[]>();

/** Version 1: ordered text blocks, each tagged and UTF-8 length-prefixed; images are unsupported. */
export function claudeTextPayloadHash(content: unknown): string | null {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > MAX_BLOCKS) return null;
  const hash = createHash('sha256').update('nassaj:claude:text-payload:v1\0');
  let bytes = 0;
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || Object.keys(block).sort().join(',') !== 'text,type'
      || block.type !== 'text' || typeof block.text !== 'string' || !block.text.length || !block.text.isWellFormed()) return null;
    const length = Buffer.byteLength(block.text);
    bytes += length;
    if (bytes > MAX_BYTES) return null;
    const size = Buffer.alloc(4); size.writeUInt32BE(length);
    hash.update('text\0').update(size).update(block.text);
  }
  return hash.digest('hex');
}

/**
 * ADR-219: how a message on the streaming input is marked. A human prompt (and
 * every member's mid-turn steer) is stamped `origin: {kind: 'human'}`; a peer relay
 * delivery (resume turn or live steer) is an `isSynthetic` message with no origin
 * (the CLI frames it as non-user input).
 */
function firstMessageMarks(synthetic: boolean | undefined): Record<string, unknown> {
  return synthetic ? { isSynthetic: true } : { origin: { kind: 'human' } };
}

/** All fallback generators share this invocation's single-use latch, set before the SDK yield. */
export function createClaudeReceiptPrompt(input: {
  capability: unknown; command: string; content: unknown; userId: unknown;
  sessionId: string | null; persistSession?: boolean; release: Promise<unknown>;
  steer?: { take(): Promise<{ uuid: string; wrapped: string; peer?: unknown } | null> } | null;
  /** ADR-219: a peer relay delivery (sent as an isSynthetic message, never receipt-bound). */
  synthetic?: boolean;
}, bind = messageCoordinationDb.bindClaudeIdentity) {
  const receipt = readVendorReceiptInvocation(input.capability, input.command, input.userId);
  const payloadSha256 = claudeTextPayloadHash(input.content);
  const content = payloadSha256 && Array.isArray(input.content)
    ? input.content.map(block => ({ type: 'text', text: block.text })) : input.content;
  let consumed = false;
  let promptUuid: string | null = null;
  // ADR-173 P8 B1: a human prompt always carries a native uuid, chosen here so it is
  // known before the SDK reads the stream. The CLI writes it as the transcript row's
  // uuid, so the live `user_turn` and the synced row share one key. A relayed
  // (synthetic) delivery is not a human row and carries none.
  const nativeUuid: string | null = input.synthetic ? null : randomUUID();
  const make = async function* () {
    if (consumed) throw new Error('CLAUDE_PROMPT_ALREADY_DISPATCHED');
    consumed = true;
    const uuid = nativeUuid ?? undefined;
    if (uuid && receipt && payloadSha256 && input.persistSession !== false) {
      if (!bind({ clientMsgId: receipt.clientMsgId as string, userId: receipt.userId as number,
        provider: 'claude', sessionId: input.sessionId, uuid, payloadSha256 })) {
        throw new Error('CLAUDE_RECEIPT_BINDING_CONFLICT');
      }
      promptUuid = uuid;
    }
    yield { type: 'user', session_id: '', parent_tool_use_id: null, ...firstMessageMarks(input.synthetic),
      ...(uuid ? { uuid } : {}), message: { role: 'user', content } };
    if (!input.steer) {
      await input.release;
      return;
    }
    // T-1903: the same single generator carries mid-turn injections. The queue
    // is owned by the run; closing it (input release or abort) ends the stream.
    // ADR-219 P2: a relayed peer row rides it as an isSynthetic message, like S1.
    for (let item = await input.steer.take(); item; item = await input.steer.take()) {
      yield { type: 'user', session_id: '', parent_tool_use_id: null, uuid: item.uuid,
        ...firstMessageMarks(Boolean(item.peer)), message: { role: 'user', content: item.wrapped } };
    }
  };
  // B-1694: the client uuid of this turn's message (null when none was stamped),
  // which the CLI echoes in a result's user_message_uuid(s) once it consumed it.
  // ADR-173 P8 B1: `messageUuid` is that native uuid whether or not a receipt binds it.
  return { make, wasConsumed: () => consumed, promptUuid: () => promptUuid, messageUuid: () => nativeUuid };
}

/** Raw model activity only: synthetic auth failures and replay cannot prove acceptance. */
export function isTrustedClaudeActivity(raw: ObjectRow): boolean {
  if (!raw || raw.isReplay === true || raw.isSidechain === true || raw.isMeta === true
    || raw.parent_tool_use_id != null || raw.parentToolUseId != null || raw.error != null
    || raw.isApiErrorMessage === true || (raw.origin != null && raw.origin.kind !== 'human')) return false;
  const assistant = raw.type === 'assistant' ? raw.message
    : raw.type === 'stream_event' && raw.event?.type === 'message_start' ? raw.event.message : null;
  return assistant?.role === 'assistant' && typeof assistant.model === 'string'
    && assistant.model.length > 0 && !assistant.model.startsWith('<') && assistant.error == null;
}

/**
 * Observe ALL raw records before session/role filtering; ambiguity disables correlation.
 * No size cap here (B-2293): the reader already holds every record, and a cap left each
 * prompt of a long chat unpaired, so it showed twice. Bounded reads are capped by their lease.
 */
export function createClaudeRawIdentityCollector(sessionId: string) {
  const counts = new Map<string, number>();
  const candidates = new Map<string, ObjectRow>();
  let invalid = false;
  return {
    observe(raw: ObjectRow) {
      if (invalid || !raw || typeof raw.uuid !== 'string' || !UUID.test(raw.uuid)) return;
      counts.set(raw.uuid, (counts.get(raw.uuid) ?? 0) + 1);
      if (raw.type !== 'user' || raw.sessionId !== sessionId || raw.message?.role !== 'user'
        || raw.isSidechain === true || raw.isMeta === true || raw.isSynthetic === true
        || raw.isCompactSummary === true || raw.isReplay === true || raw.shouldQuery === false
        || raw.agentId != null || raw.sourceToolAssistantUUID != null
        || ['images', 'files', 'attachments'].some(key => raw[key] !== undefined || raw.message[key] !== undefined)
        || raw.parent_tool_use_id != null || raw.parentToolUseId != null
        || (raw.origin != null && (typeof raw.origin !== 'object' || raw.origin.kind !== 'human'))
        || !claudeTextPayloadHash(raw.message.content)) return;
      candidates.set(raw.uuid, raw);
    },
    reject() { invalid = true; candidates.clear(); counts.clear(); },
    attach(result: FetchHistoryResult, normalize: (raw: unknown) => NormalizedMessage[]) {
      const rows: NativeReceipt[] = [];
      if (!invalid) for (const [uuid, raw] of candidates) {
        if (counts.get(uuid) !== 1) continue;
        const normalized = normalize(raw);
        const texts = typeof raw.message.content === 'string' ? [raw.message.content]
          : raw.message.content.map((block: ObjectRow) => block.text);
        if (normalized.length !== texts.length || normalized.some((message, i) => message.role !== 'user'
          || message.kind !== 'text' || message.content !== texts[i] || message.sessionId !== sessionId
          || message.provider !== 'claude')) continue;
        rows.push({ uuid, payloadSha256: claudeTextPayloadHash(raw.message.content)!, messageIds: normalized.map(m => m.id) });
      }
      histories.set(result, rows);
      return result;
    },
  };
}

/** Preserve non-serializable native metadata through the existing cache clone seam. */
export function copyClaudeHistoryReceipts(source: FetchHistoryResult, clone: FetchHistoryResult): FetchHistoryResult {
  const rows = histories.get(source); if (rows) histories.set(clone, rows);
  return clone;
}

type ClaudeIdentityRow = ReturnType<typeof messageCoordinationDb.readClaudeIdentities>[number];

/** Outbox deletion proof: only an accepted, terminal, successful turn may prune the optimistic row. */
function isSuccessfulTerminalReceipt(receipt: ClaudeIdentityRow, lease?: HistoryReadLease): boolean {
  if (!receipt.acceptedAt || receipt.lifecycleStatus !== 'terminal') return false;
  let verdict: ObjectRow;
  try { verdict = (lease ? lease.parseNested(receipt.verdictJson ?? 'null') : JSON.parse(receipt.verdictJson ?? 'null')); } catch { return false; }
  // Until errors have independent durable presentation, only successful completed turns may prune.
  return !!verdict && verdict.kind === 'complete' && verdict.success !== false && verdict.isError !== true
    && (verdict.success === true || verdict.exitCode === 0);
}

/**
 * Fresh owner-scoped DB evidence is projected only after authorization, never into the shared cache.
 *
 * Two stages (B-1078). Identity: exactly one of the requester's receipts matches uuid + payload hash and
 * every normalized part is a unique claude user text row of this session; the first part then carries
 * `displayClientMsgId` (render pairing only) whatever the lifecycle. Pruning: `clientMsgId` stays behind
 * the successful-terminal gate because the client outbox deletes on it. Both fields are stripped from
 * every row first, so cache or normalizer values never reach the response.
 */
export function projectClaudeHistoryReceipts(result: FetchHistoryResult, sessionId: string, requester: number | null,
  read = messageCoordinationDb.readClaudeIdentities, lease?: HistoryReadLease): FetchHistoryResult {
  const clone = { ...result, messages: result.messages.map(message => {
    const copy = { ...message }; delete copy.clientMsgId; delete copy.displayClientMsgId; return copy;
  }) };
  if (requester === null || !histories.has(result)) return clone;
  let receipts: ReturnType<typeof read>;
  try { receipts = read(requester, sessionId, lease); } catch { return clone; }
  const natives = histories.get(result) ?? [];
  lease?.charge('comparisons', receipts.length + clone.messages.length + natives.length);
  const receiptsByUuid = new Map<string, ClaudeIdentityRow[]>();
  for (const row of receipts) {
    const same = receiptsByUuid.get(row.uuid);
    if (same) same.push(row); else receiptsByUuid.set(row.uuid, [row]);
  }
  const messageCounts = new Map<string, number>();
  const messagesById = new Map<string, NormalizedMessage>();
  for (const message of clone.messages) {
    messageCounts.set(message.id, (messageCounts.get(message.id) ?? 0) + 1);
    messagesById.set(message.id, message);
  }
  for (const native of natives) {
    const matches = (receiptsByUuid.get(native.uuid) ?? []).filter(row => row.payloadSha256 === native.payloadSha256);
    if (matches.length !== 1) continue;
    const parts = native.messageIds.map(id => messagesById.get(id));
    if (parts.some(part => !part || messageCounts.get(part.id) !== 1 || part.role !== 'user'
      || part.kind !== 'text' || part.provider !== 'claude' || part.sessionId !== sessionId)) continue;
    parts[0]!.displayClientMsgId = matches[0].clientMsgId;
    if (isSuccessfulTerminalReceipt(matches[0], lease)) parts[0]!.clientMsgId = matches[0].clientMsgId;
  }
  return clone;
}

/**
 * T-1903 — transcript rows that MAY be mid-turn injections, keyed by message
 * object: the native uuid our generator stamped (a normal user line) or the
 * `queued_command.source_uuid` the CLI records for a message queued mid-turn.
 */
const steerCandidates = new WeakMap<NormalizedMessage, string>();

type SteerRaw = { type?: unknown; uuid?: unknown; attachment?: { type?: unknown; prompt?: unknown; source_uuid?: unknown } };

/** Text of a `queued_command` attachment we injected, or null. */
export function readQueuedSteerPrompt(raw: SteerRaw, knownUuids: ReadonlySet<string>): { uuid: string; text: string } | null {
  const attachment = raw?.type === 'attachment' ? raw.attachment : null;
  if (!attachment || attachment.type !== 'queued_command' || typeof attachment.source_uuid !== 'string'
    || !knownUuids.has(attachment.source_uuid)) return null;
  const prompt = attachment.prompt;
  const text = typeof prompt === 'string' ? prompt
    : Array.isArray(prompt) ? prompt.map(block => (typeof block?.text === 'string' ? block.text : '')).join('') : '';
  return text ? { uuid: attachment.source_uuid, text } : null;
}

/** Marks a normalized history row as carrying a native uuid we may have injected. */
export function markSteerCandidate(message: NormalizedMessage, uuid: string): void {
  steerCandidates.set(message, uuid);
}

type SteerRow = {
  clientMsgId: string; userId: number; uuid: string; payloadSha256: string; text: string;
  /** B-1697: store refs of the steer's images; the path note itself stays in the transcript only. */
  images?: ReadonlyArray<{ bucket: string; name: string }>;
  /** Inbox names and sizes of the steer's files; the path note stays in the transcript only. */
  files?: ReadonlyArray<{ name: string; size: number }>;
  /** B-1991: ISO time the steer was accepted (ingress `created_at`), before the CLI read it. */
  createdAt?: string;
};

/**
 * Stamps VERIFIED injections: uuid AND payload hash must match one ingress row.
 * A candidate that fails verification is removed (a queued_command we did not
 * prove stays invisible, exactly as before T-1903). Text is never parsed for
 * identity; a user-typed wrapper look-alike stays an ordinary message.
 */
export function applyClaudeSteerInjections(messages: NormalizedMessage[], rows: readonly SteerRow[]): NormalizedMessage[] {
  const byUuid = new Map(rows.map(row => [row.uuid, row]));
  return messages.filter((message) => {
    const uuid = steerCandidates.get(message);
    if (!uuid) return true;
    const row = byUuid.get(uuid);
    const verified = row && message.kind === 'text' && message.role === 'user'
      && claudeTextPayloadHash(message.content ?? '') === row.payloadSha256;
    if (!verified) return !message.id?.endsWith('_steer');
    message.injected = true;
    message.userId = row.userId;
    message.content = row.text;
    message.deliveryStatus = 'delivered';
    message.steerClientMsgId = row.clientMsgId;
    if (row.images?.length) message.images = row.images.map(({ bucket, name }) => ({ bucket, name }));
    if (row.files?.length) message.steerFiles = row.files.map(({ name, size }) => ({ name, size }));
    if (row.createdAt && !Number.isNaN(Date.parse(row.createdAt))) message.queuedAt = row.createdAt;
    return true;
  });
}
