import crypto from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import { hashMessageAuthorContent } from '@/modules/database/repositories/message-authors.db.js';

import { readSteerImageRefs } from '../../../../shared/session-steer.contract.js';
import type { SteerImageRef } from '../../../../shared/session-steer.contract.js';
import { guardSchemaGroup } from '@/modules/database/schema-catchup-registry.js';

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
};
export type SteerStatus = 'queued' | 'delivered' | 'unconfirmed' | 'rejected';
export type SteerIngressInput = {
  clientMsgId: string; userId: number; provider: string; sessionId: string; turnId: string;
  text: string; uuid: string; payloadSha256: string;
  /** B-1697: store refs of the steer's images (never absolute paths). */
  images?: SteerImageRef[];
};
export type SteerIngressRow = {
  clientMsgId: string; userId: number; uuid: string; payloadSha256: string; text: string;
  turnId: string; deliveryStatus: SteerStatus; createdAt: string;
  /** B-1697: present only when the steer carried images. */
  images?: SteerImageRef[];
};

/**
 * B-1697: a steer row never receives a run verdict (recordVerdict/claim key on
 * delivery_kind='message' fingerprints), so its existing `verdict_json` column
 * carries the steer's image refs as `{"steerImages":[...]}` — no schema change.
 * Every verdict reader requires `kind`/`codexUserProof`, which this never has.
 */
function steerImagesJson(images: SteerImageRef[] | undefined): string | null {
  const refs = readSteerImageRefs(images);
  return refs.length > 0 ? JSON.stringify({ steerImages: refs }) : null;
}

function readSteerImagesJson(json: string | null | undefined): SteerImageRef[] {
  if (!json || json.length > 16_384) return [];
  try {
    const parsed = JSON.parse(json) as { steerImages?: unknown } | null;
    return readSteerImageRefs(parsed && typeof parsed === 'object' ? parsed.steerImages : null);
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

const messageCoordinationDbUnguarded = {
  /** Bounded successful Codex verdicts within the authenticated owner/session; no schema change. */
  readCodexVerdicts(userId: number, sessionId: string,
    lease?: { queryRows: (db: ReturnType<typeof getConnection>, sql: string, parameters: any[]) => unknown[] }) {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !sessionId || sessionId.length > 256) return [];
    const db = getConnection(), sql = `SELECT client_msg_id AS clientMsgId,
      CASE WHEN length(verdict_json) <= 8192 THEN verdict_json ELSE NULL END AS verdictJson
      FROM message_coordination_ingress INDEXED BY idx_message_coordination_session
      WHERE session_id = ? AND user_id = ? AND provider = 'codex' AND lifecycle_status = 'terminal'
      ORDER BY id LIMIT 1001`;
    const rows = (lease ? lease.queryRows(db, sql, [sessionId, userId])
      : db.prepare(sql).all(sessionId, userId)) as Array<{ clientMsgId: string; verdictJson: string }>;
    return rows.length > 1000 ? [] : rows;
  },
  /** Reads one durable receipt only within its authenticated ownership scope. */
  readDelivery(input: { clientMsgId: string; sessionId: string; userId: number; provider: string }) {
    return getConnection().prepare(
      `SELECT client_msg_id AS clientMsgId, session_id AS sessionId, provider,
              canonical_content AS content, created_at AS createdAt,
              lifecycle_status AS lifecycleStatus, verdict_json AS verdictJson, accepted_at AS acceptedAt
       FROM message_coordination_ingress
       WHERE client_msg_id = ? AND session_id = ? AND user_id = ? AND provider = ?`,
    ).get(input.clientMsgId, input.sessionId, input.userId, input.provider) as {
      clientMsgId: string; sessionId: string; provider: string; content: string;
      createdAt: string; lifecycleStatus: string; verdictJson: string | null; acceptedAt: string | null;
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

  /** Bounded indexed owner-only projection; never scan another participant's receipts. */
  readClaudeIdentities(userId: number, sessionId: string, lease?: HistoryReadLease) {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !sessionId || Buffer.byteLength(sessionId) > 256) return [];
    const db = getConnection(), sql = `SELECT client_msg_id AS clientMsgId, claude_user_uuid AS uuid,
      claude_payload_sha256 AS payloadSha256, accepted_at AS acceptedAt,
      lifecycle_status AS lifecycleStatus, verdict_json AS verdictJson
      FROM message_coordination_ingress INDEXED BY idx_coordination_claude_owner_session
      WHERE user_id = ? AND provider = 'claude'
        AND session_id = ? AND claude_user_uuid IS NOT NULL AND delivery_kind = 'message' ORDER BY id LIMIT 1001`;
    const rows = (lease ? lease.queryRows(db, sql, [userId, sessionId]) : db.prepare(sql).all(userId, sessionId)) as Array<{clientMsgId: string; uuid: string; payloadSha256: string;
        acceptedAt: string | null; lifecycleStatus: string; verdictJson: string | null}>;
    return rows.length > 1000 ? [] : rows;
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
    const result = db.prepare(
      `INSERT OR IGNORE INTO message_coordination_ingress
        (session_id, client_msg_id, user_id, provider, canonical_content, content_hash,
         request_fingerprint, coordination_level, created_at${origin ? ', mention_origin' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${origin ? ', ?' : ''})`,
    ).run(
      input.sessionId, input.clientMsgId, input.userId, input.provider,
      input.canonicalContent, hashMessageAuthorContent(input.canonicalContent),
      requestFingerprint, input.coordinationLevel, new Date().toISOString(), ...(origin ? [origin] : []),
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
      verdictJson = JSON.stringify(verdict);
    } catch {
      return;
    }
    const allowedPrior = status === 'not_started' ? "lifecycle_status = 'claimed'" : "lifecycle_status IN ('claimed', 'started')";
    getConnection().prepare(
      `UPDATE message_coordination_ingress
       SET lifecycle_status = ?, verdict_json = ?
       WHERE client_msg_id = ? AND user_id = ? AND provider = ? AND session_id IS ? AND ${allowedPrior}`,
    ).run(status, verdictJson, scope.clientMsgId, scope.userId, scope.provider, scope.sessionId);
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
   * and bound to the SENDER, never to the turn starter.
   */
  insertSteer(input: SteerIngressInput): boolean {
    if (input.provider !== 'claude' || !Number.isSafeInteger(input.userId) || input.userId <= 0
      || !CLIENT_MSG_ID.test(input.clientMsgId) || !UUID_V4.test(input.uuid)
      || !/^[0-9a-f]{64}$/u.test(input.payloadSha256) || !input.sessionId || !input.turnId
      || !input.text) return false;
    const createdAt = new Date().toISOString();
    const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify([
      'steer', input.userId, input.provider, input.sessionId, input.turnId, input.clientMsgId, input.text,
    ])).digest('hex');
    return getConnection().prepare(
      `INSERT OR IGNORE INTO message_coordination_ingress
        (session_id, client_msg_id, user_id, provider, canonical_content, content_hash,
         request_fingerprint, coordination_level, lifecycle_status, claude_user_uuid,
         claude_payload_sha256, delivery_kind, turn_id, delivery_status, created_at, verdict_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'direct', 'started', ?, ?, 'steer', ?, 'queued', ?, ?)`,
    ).run(input.sessionId, input.clientMsgId, input.userId, input.provider, input.text,
      hashMessageAuthorContent(input.text), requestFingerprint, input.uuid, input.payloadSha256,
      input.turnId, createdAt, steerImagesJson(input.images)).changes === 1;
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
    const sql = `SELECT client_msg_id AS clientMsgId, user_id AS userId, claude_user_uuid AS uuid,
        claude_payload_sha256 AS payloadSha256, canonical_content AS text, turn_id AS turnId,
        delivery_status AS deliveryStatus, created_at AS createdAt, verdict_json AS imagesJson
      FROM message_coordination_ingress INDEXED BY idx_coordination_steer_session
      WHERE session_id = ? AND delivery_kind = 'steer' ORDER BY id LIMIT 1001`;
    type Stored = SteerIngressRow & { imagesJson?: string | null };
    const db = getConnection();
    const rows = lease ? lease.queryRows<Stored>(db, sql, [sessionId])
      : db.prepare(sql).all(sessionId) as Stored[];
    if (rows.length > 1000) return [];
    return rows.map(({ imagesJson, ...row }) => {
      const images = readSteerImagesJson(imagesJson);
      return images.length > 0 ? { ...row, images } : row;
    });
  },

  listBySession(sessionId: string, lease?: HistoryReadLease): MessageCoordinationRow[] {
    if (!sessionId) return [];
    const sql = `SELECT client_msg_id AS clientMsgId, session_id AS sessionId, user_id AS userId,
              provider, canonical_content AS canonicalContent, content_hash AS contentHash,
              coordination_level AS coordinationLevel, created_at AS createdAt
       FROM message_coordination_ingress WHERE session_id = ? AND delivery_kind = 'message' ORDER BY id ASC`;
    const db = getConnection();
    return lease ? lease.queryRows<MessageCoordinationRow>(db, sql, [sessionId])
      : db.prepare(sql).all(sessionId) as MessageCoordinationRow[];
  },
}
/** ADR-242 C-1: methods touching catch-up group objects refuse with 503 when the group failed. */
export const messageCoordinationDb = guardSchemaGroup('ingress_delivery', guardSchemaGroup('ingress_receipt', messageCoordinationDbUnguarded, ['bindClaudeIdentity', 'readClaudeIdentities', 'insertSteer', 'listSteerBySession']), ['readClaudeIdentities', 'transitionStarted', 'insertSteer', 'updateSteerStatus', 'listSteerBySession', 'listBySession']);
;
