import crypto from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import { hashMessageAuthorContent } from '@/modules/database/repositories/message-authors.db.js';
import {
  assertSchemaGroup, guardSchemaGroup, isSchemaGroupAvailable,
} from '@/modules/database/schema-catchup-registry.js';
import type { SessionExcerptRef } from '@/shared/types.js';

import { harnessCapabilitiesOf } from '../../../../shared/harness-capabilities.contract.js';
import { readSteerFileRefs, readSteerImageRefs } from '../../../../shared/session-steer.contract.js';
import type { SteerFileRef, SteerImageRef } from '../../../../shared/session-steer.contract.js';

/** Structural view of the providers-module HistoryReadLease; no cross-module import (T-1632). */
type HistoryReadLease = {
  queryRows<T>(db: ReturnType<typeof getConnection>, sql: string, parameters: readonly unknown[]): T[];
};

export type StoredCoordinationLevel = 'direct' | 'delegate' | 'delegate_review';
export type MessageCoordinationRow = {
  clientMsgId: string;
  sessionId: string | null;
  userId: number;
  provider: string;
  canonicalContent: string;
  contentHash: string;
  coordinationLevel: StoredCoordinationLevel;
  createdAt: string;
  /** ADR-249: the exact prompt delivered (excerpt wrappers + typed text); absent when nothing was attached. */
  deliveredContent?: string | null;
  excerptRefs?: SessionExcerptRef[];
};
/** ADR-249 M3: the stored attempt of one (clientMsgId, userId), read before any re-expansion. */
export type DeliveredIngress = {
  lifecycleStatus: 'claimed' | 'started' | 'not_started' | 'terminal';
  deliveredContent: string | null;
  excerptRefs: SessionExcerptRef[];
};
export type SteerStatus = 'queued' | 'delivered' | 'unconfirmed' | 'rejected';
export type SteerIngressInput = {
  clientMsgId: string; userId: number; provider: string; sessionId: string; turnId: string;
  text: string; uuid: string; payloadSha256: string;
  /** B-1697: store refs of the steer's images (never absolute paths). */
  images?: SteerImageRef[];
  /** Inbox names and sizes of the steer's non-image files (never paths). */
  files?: SteerFileRef[];
  /**
   * The provider's runtime binds the native uuid to the receipt-identity column
   * (its adapter says so). Otherwise that column stays NULL (B-2038 I-6; the
   * fresh schema's CHECK allows it for one provider only) and the uuid rides the
   * `verdict_json` carrier as `steerUuid`.
   */
  receiptIdentity?: boolean;
};
/**
 * Outcome of recording a steer row (B-2022): an unsupported provider and a
 * malformed input are told apart from a real duplicate clientMsgId, because a
 * duplicate answer tells the client its steer was already recorded.
 */
export type SteerInsertOutcome = 'inserted' | 'duplicate' | 'provider_unsupported' | 'invalid';
/** The store keeps steer rows only for a harness the capability matrix says takes mid-turn input. */
const keepsSteerRows = (provider: string): boolean => harnessCapabilitiesOf(provider)?.steer.midTurn === 'native';
export type SteerIngressRow = {
  provider: string;
  clientMsgId: string; userId: number; uuid: string; payloadSha256: string; text: string;
  turnId: string; deliveryStatus: SteerStatus; createdAt: string;
  /** B-1697: present only when the steer carried images. */
  images?: SteerImageRef[];
  /** Present only when the steer carried non-image files. */
  files?: SteerFileRef[];
};

/** The read-side cap on a steer's attachments JSON; the write side never exceeds it (B-1932). */
export const STEER_ATTACHMENTS_JSON_MAX = 16_384;

/**
 * B-1697: a steer row never receives a run verdict (recordVerdict/claim key on
 * delivery_kind='message' fingerprints), so its existing `verdict_json` column
 * carries the steer's attachment refs as `{"steerImages":[...],"steerFiles":[...]}`
 * and, for a provider without the receipt-identity column, its native uuid as
 * `steerUuid` (B-2038) — no schema change. Every verdict reader requires
 * `kind`/`codexUserProof`, which this never has.
 */
function attachmentsJson(images: SteerImageRef[], files: SteerFileRef[], steerUuid?: string): string | null {
  if (images.length === 0 && files.length === 0 && !steerUuid) return null;
  return JSON.stringify({
    ...(images.length > 0 ? { steerImages: images } : {}), ...(files.length > 0 ? { steerFiles: files } : {}),
    ...(steerUuid ? { steerUuid } : {}),
  });
}

/**
 * The attachments JSON stored with a steer row, bounded by `max`. At today's
 * limits (50 image refs, 20 file names of at most 255 characters) it always fits
 * whole; should those limits grow, refs are dropped deterministically from the
 * end — files first, then images — so a stored row always reads back. Null when
 * there is nothing to store or nothing fits.
 */
export function boundSteerAttachmentsJson(images: SteerImageRef[] | undefined, files: SteerFileRef[] | undefined,
  max = STEER_ATTACHMENTS_JSON_MAX, steerUuid?: string): string | null {
  const keptImages = readSteerImageRefs(images);
  const keptFiles = readSteerFileRefs(files);
  let json = attachmentsJson(keptImages, keptFiles, steerUuid);
  while (json && json.length > max && (keptFiles.length > 0 || keptImages.length > 0)) {
    if (keptFiles.length > 0) keptFiles.pop(); else keptImages.pop();
    json = attachmentsJson(keptImages, keptFiles, steerUuid);
  }
  return json && json.length <= max ? json : null;
}

type SteerCarrier = { images?: SteerImageRef[]; files?: SteerFileRef[]; steerUuid?: string };

function readSteerAttachmentsJson(json: string | null | undefined): SteerCarrier {
  if (!json || json.length > STEER_ATTACHMENTS_JSON_MAX) return {};
  try {
    const parsed = JSON.parse(json) as { steerImages?: unknown; steerFiles?: unknown; steerUuid?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return {};
    const images = readSteerImageRefs(parsed.steerImages);
    const files = readSteerFileRefs(parsed.steerFiles);
    const steerUuid = typeof parsed.steerUuid === 'string' && UUID_V4.test(parsed.steerUuid) ? parsed.steerUuid : undefined;
    return { ...(images.length > 0 ? { images } : {}), ...(files.length > 0 ? { files } : {}), ...(steerUuid ? { steerUuid } : {}) };
  } catch {
    return {};
  }
}
const MAX_EXCERPT_REFS = 3;
const boundedInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;

/** ADR-249: parses stored excerpt refs; anything malformed reads as none (display only). */
export function parseExcerptRefsJson(json: string | null | undefined): SessionExcerptRef[] {
  if (!json || json.length > 8192) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed) || parsed.length > MAX_EXCERPT_REFS) return [];
    return parsed.flatMap((item: unknown) => {
      const ref = item as Record<string, unknown> | null;
      if (!ref || typeof ref.sourceSessionId !== 'string' || typeof ref.title !== 'string'
        || !boundedInt(ref.turns) || !boundedInt(ref.omitted)) return [];
      return [{ sourceSessionId: ref.sourceSessionId, title: ref.title, turns: ref.turns, omitted: ref.omitted }];
    });
  } catch {
    return [];
  }
}

const CLIENT_MSG_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export type CoordinationClaimResult =
  | { action: 'dispatch' }
  | { action: 'fingerprint_mismatch' }
  | { action: 'ambiguous_started' }
  | { action: 'replay_verdict'; verdict: Record<string, unknown> };

function fingerprint(input: {
  userId: number; provider: string; sessionId: string | null;
  clientMsgId: string; canonicalContent: string; coordinationLevel: StoredCoordinationLevel;
  attachmentFingerprint?: string;
}): string {
  const canonical = [
    input.userId, input.provider, input.sessionId, input.clientMsgId,
    input.canonicalContent, input.coordinationLevel,
  ];
  if (input.attachmentFingerprint) canonical.push(input.attachmentFingerprint);
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

const CODEX_PROVIDER = 'codex';

const messageCoordinationDbUnguarded = {
  /** Private render evidence only. Never change lifecycle or report delivery on this write. */
  bindCodexDisplay(scope: { sessionId: string; userId: number; clientMsgId: string },
    proof: { userMessageId: string; turnId: string; payloadSha256: string }): boolean {
    const evidence = { sessionId: scope.sessionId, clientMsgId: scope.clientMsgId, userId: scope.userId,
      userMessageId: proof.userMessageId, turnId: proof.turnId, payloadSha256: proof.payloadSha256 };
    return getConnection().prepare(`UPDATE message_coordination_ingress SET verdict_json = ?
      WHERE provider = ? AND session_id = ? AND user_id = ? AND client_msg_id = ?
      AND lifecycle_status IN ('claimed', 'started') AND verdict_json IS NULL AND delivery_kind = 'message'`)
      .run(JSON.stringify({ codexDisplayProof: evidence }), CODEX_PROVIDER, scope.sessionId, scope.userId, scope.clientMsgId).changes === 1;
  },

  /** Include render evidence scoped to the authenticated owner. Only terminal rows carry verdicts. */
  readCodexVerdicts(userId: number, sessionId: string,
    lease?: { queryRows: (db: ReturnType<typeof getConnection>, sql: string, parameters: any[]) => unknown[] }) {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !sessionId || sessionId.length > 256) return [];
    const db = getConnection(), sql = `SELECT client_msg_id AS clientMsgId,
      CASE WHEN lifecycle_status = 'terminal' AND length(verdict_json) <= 8192 THEN verdict_json ELSE NULL END AS verdictJson,
      CASE WHEN length(verdict_json) <= 8192 AND json_valid(verdict_json)
        THEN json_extract(verdict_json, '$.codexDisplayProof') END AS displayJson
      FROM message_coordination_ingress INDEXED BY idx_message_coordination_session
      WHERE session_id = ? AND user_id = ? AND provider = ? AND lifecycle_status IN ('claimed', 'started', 'terminal')
        AND verdict_json IS NOT NULL ORDER BY id LIMIT 1001`;
    const params = [sessionId, userId, CODEX_PROVIDER];
    const rows = (lease ? lease.queryRows(db, sql, params)
      : db.prepare(sql).all(...params)) as Array<{ clientMsgId: string; verdictJson: string | null; displayJson?: string | null }>;
    return rows.length > 1000 ? [] : rows;
  },
  /** Whether any row, of any owner or state, holds this message id (B-2278). */
  isRecorded(clientMsgId: string): boolean {
    return getConnection().prepare('SELECT 1 FROM message_coordination_ingress WHERE client_msg_id = ?')
      .get(clientMsgId) !== undefined;
  },

  /** Reads one durable receipt only within its authenticated ownership scope. */
  readDelivery(input: { clientMsgId: string; sessionId: string; userId: number; provider: string }) {
    return getConnection().prepare(
      `SELECT client_msg_id AS clientMsgId, session_id AS sessionId, provider,
              canonical_content AS content, created_at AS createdAt,
              lifecycle_status AS lifecycleStatus, verdict_json AS verdictJson, accepted_at AS acceptedAt,
              CASE WHEN delivery_kind = 'steer' THEN delivery_status END AS steerStatus
       FROM message_coordination_ingress
       WHERE client_msg_id = ? AND session_id = ? AND user_id = ? AND provider = ?`,
    ).get(input.clientMsgId, input.sessionId, input.userId, input.provider) as {
      clientMsgId: string; sessionId: string; provider: string; content: string;
      createdAt: string; lifecycleStatus: string; verdictJson: string | null; acceptedAt: string | null;
      steerStatus: SteerStatus | null;
    } | undefined;
  },

  /** Bind one newly allocated native identity before dispatch; no replay or replacement. */
  bindClaudeIdentity(input: { clientMsgId: string; userId: number; sessionId: string | null;
    provider: string; uuid: string; payloadSha256: string }): boolean {
    if (input.provider !== 'claude' || !Number.isSafeInteger(input.userId) || input.userId <= 0
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.clientMsgId)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.uuid)
      || !/^[0-9a-f]{64}$/u.test(input.payloadSha256)
      || (input.sessionId !== null && (!input.sessionId || Buffer.byteLength(input.sessionId) > 256))) return false;
    return getConnection().prepare(`UPDATE OR IGNORE message_coordination_ingress
      SET claude_user_uuid = ?, claude_payload_sha256 = ?
      WHERE client_msg_id = ? AND user_id = ? AND provider = 'claude' AND session_id IS ?
        AND lifecycle_status = 'claimed' AND accepted_at IS NULL
        AND claude_user_uuid IS NULL AND claude_payload_sha256 IS NULL`)
      .run(input.uuid, input.payloadSha256, input.clientMsgId, input.userId, input.sessionId).changes === 1;
  },

  /**
   * Bounded indexed owner-only projection; never scan another participant's receipts.
   * Newest 1000 (B-2293): only a recent prompt can still be waiting for its saved row.
   */
  readClaudeIdentities(userId: number, sessionId: string, lease?: HistoryReadLease) {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !sessionId || Buffer.byteLength(sessionId) > 256) return [];
    const db = getConnection(), sql = `SELECT client_msg_id AS clientMsgId, claude_user_uuid AS uuid,
      claude_payload_sha256 AS payloadSha256, accepted_at AS acceptedAt,
      lifecycle_status AS lifecycleStatus, verdict_json AS verdictJson
      FROM message_coordination_ingress INDEXED BY idx_coordination_claude_owner_session
      WHERE user_id = ? AND provider = 'claude'
        AND session_id = ? AND claude_user_uuid IS NOT NULL AND delivery_kind = 'message' ORDER BY id DESC LIMIT 1000`;
    return (lease ? lease.queryRows(db, sql, [userId, sessionId]) : db.prepare(sql).all(userId, sessionId)) as Array<{clientMsgId: string; uuid: string; payloadSha256: string;
        acceptedAt: string | null; lifecycleStatus: string; verdictJson: string | null}>;
  },

  /** Atomic ingress claim. The first accepted payload is immutable. */
  /**
   * Claims one turn. ADR-239: `mentionOrigin` ('interactive' for a person's
   * interactive send, else null) is stored on the new row only and is not
   * part of the request fingerprint; null never notifies anyone.
   */
  claim(input: {
    sessionId: string | null; clientMsgId: string; userId: number; provider: string;
    canonicalContent: string; coordinationLevel: StoredCoordinationLevel;
    attachmentFingerprint?: string; mentionOrigin?: 'interactive' | null;
    /** ADR-249: stored on a new row only; never part of the fingerprint (the typed text is the key). */
    deliveredContent?: string; excerptRefs?: SessionExcerptRef[];
  }): CoordinationClaimResult {
    const validAttachmentFingerprint = typeof input.attachmentFingerprint === 'string'
      && /^[0-9a-f]{64}$/u.test(input.attachmentFingerprint);
    if (!input.clientMsgId || !Number.isInteger(input.userId) || !input.provider
      || (!input.canonicalContent.trim() && !validAttachmentFingerprint)
      || (input.attachmentFingerprint !== undefined && !validAttachmentFingerprint)) {
      return { action: 'fingerprint_mismatch' };
    }
    const requestFingerprint = fingerprint(input);
    const db = getConnection();
    const origin = input.mentionOrigin === 'interactive' ? 'interactive' : null;
    const delivered = typeof input.deliveredContent === 'string' && input.deliveredContent
      ? input.deliveredContent : null;
    if (delivered) assertSchemaGroup('session_excerpt');
    const result = db.prepare(
      `INSERT OR IGNORE INTO message_coordination_ingress
        (session_id, client_msg_id, user_id, provider, canonical_content, content_hash,
         request_fingerprint, coordination_level, created_at${origin ? ', mention_origin' : ''}${
  delivered ? ', delivered_content, excerpt_refs_json' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${origin ? ', ?' : ''}${delivered ? ', ?, ?' : ''})`,
    ).run(
      input.sessionId, input.clientMsgId, input.userId, input.provider,
      input.canonicalContent, hashMessageAuthorContent(input.canonicalContent),
      requestFingerprint, input.coordinationLevel, new Date().toISOString(), ...(origin ? [origin] : []),
      ...(delivered ? [delivered, JSON.stringify(input.excerptRefs ?? [])] : []),
    );
    if (result.changes === 1) return { action: 'dispatch' };
    const existing = db.prepare(
      `SELECT request_fingerprint AS requestFingerprint, lifecycle_status AS lifecycleStatus,
              verdict_json AS verdictJson
       FROM message_coordination_ingress WHERE client_msg_id = ?`,
    ).get(input.clientMsgId) as {
      requestFingerprint: string; lifecycleStatus: string; verdictJson: string | null;
    } | undefined;
    if (existing?.requestFingerprint !== requestFingerprint) return { action: 'fingerprint_mismatch' };
    if (existing.lifecycleStatus === 'not_started') {
      const reclaimed = db.prepare(
        `UPDATE message_coordination_ingress
         SET lifecycle_status = 'claimed', verdict_json = NULL
         WHERE client_msg_id = ? AND request_fingerprint = ? AND lifecycle_status = 'not_started'`,
      ).run(input.clientMsgId, requestFingerprint);
      return reclaimed.changes === 1 ? { action: 'dispatch' } : { action: 'ambiguous_started' };
    }
    if (existing.lifecycleStatus === 'terminal' && existing.verdictJson) {
      try {
        const verdict = JSON.parse(existing.verdictJson) as unknown;
        if (verdict && typeof verdict === 'object' && !Array.isArray(verdict)) {
          delete (verdict as Record<string, unknown>).codexDisplayProof;
          return { action: 'replay_verdict', verdict: verdict as Record<string, unknown> };
        }
      } catch {
        // Corrupt/missing verdict is ambiguous: never dispatch a second effect.
      }
    }
    return { action: 'ambiguous_started' };
  },

  /** Persist first trusted activity only for an exactly bound ingress scope. */
  markStarted(input: { clientMsgId: string; userId: number; provider: string; sessionId: string }): boolean {
    if (!input.clientMsgId || !Number.isInteger(input.userId) || !input.provider || !input.sessionId) return false;
    return getConnection().prepare(
      `UPDATE message_coordination_ingress
       SET lifecycle_status = 'started', accepted_at = COALESCE(accepted_at, ?)
       WHERE client_msg_id = ? AND user_id = ? AND provider = ? AND session_id = ?
         AND lifecycle_status IN ('claimed', 'started')`,
    ).run(new Date().toISOString(), input.clientMsgId, input.userId, input.provider, input.sessionId).changes === 1;
  },

  /**
   * ADR-239 §4 (M3, N1, N2): the one conditional claimed → started write of a
   * turn. Returns the row it moved (`id`, `mentionOrigin`), or the current state
   * when it moved none: `not_claimed` (already started, settled or unknown) or
   * `pending` (still claimed but not bound to this session yet). When mentions
   * are not ready the same write stamps the row resolved, so it never notifies.
   */
  transitionStarted(
    input: { clientMsgId: string; userId: number; provider: string; sessionId: string },
    mentionsReady: boolean,
  ): { id: number; mentionOrigin: string | null } | 'not_claimed' | 'pending' {
    const db = getConnection();
    const now = new Date().toISOString();
    const row = db.prepare(`UPDATE message_coordination_ingress
      SET lifecycle_status='started', accepted_at=COALESCE(accepted_at, ?),
          mention_resolved_at=CASE WHEN ?=1 THEN mention_resolved_at ELSE COALESCE(mention_resolved_at, ?) END
      WHERE client_msg_id=? AND user_id=? AND provider=? AND session_id=? AND lifecycle_status='claimed'
        AND delivery_kind='message'
      RETURNING id, mention_origin AS mentionOrigin`)
      .get(now, mentionsReady ? 1 : 0, now, input.clientMsgId, input.userId, input.provider, input.sessionId) as
      { id: number; mentionOrigin: string | null } | undefined;
    if (row) return row;
    const current = db.prepare(`SELECT lifecycle_status AS status FROM message_coordination_ingress
      WHERE client_msg_id=? AND user_id=? AND provider=?`).get(input.clientMsgId, input.userId, input.provider) as
      { status: string } | undefined;
    return !current || current.status !== 'claimed' ? 'not_claimed' : 'pending';
  },

  recordVerdict(
    scope: { clientMsgId: string; userId: number; provider: string; sessionId: string | null },
    status: 'not_started' | 'terminal',
    verdict: Record<string, unknown>,
  ): void {
    let verdictJson: string;
    try {
      // Render evidence may only come from bindCodexDisplay, never a provider frame.
      const { codexDisplayProof: _display, ...publicVerdict } = verdict;
      verdictJson = JSON.stringify(publicVerdict);
    } catch {
      return;
    }
    const allowedPrior = status === 'not_started' ? "lifecycle_status = 'claimed'" : "lifecycle_status IN ('claimed', 'started')";
    getConnection().prepare(
      `UPDATE message_coordination_ingress
       SET lifecycle_status = ?, verdict_json = CASE
         WHEN provider = ? AND ? AND json_valid(verdict_json)
         THEN json_set(?, '$.codexDisplayProof', json_extract(verdict_json, '$.codexDisplayProof'))
         ELSE ? END
       WHERE client_msg_id = ? AND user_id = ? AND provider = ? AND session_id IS ? AND ${allowedPrior}`,
    ).run(status, CODEX_PROVIDER, Number(status === 'terminal' && !verdict.codexUserProof),
      verdictJson, verdictJson, scope.clientMsgId, scope.userId, scope.provider, scope.sessionId);
  },

  bindSession(clientMsgId: string, userId: number, sessionId: string, provider: string): boolean {
    if (!clientMsgId || !sessionId || !provider || !Number.isInteger(userId)) return false;
    const result = getConnection().prepare(
      `UPDATE message_coordination_ingress SET session_id = ?
       WHERE client_msg_id = ? AND user_id = ? AND provider = ? AND (session_id IS NULL OR session_id = ?)`,
    ).run(sessionId, clientMsgId, userId, provider, sessionId);
    return result.changes === 1;
  },

  /**
   * T-1903: records one mid-turn injection BEFORE it is queued to the run. The
   * row is the durable audit copy of the sender's full text; the uuid is fresh
   * and bound to the SENDER, never to the turn starter. 'duplicate' means a row
   * already holds this sender's clientMsgId; nothing else reports it (B-2022).
   */
  insertSteer(input: SteerIngressInput): SteerInsertOutcome {
    if (!keepsSteerRows(input.provider)) return 'provider_unsupported';
    if (!Number.isSafeInteger(input.userId) || input.userId <= 0
      || !CLIENT_MSG_ID.test(input.clientMsgId) || !UUID_V4.test(input.uuid)
      || !/^[0-9a-f]{64}$/u.test(input.payloadSha256) || !input.sessionId || !input.turnId
      || (!input.text && !input.images?.length && !input.files?.length)) return 'invalid';
    const createdAt = new Date().toISOString();
    const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify([
      'steer', input.userId, input.provider, input.sessionId, input.turnId, input.clientMsgId, input.text,
    ])).digest('hex');
    const receiptUuid = input.receiptIdentity === true ? input.uuid : null;
    const carrier = boundSteerAttachmentsJson(input.images, input.files, STEER_ATTACHMENTS_JSON_MAX,
      receiptUuid ? undefined : input.uuid);
    // Only a clientMsgId conflict is a duplicate; a CHECK or other constraint breach throws (B-2038).
    return getConnection().prepare(
      `INSERT INTO message_coordination_ingress
        (session_id, client_msg_id, user_id, provider, canonical_content, content_hash,
         request_fingerprint, coordination_level, lifecycle_status, claude_user_uuid,
         claude_payload_sha256, delivery_kind, turn_id, delivery_status, created_at, verdict_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'direct', 'started', ?, ?, 'steer', ?, 'queued', ?, ?)
       ON CONFLICT(client_msg_id) DO NOTHING`,
    ).run(input.sessionId, input.clientMsgId, input.userId, input.provider, input.text,
      hashMessageAuthorContent(input.text), requestFingerprint, receiptUuid, input.payloadSha256,
      input.turnId, createdAt, carrier).changes === 1
      ? 'inserted' : 'duplicate';
  },

  /**
   * P-1 (B-2038): at boot no run is alive, so a steer row still `queued` can no
   * longer be delivered by this server; it becomes `unconfirmed` (any provider).
   * Nothing is re-sent. Returns how many rows moved.
   */
  reconcileQueuedSteersAtBoot(): number {
    return getConnection().prepare(
      `UPDATE message_coordination_ingress SET delivery_status = 'unconfirmed'
       WHERE delivery_kind = 'steer' AND delivery_status = 'queued'`,
    ).run().changes;
  },

  /** Moves a steer row forward; a delivered or rejected row is final. */
  updateSteerStatus(clientMsgId: string, userId: number, status: SteerStatus): boolean {
    return getConnection().prepare(
      `UPDATE message_coordination_ingress SET delivery_status = ?,
         lifecycle_status = CASE WHEN ? IN ('delivered', 'rejected') THEN 'terminal' ELSE lifecycle_status END
       WHERE client_msg_id = ? AND user_id = ? AND delivery_kind = 'steer'
         AND delivery_status NOT IN ('delivered', 'rejected')`,
    ).run(status, status, clientMsgId, userId).changes === 1;
  },

  /** Every injection of a session (all senders): the history stamp needs sender identity. */
  listSteerBySession(sessionId: string, lease?: HistoryReadLease): SteerIngressRow[] {
    if (!sessionId || Buffer.byteLength(sessionId) > 256) return [];
    const sql = `SELECT provider, client_msg_id AS clientMsgId, user_id AS userId, claude_user_uuid AS uuid,
        claude_payload_sha256 AS payloadSha256, canonical_content AS text, turn_id AS turnId,
        delivery_status AS deliveryStatus, created_at AS createdAt, verdict_json AS attachmentsJson
      FROM message_coordination_ingress INDEXED BY idx_coordination_steer_session
      WHERE session_id = ? AND delivery_kind = 'steer' ORDER BY id LIMIT 1001`;
    type Stored = SteerIngressRow & { attachmentsJson?: string | null };
    const db = getConnection();
    const rows = lease ? lease.queryRows<Stored>(db, sql, [sessionId])
      : db.prepare(sql).all(sessionId) as Stored[];
    // B-2321: recovery also stops above this existing 1,000-steer bound. A partial
    // list loses run boundaries for repeated payloads and can restore a duplicate.
    if (rows.length > 1000) return [];
    return rows.map(({ attachmentsJson, ...row }) => {
      const { steerUuid, ...attachments } = readSteerAttachmentsJson(attachmentsJson);
      return { ...row, uuid: row.uuid ?? steerUuid ?? '', ...attachments };
    });
  },

  /**
   * ADR-249 M3: the stored attempt keyed like the UNIQUE constraint (client_msg_id,
   * scoped to its owner; session_id may still be NULL). Null when there is none.
   */
  findDelivered(clientMsgId: string, userId: number): DeliveredIngress | null {
    if (!clientMsgId || !Number.isInteger(userId)) return null;
    const row = getConnection().prepare(
      `SELECT lifecycle_status AS lifecycleStatus, delivered_content AS deliveredContent,
              excerpt_refs_json AS excerptRefsJson
       FROM message_coordination_ingress WHERE client_msg_id = ? AND user_id = ? AND delivery_kind = 'message'`,
    ).get(clientMsgId, userId) as {
      lifecycleStatus: DeliveredIngress['lifecycleStatus']; deliveredContent: string | null; excerptRefsJson: string | null;
    } | undefined;
    if (!row) return null;
    return {
      lifecycleStatus: row.lifecycleStatus,
      deliveredContent: row.deliveredContent || null,
      excerptRefs: parseExcerptRefsJson(row.excerptRefsJson),
    };
  },

  listBySession(sessionId: string, lease?: HistoryReadLease): MessageCoordinationRow[] {
    if (!sessionId) return [];
    // ADR-249: the excerpt columns are read only when their catch-up group is present.
    const excerpt = isSchemaGroupAvailable('session_excerpt');
    const sql = `SELECT client_msg_id AS clientMsgId, session_id AS sessionId, user_id AS userId,
              provider, canonical_content AS canonicalContent, content_hash AS contentHash,
              coordination_level AS coordinationLevel, created_at AS createdAt${
  excerpt ? ', delivered_content AS deliveredContent, excerpt_refs_json AS excerptRefsJson' : ''}
       FROM message_coordination_ingress WHERE session_id = ? AND delivery_kind = 'message' ORDER BY id ASC`;
    const db = getConnection();
    type Raw = MessageCoordinationRow & { excerptRefsJson?: string | null };
    const rows = lease ? lease.queryRows<Raw>(db, sql, [sessionId]) : db.prepare(sql).all(sessionId) as Raw[];
    if (!excerpt) return rows;
    return rows.map(({ excerptRefsJson, ...row }) => (row.deliveredContent
      ? { ...row, excerptRefs: parseExcerptRefsJson(excerptRefsJson) }
      : { ...row, deliveredContent: null }));
  },
}
/** ADR-242 C-1: methods touching catch-up group objects refuse with 503 when the group failed. */
export const messageCoordinationDb = guardSchemaGroup('session_excerpt', guardSchemaGroup('ingress_delivery',
  guardSchemaGroup('ingress_receipt', messageCoordinationDbUnguarded,
    ['bindClaudeIdentity', 'readClaudeIdentities', 'insertSteer', 'listSteerBySession']),
  ['bindCodexDisplay', 'readClaudeIdentities', 'transitionStarted', 'insertSteer', 'updateSteerStatus', 'reconcileQueuedSteersAtBoot',
    'listSteerBySession', 'listBySession',
    'findDelivered']), ['findDelivered']);
;
