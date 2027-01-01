/**
 * peer_messages repository (ADR-219 S1, T-2072): the relay rows, the per-session
 * cost baseline and the agents' origin hops. Prepared statements only; every
 * state change is a compare-and-set on the current state, so two dispatchers
 * (or a dispatcher and a boot repair) can never both claim one row.
 */

import path from 'node:path';

import { getConnection } from '@/modules/database/connection.js';
import { visibleHistoryPredicateSql } from '@/modules/database/repositories/hidden-history.sql.js';
import { nativeSessionPredicateSql } from '@/modules/database/repositories/native-session.sql.js';

export type PeerMessageState = 'queued' | 'delivering' | 'delivered' | 'refused' | 'deferred_quota' | 'failed';

/** How a row reaches its target: a resume turn (S1), or live steer into the running turn (P2). */
export type PeerDeliveryPath = 'resume' | 'steer';

/** Cause of a row parked after a human Stop on its target (T-2208, owner 2026-12-14). */
export const PEER_PARKED_CAUSE = 'parked_after_stop';
/** Cause of a row parked because its target session is closed (qa M3): waits for reopen + a human turn. */
export const PEER_PARKED_CLOSED_CAUSE = 'parked_session_closed';
/** Cause of a row its target may have taken while the target's record cannot be read (ADR-280 §5); then of its failure. */
export const PEER_UNCONFIRMED_CAUSE = 'delivery_unconfirmed';
/** Every cause that means "parked until a human turn in the target releases it". */
const PEER_PARKED_CAUSES = [PEER_PARKED_CAUSE, PEER_PARKED_CLOSED_CAUSE] as const;
/** A human turn released this row from a park. It may join that turn if the live gates allow it. */
export const PEER_RELEASED_CAUSE = 'released_by_human';
/** `next_attempt_at` of a parked row: never due, so no pass claims it until it is released. */
export const PEER_PARKED_UNTIL = Number.MAX_SAFE_INTEGER;

/** The parked causes as one SQL list literal (constants only, never input). */
const PARKED_IN = `('${PEER_PARKED_CAUSES.join("', '")}')`;
/** States of a row still waiting for its target (the per-target queue cap counts these). */
const WAITING_IN = "('queued', 'deferred_quota', 'delivering')";

export type PeerMessageRow = {
  id: string;
  ref_token: string;
  chain_id: string;
  from_user_id: number;
  from_session_id: string;
  from_agent_id: string | null;
  from_mode: string;
  to_user_id: number | null;
  to_session_id: string;
  /** Who pays: the member whose account the sending run was on (T-2276); null on an older row. */
  run_user_id: number | null;
  project_id: string | null;
  body: string;
  body_sha256: string;
  body_bytes: number;
  summary: string | null;
  hop: number;
  parent_id: string | null;
  notify_when_idle: number;
  state: PeerMessageState;
  cause: string | null;
  delivery_path: string | null;
  attempts: number;
  /** While delivering a resume, its original deadline. A proof hold replaces this with its own deadline. */
  next_attempt_at: number | null;
  proof_scan_offset: number | null;
  cost_usd_charged: number | null;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
};

export type NewPeerMessage = Pick<PeerMessageRow,
  'id' | 'ref_token' | 'chain_id' | 'from_user_id' | 'from_session_id' | 'from_agent_id' | 'from_mode'
  | 'to_user_id' | 'to_session_id' | 'run_user_id' | 'project_id' | 'body' | 'body_sha256' | 'body_bytes' | 'summary'
  | 'hop' | 'parent_id' | 'notify_when_idle' | 'state' | 'cause'> & { now: number };

/** One sidebar session as ListAgents describes it; `projectPath` is for grouping only, never shown. */
export type SidebarSessionRow = {
  sessionId: string;
  provider: string;
  title: string | null;
  projectPath: string;
  projectName: string;
  projectArchived: boolean;
  /** The session's recorded owner (the member who started it), null when none is known. */
  starterUserId: number | null;
  starterName: string | null;
  closed: boolean;
  /** `YYYY-MM-DD HH:MM` in UTC. */
  lastActivity: string | null;
};

type SidebarSessionDbRow = Omit<SidebarSessionRow, 'projectName' | 'projectArchived' | 'closed'>
  & { projectName: string | null; projectArchived: number; closed: number };

const NATIVE_SESSION_SQL = nativeSessionPredicateSql('s.session_id');
const VISIBLE_HISTORY_SQL = visibleHistoryPredicateSql('s.provider');

const COLUMNS = `id, ref_token, chain_id, from_user_id, from_session_id, from_agent_id, from_mode, to_user_id,
  to_session_id, run_user_id, project_id, body, body_sha256, body_bytes, summary, hop, parent_id, notify_when_idle, state,
  cause, delivery_path, attempts, next_attempt_at, proof_scan_offset, cost_usd_charged, created_at, updated_at, delivered_at`;

const INSERT_COLUMNS = `INSERT INTO peer_messages (id, ref_token, chain_id, from_user_id, from_session_id,
  from_agent_id, from_mode, to_user_id, to_session_id, project_id, body, body_sha256, body_bytes, summary, hop,
  parent_id, notify_when_idle, state, cause, created_at, updated_at, run_user_id)`;

const DUE_ROW = `p.state IN ('queued', 'deferred_quota') AND COALESCE(p.next_attempt_at, 0) <= ?
  AND COALESCE(p.cause, '') NOT IN ${PARKED_IN}`;

// B-2333: a delay or park blocks only this chain in this target. The predecessor lookup
// uses the session/state/created_at index. In-flight rows have a separate wake guard.
const DUE_CHAIN_HEAD = `${DUE_ROW} AND NOT EXISTS (
  SELECT 1 FROM peer_messages q WHERE q.to_session_id = p.to_session_id
    AND q.state IN ('queued', 'deferred_quota') AND q.chain_id = p.chain_id
    AND (q.created_at, q.id) < (p.created_at, p.id))`;

// Rank only the eligible ids once per pass, keeping one reservation per target in either lane.
const DUE_HEADS = `WHERE p.id IN (SELECT id FROM (
  SELECT p.id, ROW_NUMBER() OVER (PARTITION BY p.to_session_id ORDER BY p.created_at, p.id) AS position
  FROM peer_messages p WHERE ${DUE_CHAIN_HEAD}) WHERE position = 1)`;

const ACTIVE_WAKE = `w.state = 'delivering' AND w.delivery_path = 'resume'
  AND COALESCE(w.cause, '') <> '${PEER_UNCONFIRMED_CAUSE}'`;

const insertValues = (row: NewPeerMessage): unknown[] => [
  row.id, row.ref_token, row.chain_id, row.from_user_id, row.from_session_id, row.from_agent_id, row.from_mode,
  row.to_user_id, row.to_session_id, row.project_id, row.body, row.body_sha256, row.body_bytes, row.summary,
  row.hop, row.parent_id, row.notify_when_idle, row.state, row.cause, row.now, row.now,
  row.run_user_id,
];

export const peerMessagesDb = {
  /** Inserts one row; the id and ref token are unique (a collision throws). */
  insert(row: NewPeerMessage): void {
    getConnection().prepare(`${INSERT_COLUMNS} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(...insertValues(row));
  },

  /**
   * Inserts one row only while fewer than `limits.maxWaiting` rows wait for its target
   * (queued, deferred or delivering) AND its ordered session pair sent fewer than
   * `limits.pairMax` rows (any state but refused) since `limits.pairSinceMs` — both
   * counted and inserted in ONE statement (qa M2, P3). `limits.pastHeld` (a reply) leaves
   * the held rows out of the first count and bounds all of them by its value instead.
   * True when inserted.
   */
  insertWithinLimits(row: NewPeerMessage, limits: {
    maxWaiting: number; pairMax: number; pairSinceMs: number; pastHeld?: number | null;
  }): boolean {
    const pastHeld = limits.pastHeld ?? null;
    return getConnection().prepare(`${INSERT_COLUMNS} SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM peer_messages WHERE to_session_id = ? AND state IN ${WAITING_IN}
          AND (? = 0 OR COALESCE(cause, '') NOT IN ${PARKED_IN})) < ?
        AND (SELECT COUNT(*) FROM peer_messages WHERE to_session_id = ? AND state IN ${WAITING_IN}) < ?
        AND (SELECT COUNT(*) FROM peer_messages WHERE from_session_id = ? AND to_session_id = ? AND created_at >= ?
          AND state <> 'refused') < ?`)
      .run(...insertValues(row), row.to_session_id, pastHeld === null ? 0 : 1, limits.maxWaiting,
        row.to_session_id, pastHeld ?? limits.maxWaiting, row.from_session_id, row.to_session_id,
        limits.pairSinceMs, limits.pairMax).changes === 1;
  },

  /** Rows (any state but refused) one session sent to another since `sinceMs`: the P2d loop guard's count. */
  countPairSince(fromSessionId: string, toSessionId: string, sinceMs: number): number {
    const row = getConnection().prepare(`SELECT COUNT(*) AS n FROM peer_messages WHERE from_session_id = ?
      AND to_session_id = ? AND created_at >= ? AND state <> 'refused'`).get(fromSessionId, toSessionId, sinceMs) as { n: number };
    return row.n;
  },

  get(id: string): PeerMessageRow | undefined {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM peer_messages WHERE id = ?`).get(id) as PeerMessageRow | undefined;
  },

  /** Refused rows a sender session produced since `sinceMs` (qa م-4: refusals are capped too). */
  countRefusedFromSessionSince(sessionId: string, sinceMs: number): number {
    const row = getConnection().prepare(`SELECT COUNT(*) AS n FROM peer_messages
      WHERE from_session_id = ? AND created_at >= ? AND state = 'refused'`).get(sessionId, sinceMs) as { n: number };
    return row.n;
  },

  /**
   * Deliverable rows, oldest first, exactly one per target session (ties broken by id):
   * the target's oldest due chain head, even when another chain is waiting.
   */
  listDeliverable(nowMs: number, limit: number): PeerMessageRow[] {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM peer_messages p ${DUE_HEADS}
      AND NOT EXISTS (SELECT 1 FROM peer_messages d WHERE d.to_session_id = p.to_session_id AND d.state = 'delivering')
      ORDER BY p.created_at, p.id LIMIT ?`)
      .all(nowMs, limit) as PeerMessageRow[];
  },

  /** A live-only head may share one resume only when the caller proves that exact wake. */
  listSteerable(nowMs: number, limit: number,
    eligible: (id: string, sessionId: string, provider: string, wakeId: string | null) => boolean): PeerMessageRow[] {
    const db = getConnection();
    const heads = db.prepare(`SELECT p.id, p.to_session_id, s.provider, w.id AS wakeId FROM peer_messages p
      JOIN sessions s ON s.session_id = p.to_session_id
      LEFT JOIN peer_messages w ON w.to_session_id = p.to_session_id AND ${ACTIVE_WAKE}
      ${DUE_HEADS} AND NOT EXISTS (SELECT 1 FROM peer_messages d WHERE d.to_session_id = p.to_session_id
        AND d.state = 'delivering' AND d.id IS NOT w.id)
      ORDER BY p.created_at, p.id`);
    const ids: string[] = [];
    for (const item of heads.iterate(nowMs)) {
      const { id, to_session_id: sessionId, provider, wakeId } = item as {
        id: string; to_session_id: string; provider: string; wakeId: string | null;
      };
      if (eligible(id, sessionId, provider, wakeId)) ids.push(id);
      if (ids.length >= limit) break;
    }
    if (!ids.length) return [];
    return db.prepare(`SELECT ${COLUMNS} FROM peer_messages WHERE id IN (SELECT value FROM json_each(?))
      ORDER BY created_at, id`).all(JSON.stringify(ids)) as PeerMessageRow[];
  },

  /** The target's oldest due chain head paid for by `runUserId`, preserving order even across payers. */
  oldestDuePaidBy(toSessionId: string, runUserId: number, nowMs: number): PeerMessageRow | undefined {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM peer_messages p WHERE p.to_session_id = ? AND p.run_user_id = ?
      AND ${DUE_CHAIN_HEAD}
      ORDER BY created_at ASC, id ASC LIMIT 1`).get(toSessionId, runUserId, nowMs) as PeerMessageRow | undefined;
  },

  /**
   * A waiting row the gate left unclaimed (target busy, not steerable, harness not
   * reachable) is not due again before `nextAttemptAt`, so other targets are reached
   * (qa M1). Refresh a transient wait reason without displacing a special cause or
   * an intervening delay. No attempt is spent. False when no longer due.
   */
  defer(id: string, nextAttemptAt: number, nowMs: number, cause?: string): boolean {
    return getConnection().prepare(`UPDATE peer_messages AS p SET next_attempt_at = ?, updated_at = ?,
      cause = CASE WHEN cause IS NULL OR cause IN ('${PEER_RELEASED_CAUSE}', 'repaired_requeue') OR cause GLOB 'wait_*'
        THEN COALESCE(?, cause) ELSE cause END
      WHERE p.id = ? AND ${DUE_ROW}`).run(nextAttemptAt, nowMs, cause ?? null, id, nowMs).changes === 1;
  },

  /**
   * Rows an older build left `deferred_quota` (B-2002: quota no longer gates delivery)
   * go back to `queued`, due now, attempts unchanged; the count requeued.
   */
  requeueQuotaDeferred(nowMs: number): number {
    return getConnection().prepare(`UPDATE peer_messages SET state = 'queued', cause = NULL, next_attempt_at = NULL,
      updated_at = ? WHERE state = 'deferred_quota'`).run(nowMs).changes;
  },

  /** Rows left `delivering` (a crash or restart mid-delivery): the boot repair input. */
  listDelivering(): PeerMessageRow[] {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM peer_messages WHERE state = 'delivering'
      ORDER BY created_at ASC`).all() as PeerMessageRow[];
  },

  /**
   * Claims a deliverable row for one delivery path (a resume turn, or P2 live steer
   * into the running turn), recording the target transcript's size (the proof scan
   * reads only what follows); true only for the one caller whose CAS won.
   */
  claim(id: string, nowMs: number, proofScanOffset: number | null, path: PeerDeliveryPath = 'resume',
    resumeDeadline: number | null = null, wakeId: string | null = null): boolean {
    if (wakeId !== null && path !== 'steer') return false;
    // Recheck order and timing atomically after the dispatcher's final await.
    return getConnection().prepare(`UPDATE peer_messages AS p SET state = 'delivering', attempts = attempts + 1,
      cause = CASE WHEN cause GLOB 'wait_*' THEN NULL ELSE cause END,
      updated_at = ?, delivery_path = ?, proof_scan_offset = ?, next_attempt_at = ?
      WHERE p.id = ? AND ${DUE_CHAIN_HEAD}
        AND (? IS NULL OR EXISTS (SELECT 1 FROM peer_messages w WHERE w.id = ?
          AND w.to_session_id = p.to_session_id AND ${ACTIVE_WAKE}))
        AND NOT EXISTS (SELECT 1 FROM peer_messages d WHERE d.to_session_id = p.to_session_id
          AND d.state = 'delivering' AND d.id IS NOT ?)`)
      .run(nowMs, path, proofScanOffset, resumeDeadline, id, nowMs, wakeId, wakeId, wakeId).changes === 1;
  },

  /**
   * Holds a row whose delivery cannot be confirmed now as `delivering` until `untilMs`, so nothing
   * claims it. `updated_at` stays the time of its claim: what came after it is told by that.
   */
  holdUnconfirmed(id: string, from: PeerMessageState, untilMs: number): boolean {
    return getConnection().prepare(`UPDATE peer_messages SET state = 'delivering', cause = ?, next_attempt_at = ?
      WHERE id = ? AND state = ?`).run(PEER_UNCONFIRMED_CAUSE, untilMs, id, from).changes === 1;
  },

  /** Moves a row from `from` to `to`; false when its state already changed. */
  transition(id: string, from: PeerMessageState, to: PeerMessageState, change: {
    cause?: string | null; nextAttemptAt?: number | null; costUsd?: number | null; nowMs: number;
    /** The claim did not count as an attempt (a human held the session). */
    refundAttempt?: boolean;
  }): boolean {
    return getConnection().prepare(`UPDATE peer_messages SET state = ?, cause = ?, next_attempt_at = ?,
      cost_usd_charged = COALESCE(?, cost_usd_charged), updated_at = ?,
      attempts = CASE WHEN ? = 1 AND attempts > 0 THEN attempts - 1 ELSE attempts END,
      delivered_at = CASE WHEN ? = 'delivered' THEN ? ELSE delivered_at END
      WHERE id = ? AND state = ?`).run(
      to, change.cause ?? null, change.nextAttemptAt ?? null, change.costUsd ?? null, change.nowMs,
      change.refundAttempt ? 1 : 0, to, change.nowMs, id, from,
    ).changes === 1;
  },

  /**
   * Waiting rows of a target session that are not parked (a human stopped a turn there):
   * parks each one `isHeld` selects; the ids parked.
   */
  parkForSession(sessionId: string, nowMs: number, isHeld: (row: PeerMessageRow) => boolean): string[] {
    const ids = (getConnection().prepare(`SELECT ${COLUMNS} FROM peer_messages WHERE to_session_id = ?
      AND state IN ('queued', 'deferred_quota') AND COALESCE(cause, '') NOT IN ${PARKED_IN}`)
      .all(sessionId) as PeerMessageRow[]).filter(isHeld).map((row) => row.id);
    const park = getConnection().prepare(`UPDATE peer_messages SET state = 'queued', cause = ?, next_attempt_at = ?,
      updated_at = ? WHERE id = ? AND state IN ('queued', 'deferred_quota')`);
    return ids.filter((id) => park.run(PEER_PARKED_CAUSE, PEER_PARKED_UNTIL, nowMs, id).changes === 1);
  },

  /**
   * Releases parked rows of a target session (the next human turn there) with `cause`
   * (`released_by_human`), or exactly `ids` (a park undone, cause cleared); the count released.
   */
  releaseParked(sessionId: string, nowMs: number, only: { ids: readonly string[] } | null = null): number {
    const cause = only ? null : PEER_RELEASED_CAUSE;
    const scope = only ? 'AND id IN (SELECT value FROM json_each(?))' : '';
    const args: unknown[] = [cause, nowMs, sessionId, ...(only ? [JSON.stringify(only.ids)] : [])];
    return getConnection().prepare(`UPDATE peer_messages SET cause = ?, next_attempt_at = NULL, updated_at = ?
      WHERE to_session_id = ? AND state = 'queued' AND cause IN ${PARKED_IN} ${scope}`).run(...args).changes;
  },

  /**
   * A member wrote in a stopped session (ADR-280 D2): its waiting rows that were not parked
   * (replies, some timed to wake it at `wakeAt`) are due now and may join that turn
   * (`released_by_human`). A row on a retry timer of its own keeps it. The count.
   */
  releaseWaiting(sessionId: string, wakeAt: number, nowMs: number): number {
    return getConnection().prepare(`UPDATE peer_messages SET cause = ?, next_attempt_at = NULL, updated_at = ?
      WHERE to_session_id = ? AND state = 'queued' AND COALESCE(cause, '') NOT IN ${PARKED_IN}
        AND (next_attempt_at = ? OR (next_attempt_at IS NULL AND cause IS NULL))`)
      .run(PEER_RELEASED_CAUSE, nowMs, sessionId, wakeAt).changes;
  },

  /** Parked rows not released since `cutoffMs` → failed `parked_expired` (L5); the ids expired. */
  expireParked(cutoffMs: number, nowMs: number): string[] {
    const due = (getConnection().prepare(`SELECT id FROM peer_messages WHERE state = 'queued'
      AND cause IN ${PARKED_IN} AND updated_at <= ?`).all(cutoffMs) as Array<{ id: string }>).map((row) => row.id);
    const expire = getConnection().prepare(`UPDATE peer_messages SET state = 'failed', cause = 'parked_expired',
      next_attempt_at = NULL, updated_at = ? WHERE id = ? AND state = 'queued' AND cause IN ${PARKED_IN}`);
    return due.filter((id) => expire.run(nowMs, id).changes === 1);
  },

  /**
   * Sets (a time) or clears (null) the session's Stop mark on its mode records. A session
   * with no record gets one that holds the mark and no mode (ADR-280: the mark survives a
   * restart); false when it has no single owner to record it under.
   */
  setSessionParked(sessionId: string, parkedAtMs: number | null): boolean {
    const updated = getConnection().prepare('UPDATE session_permission_modes SET peer_parked_at = ? WHERE session_id = ?')
      .run(parkedAtMs, sessionId).changes > 0;
    const owner = updated || parkedAtMs === null ? null : peerMessagesDb.relayOwner(sessionId)?.userId ?? null;
    if (owner === null) return updated;
    return getConnection().prepare(`INSERT INTO session_permission_modes
      (session_id, owner_user_id, permission_mode, updated_at, peer_parked_at) VALUES (?, ?, '', ?, ?)`)
      .run(sessionId, owner, parkedAtMs, parkedAtMs).changes > 0;
  },

  /** When a member last stopped the session without writing there since, or null. */
  sessionParkedAt(sessionId: string): number | null {
    const row = getConnection().prepare('SELECT MAX(peer_parked_at) AS at FROM session_permission_modes WHERE session_id = ?')
      .get(sessionId) as { at: number | null };
    return row.at;
  },

  /**
   * Queue capacity only: recent traffic in the opposite direction reserves room for a
   * possible reply. Waking a stopped session requires a linked reply (isWakeReply).
   */
  isReply(row: Pick<PeerMessageRow, 'from_session_id' | 'to_session_id' | 'created_at'>, windowMs: number): boolean {
    return getConnection().prepare(`SELECT 1 FROM peer_messages WHERE from_session_id = ? AND to_session_id = ?
      AND created_at BETWEEN ? AND ? AND state <> 'refused' LIMIT 1`)
      .get(row.to_session_id, row.from_session_id, row.created_at - windowMs, row.created_at) !== undefined;
  },

  /** Only a direct answer to this target's recent, non-refused message can wake it after Stop. */
  isWakeReply(row: Pick<PeerMessageRow, 'parent_id' | 'chain_id' | 'from_session_id' | 'to_session_id' | 'created_at'>,
    windowMs: number): boolean {
    if (!row.parent_id) return false;
    return getConnection().prepare(`SELECT 1 FROM peer_messages WHERE id = ? AND chain_id = ?
      AND from_session_id = ? AND to_session_id = ? AND created_at BETWEEN ? AND ? AND state <> 'refused'`)
      .get(row.parent_id, row.chain_id, row.to_session_id, row.from_session_id, row.created_at - windowMs, row.created_at) !== undefined;
  },

  /** True while a target session has a parked row. */
  hasParked(sessionId: string): boolean {
    return getConnection().prepare(`SELECT 1 FROM peer_messages WHERE to_session_id = ? AND state = 'queued'
      AND cause IN ${PARKED_IN} LIMIT 1`).get(sessionId) !== undefined;
  },

  /** A member's username for display in a frame (any status), or null. */
  memberName(userId: number): string | null {
    const row = getConnection().prepare('SELECT username FROM users WHERE id = ?').get(userId) as { username: string } | undefined;
    return row ? row.username : null;
  },

  /** The relay rows of a target session whose ref is in `refs`, by ref (history markers). */
  receivedByRef(sessionId: string, refs: readonly string[]): Map<string, { id: string; delivered: boolean; steered: boolean }> {
    const out = new Map<string, { id: string; delivered: boolean; steered: boolean }>();
    if (refs.length === 0) return out;
    const marks = refs.map(() => '?').join(', ');
    const rows = getConnection().prepare(`SELECT id, ref_token, state, delivery_path FROM peer_messages WHERE to_session_id = ?
      AND state <> 'refused' AND ref_token IN (${marks})`).all(sessionId, ...refs) as
        Array<Pick<PeerMessageRow, 'id' | 'ref_token' | 'state' | 'delivery_path'>>;
    for (const row of rows) out.set(row.ref_token, { id: row.id, delivered: row.state === 'delivered', steered: row.delivery_path === 'steer' });
    return out;
  },

  /** `fromSessionId` sent `toSessionId` a message of this chain since `sinceMs`; one that never arrived is no answer. */
  answeredInChain(chainId: string, fromSessionId: string, toSessionId: string, sinceMs: number): boolean {
    return getConnection().prepare(`SELECT 1 FROM peer_messages WHERE from_session_id = ? AND to_session_id = ?
      AND chain_id = ? AND created_at >= ? AND state NOT IN ('refused', 'failed') LIMIT 1`)
      .get(fromSessionId, toSessionId, chainId, sinceMs) !== undefined;
  },

  /**
   * The row's sender opened the exchange: the first message between these two sessions in this
   * chain, not refused, is theirs. A follow-up question is then theirs too; an answer never is.
   */
  senderOpenedExchange(row: Pick<PeerMessageRow, 'chain_id' | 'from_session_id' | 'to_session_id'>): boolean {
    const first = getConnection().prepare(`SELECT from_session_id FROM peer_messages WHERE chain_id = ? AND state <> 'refused'
      AND ((from_session_id = ? AND to_session_id = ?) OR (from_session_id = ? AND to_session_id = ?))
      ORDER BY hop, created_at, id LIMIT 1`)
      .get(row.chain_id, row.from_session_id, row.to_session_id, row.to_session_id, row.from_session_id) as { from_session_id: string } | undefined;
    return first?.from_session_id === row.from_session_id;
  },

  /** Rows of a session (sent or received), newest first — the UI bubble source. */
  listForSession(sessionId: string, limit: number): PeerMessageRow[] {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM peer_messages
      WHERE from_session_id = ? OR to_session_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(sessionId, sessionId, limit) as PeerMessageRow[];
  },

  /**
   * The single spawn owner of a session, or null when there is none or more than
   * one (same rule as participants' resolveStrictSpawnOwnerUserId).
   */
  strictSpawnOwner(sessionId: string): number | null {
    const row = getConnection().prepare(`SELECT MIN(user_id) AS user_id FROM session_participants
      WHERE session_id = ? AND role = 'owner' AND attribution = 'spawn' HAVING COUNT(*) = 1`)
      .get(sessionId) as { user_id: number } | undefined;
    return row && Number.isInteger(row.user_id) && row.user_id > 0 ? row.user_id : null;
  },

  /**
   * The member a relayed turn of this session would run for: its proven starter, else the one
   * member it was only inferred for (`provenance`: the owner of the folder it was found in,
   * ADR-280 §5). Null when neither names exactly one member.
   */
  relayOwner(sessionId: string): { userId: number; inferred: boolean } | null {
    const starter = peerMessagesDb.strictSpawnOwner(sessionId);
    if (starter !== null) return { userId: starter, inferred: false };
    const row = getConnection().prepare(`SELECT MIN(user_id) AS userId FROM session_participants
      WHERE session_id = ? AND role = 'owner' HAVING COUNT(*) = 1 AND MIN(attribution) = 'provenance'`)
      .get(sessionId) as { userId: number } | undefined;
    return row && Number.isInteger(row.userId) && row.userId > 0 ? { userId: row.userId, inferred: true } : null;
  },

  /**
   * The turn running in this session is a relayed one on `payerUserId`'s account: a message to it is
   * being delivered by a turn of its own (T-2276). One only waiting to be confirmed runs nothing.
   */
  isRelayedTurnOf(sessionId: string, payerUserId: number): boolean {
    return getConnection().prepare(`SELECT 1 FROM peer_messages WHERE to_session_id = ? AND run_user_id = ?
      AND state = 'delivering' AND delivery_path = 'resume' AND COALESCE(cause, '') <> ? LIMIT 1`)
      .get(sessionId, payerUserId, PEER_UNCONFIRMED_CAUSE) !== undefined;
  },

  /**
   * Every session a person can see in a sidebar project, any harness, most recently
   * active first: not archived, native (B-29: started through nassaj, so no internal or
   * subagent rows), not of a removed harness (ADR-229) and not the temporary `agy_…` row a new
   * Antigravity run has until agy names its conversation. NOT access-filtered: the
   * caller applies the write rule to each row before showing anything.
   */
  listSidebarSessions(): SidebarSessionRow[] {
    const rows = getConnection().prepare(`SELECT s.session_id AS sessionId, s.provider AS provider,
        s.custom_name AS title, s.project_path AS projectPath,
        COALESCE(NULLIF(TRIM(p.custom_project_name), ''), NULLIF(TRIM(p.detected_name), '')) AS projectName,
        COALESCE(p.isArchived, 0) AS projectArchived, u.id AS starterUserId, u.username AS starterName,
        EXISTS (SELECT 1 FROM closed_sessions c WHERE c.session_id = s.session_id) AS closed,
        strftime('%Y-%m-%d %H:%M', COALESCE(s.updated_at, s.created_at)) AS lastActivity
      FROM sessions s
      JOIN projects p ON p.project_path = s.project_path
      LEFT JOIN session_participants o ON o.session_id = s.session_id AND o.role = 'owner'
      LEFT JOIN users u ON u.id = o.user_id
      WHERE COALESCE(s.isArchived, 0) = 0 AND ${NATIVE_SESSION_SQL} AND ${VISIBLE_HISTORY_SQL}
        AND NOT (s.provider = 'antigravity' AND s.session_id GLOB 'agy_[0-9]*')
      ORDER BY julianday(COALESCE(s.updated_at, s.created_at)) DESC, s.session_id DESC`)
      .all() as SidebarSessionDbRow[];
    return rows.map((row) => ({ ...row, projectName: row.projectName ?? path.basename(row.projectPath),
      projectArchived: row.projectArchived === 1, closed: row.closed === 1 }));
  },

  /** The session's last reported `total_cost_usd`, or null when never seen. */
  getCostTotal(sessionId: string): number | null {
    const row = getConnection().prepare('SELECT total_cost_usd FROM peer_session_cost_totals WHERE session_id = ?')
      .get(sessionId) as { total_cost_usd: number } | undefined;
    return row ? row.total_cost_usd : null;
  },

  /** Records the session's latest `total_cost_usd` (the next peer turn's baseline). */
  setCostTotal(sessionId: string, totalUsd: number, nowMs: number): void {
    getConnection().prepare(`INSERT INTO peer_session_cost_totals (session_id, total_cost_usd, updated_at)
      VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET total_cost_usd = excluded.total_cost_usd,
      updated_at = excluded.updated_at`).run(sessionId, totalUsd, nowMs);
  },

  /** The effective permission mode the member's last spawn of the session ran with, or null (a Stop mark alone is no mode). */
  getSessionMode(sessionId: string, ownerUserId: number): string | null {
    const row = getConnection().prepare(`SELECT permission_mode FROM session_permission_modes
      WHERE session_id = ? AND owner_user_id = ? AND permission_mode <> ''`).get(sessionId, ownerUserId) as { permission_mode: string } | undefined;
    return row ? row.permission_mode : null;
  },

  /** Records the mode a spawn actually handed the CLI (the newest spawn wins). */
  setSessionMode(sessionId: string, ownerUserId: number, permissionMode: string, nowMs: number): void {
    getConnection().prepare(`INSERT INTO session_permission_modes (session_id, owner_user_id, permission_mode, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(session_id, owner_user_id) DO UPDATE SET
      permission_mode = excluded.permission_mode, updated_at = excluded.updated_at`).run(sessionId, ownerUserId, permissionMode, nowMs);
  },

  /** The hop of the run an agent was born in; 0 when unknown (born in a human run). */
  getAgentOriginHop(sessionId: string, agentId: string): number {
    const row = getConnection().prepare(`SELECT origin_hop FROM peer_agent_origin_hops
      WHERE session_id = ? AND agent_id = ?`).get(sessionId, agentId) as { origin_hop: number } | undefined;
    return row ? row.origin_hop : 0;
  },

  /** Records an agent's origin hop once; a later (lower) value never overwrites it. */
  recordAgentOriginHop(sessionId: string, agentId: string, originHop: number, nowMs: number): void {
    getConnection().prepare(`INSERT INTO peer_agent_origin_hops (session_id, agent_id, origin_hop, created_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(session_id, agent_id) DO UPDATE SET
      origin_hop = MAX(origin_hop, excluded.origin_hop)`).run(sessionId, agentId, originHop, nowMs);
  },
};
