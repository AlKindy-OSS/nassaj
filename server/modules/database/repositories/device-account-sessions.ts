import crypto from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import { recordApiKeysKeptOn, revokeApiKeysForCredentialChangeOn } from '@/modules/database/repositories/api-keys.js';

type DatabaseHandle = ReturnType<typeof getConnection>;

export const DEVICE_COOKIE = '__Host-nassaj_device';
export const MAX_ACCOUNT_SLOTS = 5;
/** Idle window of a device session; renewed by sliding renewal (ADR-163 amendment 1, M6). */
export const DEVICE_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Absolute cap from creation; past it the device needs a new primary login. */
export const DEVICE_ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type DevicePrincipal = Readonly<{
  deviceSessionId: string;
  slotId: string;
  generation: number;
  userId: number;
  authorizationGeneration: number;
}>;

export type AccountWalletSnapshot = Readonly<{
  generation: number;
  activeSlotId: string | null;
  accounts: ReadonlyArray<Readonly<{
    slotId: string;
    displayName: string;
    avatarUrl: string | null;
    isActive: boolean;
    lastUsedAt: number;
  }>>;
}>;

export type IssuedDeviceSession = Readonly<{
  secret: string;
  expiresAt: number;
  /** Device session revoked by this issuance, if the request presented one. */
  revokedDeviceSessionId: string | null;
  principal: DevicePrincipal;
  wallet: AccountWalletSnapshot;
}>;

const hash = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
const id = (prefix: string): string => `${prefix}_${crypto.randomBytes(24).toString('base64url')}`;

/** Expected domain conflict surfaced without leaking database details. */
export class WalletConflictError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'WalletConflictError';
  }
}

function readSnapshotInCurrentTransaction(sessionId: string): AccountWalletSnapshot | null {
  const db = getConnection();
  const session = db.prepare(`
    SELECT id, active_slot_id, generation
    FROM device_sessions
    WHERE id = ? AND revoked_at IS NULL AND expires_at > ?
  `).get(sessionId, Date.now()) as {
    id: string; active_slot_id: string | null; generation: number;
  } | undefined;
  if (!session) return null;

  const accounts = db.prepare(`
    SELECT s.id AS slotId, u.username AS displayName,
           u.avatar_url AS avatarUrl, s.last_used_at AS lastUsedAt
    FROM device_account_slots s
    JOIN users u ON u.id = s.user_id
    WHERE s.device_session_id = ? AND s.revoked_at IS NULL
      AND u.is_active = 1 AND u.status = 'active'
      AND u.must_change_password = 0
      AND s.password_stamp = u.password_changed_at
    ORDER BY s.last_used_at DESC, s.id ASC
  `).all(sessionId) as Array<{
    slotId: string; displayName: string; avatarUrl: string | null; lastUsedAt: number;
  }>;

  return {
    generation: session.generation,
    activeSlotId: session.active_slot_id,
    accounts: accounts.map((account) => ({
      ...account,
      isActive: account.slotId === session.active_slot_id,
    })),
  };
}

/** Keeps the session row and its account rows on one SQLite read snapshot. */
function readSnapshot(sessionId: string): AccountWalletSnapshot | null {
  const db = getConnection();
  return db.inTransaction
    ? readSnapshotInCurrentTransaction(sessionId)
    : db.transaction(() => readSnapshotInCurrentTransaction(sessionId))();
}

function requirePrincipal(principal: DevicePrincipal, expectedGeneration: number): AccountWalletSnapshot {
  const current = readSnapshot(principal.deviceSessionId);
  if (!current) throw new WalletConflictError('device_session_invalid');
  if (current.generation !== expectedGeneration) {
    throw new WalletConflictError('wallet_generation_conflict');
  }
  if (!deviceAccountSessionsDb.isPrincipalCurrent(principal)) {
    throw new WalletConflictError('device_session_invalid');
  }
  return current;
}

function inImmediateTransaction<T>(operation: () => T): T {
  const db = getConnection();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Reads the issuance stamp of an account that may hold a device slot. */
function eligibleUser(userId: number): { passwordStamp: number; authorizationGeneration: number } {
  const user = getConnection().prepare(`
    SELECT password_changed_at AS passwordStamp,
           authorization_generation AS authorizationGeneration FROM users
    WHERE id = ? AND is_active = 1 AND status = 'active' AND must_change_password = 0
  `).get(userId) as { passwordStamp: number; authorizationGeneration: number } | undefined;
  if (!user || !Number.isSafeInteger(user.passwordStamp)) {
    throw new WalletConflictError('account_ineligible');
  }
  return user;
}

/** Revokes the device behind a presented secret and all of its slots. */
function revokeDeviceBySecret(secret: string, now: number): string | null {
  const db = getConnection();
  const prior = db.prepare('SELECT id FROM device_sessions WHERE secret_hash = ?')
    .get(hash(secret)) as { id: string } | undefined;
  if (!prior) return null;
  // Same order as logout(all): the active-slot trigger forbids revoking a slot
  // that a live session still points at.
  db.prepare('UPDATE device_sessions SET active_slot_id = NULL WHERE id = ?').run(prior.id);
  db.prepare(`
    UPDATE device_account_slots SET revoked_at = ?
    WHERE device_session_id = ? AND revoked_at IS NULL
  `).run(now, prior.id);
  db.prepare(`
    UPDATE device_sessions SET generation = generation + 1, revoked_at = COALESCE(revoked_at, ?)
    WHERE id = ?
  `).run(now, prior.id);
  return prior.id;
}

function insertDevice(
  sessionId: string,
  slotId: string,
  secret: string,
  slot: { userId: number; passwordStamp: number; now: number; expiresAt: number },
): void {
  const db = getConnection();
  db.prepare(`
    INSERT INTO device_sessions(id, secret_hash, expires_at, generation, created_at)
    VALUES(?, ?, ?, 1, ?)
  `).run(sessionId, hash(secret), slot.expiresAt, slot.now);
  db.prepare(`
    INSERT INTO device_account_slots(
      id, device_session_id, user_id, created_at, last_used_at, password_stamp
    ) VALUES(?, ?, ?, ?, ?, ?)
  `).run(slotId, sessionId, slot.userId, slot.now, slot.now, slot.passwordStamp);
  db.prepare('UPDATE device_sessions SET active_slot_id = ? WHERE id = ?').run(slotId, sessionId);
}

/**
 * Revokes every live device session with all of its slots on `db`, inside the
 * caller's transaction (SSO enable, ADR-194 A3): a wallet cookie that
 * existed while SSO was off must not revive when SSO is later turned off.
 * Same order as logout(all): the active-slot trigger forbids revoking a slot a
 * live session still points at. Returns the revoked device session ids.
 */
export function revokeAllLiveDeviceSessionsOn(db: DatabaseHandle, now: number): string[] {
  const live = db.prepare('SELECT id FROM device_sessions WHERE revoked_at IS NULL')
    .all() as Array<{ id: string }>;
  if (live.length === 0) return [];
  db.prepare('UPDATE device_sessions SET active_slot_id = NULL WHERE revoked_at IS NULL').run();
  db.prepare(`
    UPDATE device_account_slots SET revoked_at = ?
    WHERE revoked_at IS NULL AND device_session_id IN (SELECT id FROM device_sessions WHERE revoked_at IS NULL)
  `).run(now);
  db.prepare(`
    UPDATE device_sessions SET revoked_at = ?, generation = generation + 1 WHERE revoked_at IS NULL
  `).run(now);
  return live.map((row) => row.id);
}

/** Parameterized persistence boundary for device-bound account wallets. */
export const deviceAccountSessionsDb = {
  create(userId: number, ttlMs: number): IssuedDeviceSession {
    return deviceAccountSessionsDb.rotateDevice(null, userId, ttlMs);
  },

  /**
   * Primary-login issuance (ADR-163 amendment 1, D3/C1). In one immediate
   * transaction: revokes the device session behind `priorSecret` (valid or not)
   * with every slot, then creates a new device with a fresh secret and one
   * active slot. Nothing from the prior wallet is carried over.
   */
  rotateDevice(priorSecret: string | null, userId: number, ttlMs: number): IssuedDeviceSession {
    const secret = crypto.randomBytes(32).toString('base64url');
    const sessionId = id('device');
    const slotId = id('slot');
    const now = Date.now();
    const expiresAt = now + Math.min(ttlMs, DEVICE_ABSOLUTE_TTL_MS);
    const { authorizationGeneration, revokedDeviceSessionId } = inImmediateTransaction(() => {
      const user = eligibleUser(userId);
      const revoked = priorSecret ? revokeDeviceBySecret(priorSecret, now) : null;
      insertDevice(sessionId, slotId, secret, { userId, passwordStamp: user.passwordStamp, now, expiresAt });
      return { authorizationGeneration: user.authorizationGeneration, revokedDeviceSessionId: revoked };
    });
    return {
      secret,
      expiresAt,
      revokedDeviceSessionId,
      principal: { deviceSessionId: sessionId, slotId, generation: 1, userId, authorizationGeneration },
      wallet: readSnapshot(sessionId)!,
    };
  },

  /**
   * Sliding renewal (D3/M6), outside the resolve transaction and best effort.
   * Extends a live session past half of the idle window to `now + idle`,
   * capped at `created_at + absolute`. The UPDATE is conditional on the
   * expiry read here and on the row not being revoked, so a concurrent
   * revocation or renewal wins. Returns the new expiry or null.
   */
  slideExpiry(deviceSessionId: string, now = Date.now()): number | null {
    const db = getConnection();
    const row = db.prepare(`
      SELECT expires_at AS expiresAt, created_at AS createdAt FROM device_sessions
      WHERE id = ? AND revoked_at IS NULL AND expires_at > ?
    `).get(deviceSessionId, now) as { expiresAt: number; createdAt: number } | undefined;
    if (!row || row.expiresAt - now >= DEVICE_IDLE_TTL_MS / 2) return null;
    const next = Math.min(now + DEVICE_IDLE_TTL_MS, row.createdAt + DEVICE_ABSOLUTE_TTL_MS);
    if (next <= row.expiresAt) return null;
    const changed = db.prepare(`
      UPDATE device_sessions SET expires_at = ?
      WHERE id = ? AND revoked_at IS NULL AND expires_at = ?
    `).run(next, deviceSessionId, row.expiresAt);
    return changed.changes === 1 ? next : null;
  },

  resolve(secret: string): { principal: DevicePrincipal; wallet: AccountWalletSnapshot } | null {
    const db = getConnection();
    return db.transaction(() => {
      const row = db.prepare(`
        SELECT d.id AS deviceSessionId, d.active_slot_id AS slotId,
               d.generation, s.user_id AS userId,
               u.authorization_generation AS authorizationGeneration
        FROM device_sessions d
        JOIN device_account_slots s
          ON s.id = d.active_slot_id AND s.device_session_id = d.id AND s.revoked_at IS NULL
        JOIN users u ON u.id = s.user_id AND u.is_active = 1 AND u.status = 'active'
          AND u.must_change_password = 0 AND s.password_stamp = u.password_changed_at
        WHERE d.secret_hash = ? AND d.revoked_at IS NULL AND d.expires_at > ?
      `).get(hash(secret), Date.now()) as DevicePrincipal | undefined;
      if (!row) return null;
      const wallet = readSnapshotInCurrentTransaction(row.deviceSessionId);
      if (!wallet || wallet.generation !== row.generation
          || wallet.activeSlotId !== row.slotId) return null;
      return { principal: row, wallet };
    })();
  },

  snapshot(sessionId: string): AccountWalletSnapshot | null {
    return readSnapshot(sessionId);
  },

  slotIdForUser(sessionId: string, userId: number): string | null {
    const row = getConnection().prepare(`
      SELECT id FROM device_account_slots
      WHERE device_session_id = ? AND user_id = ? AND revoked_at IS NULL
    `).get(sessionId, userId) as { id: string } | undefined;
    return row?.id ?? null;
  },

  /** Owning user of a live slot on this device session, or null (T-1939). */
  userIdForSlot(sessionId: string, slotId: string): number | null {
    const row = getConnection().prepare(`
      SELECT user_id AS userId FROM device_account_slots
      WHERE device_session_id = ? AND id = ? AND revoked_at IS NULL
    `).get(sessionId, slotId) as { userId: number } | undefined;
    return row?.userId ?? null;
  },

  deviceSessionIdsForUser(userId: number): string[] {
    const rows = getConnection().prepare(`
      SELECT DISTINCT device_session_id AS deviceSessionId
      FROM device_account_slots WHERE user_id = ?
    `).all(userId) as Array<{ deviceSessionId: string }>;
    return rows.map((row) => row.deviceSessionId);
  },

  isPrincipalCurrent(principal: DevicePrincipal): boolean {
    const row = getConnection().prepare(`
      SELECT 1
      FROM device_sessions d
      JOIN device_account_slots s
        ON s.id = d.active_slot_id AND s.device_session_id = d.id AND s.revoked_at IS NULL
      JOIN users u ON u.id = s.user_id AND u.is_active = 1 AND u.status = 'active'
        AND u.must_change_password = 0 AND s.password_stamp = u.password_changed_at
      WHERE d.id = ? AND d.active_slot_id = ? AND d.generation = ?
        AND s.user_id = ? AND u.authorization_generation = ?
        AND d.revoked_at IS NULL AND d.expires_at > ?
    `).get(
      principal.deviceSessionId,
      principal.slotId,
      principal.generation,
      principal.userId,
      principal.authorizationGeneration,
      Date.now(),
    );
    return Boolean(row);
  },

  switch(principal: DevicePrincipal, slotId: string, expectedGeneration: number): AccountWalletSnapshot {
    return inImmediateTransaction(() => {
      requirePrincipal(principal, expectedGeneration);
      const db = getConnection();
      const slot = db.prepare(`
        SELECT s.id FROM device_account_slots s
        JOIN users u ON u.id = s.user_id
        WHERE s.id = ? AND s.device_session_id = ? AND s.revoked_at IS NULL
          AND u.is_active = 1 AND u.status = 'active' AND u.must_change_password = 0
          AND s.password_stamp = u.password_changed_at
      `).get(slotId, principal.deviceSessionId);
      if (!slot) throw new WalletConflictError('slot_not_found');
      const now = Date.now();
      db.prepare(`
        UPDATE device_sessions
        SET active_slot_id = ?, generation = generation + 1
        WHERE id = ?
      `).run(slotId, principal.deviceSessionId);
      db.prepare('UPDATE device_account_slots SET last_used_at = ? WHERE id = ?')
        .run(now, slotId);
      return readSnapshot(principal.deviceSessionId)!;
    });
  },

  add(
    principal: DevicePrincipal,
    userId: number,
    authenticatedPasswordStamp: number,
    expectedGeneration: number,
  ): AccountWalletSnapshot {
    return inImmediateTransaction(() => {
      requirePrincipal(principal, expectedGeneration);
      const db = getConnection();
      const user = db.prepare(`
        SELECT password_changed_at AS passwordStamp FROM users
        WHERE id = ? AND password_changed_at = ?
          AND is_active = 1 AND status = 'active' AND must_change_password = 0
      `).get(userId, authenticatedPasswordStamp) as { passwordStamp: number } | undefined;
      if (!user || !Number.isSafeInteger(user.passwordStamp)) {
        throw new WalletConflictError('account_credentials_changed');
      }
      const existing = db.prepare(`
        SELECT id, revoked_at AS revokedAt FROM device_account_slots
        WHERE device_session_id = ? AND user_id = ?
      `).get(principal.deviceSessionId, userId) as { id: string; revokedAt: number | null } | undefined;
      if (existing?.revokedAt === null) throw new WalletConflictError('account_already_added');
      const count = db.prepare(`
        SELECT COUNT(*) AS count FROM device_account_slots
        WHERE device_session_id = ? AND revoked_at IS NULL
      `).get(principal.deviceSessionId) as { count: number };
      if (count.count >= MAX_ACCOUNT_SLOTS) {
        throw new WalletConflictError('account_limit_reached');
      }
      const now = Date.now();
      if (existing) {
        db.prepare(`
          UPDATE device_account_slots
          SET revoked_at = NULL, last_used_at = ?, password_stamp = ?
          WHERE id = ?
        `).run(now, user.passwordStamp, existing.id);
      } else {
        db.prepare(`
          INSERT INTO device_account_slots(
            id, device_session_id, user_id, created_at, last_used_at, password_stamp
          ) VALUES(?, ?, ?, ?, ?, ?)
        `).run(id('slot'), principal.deviceSessionId, userId, now, now, user.passwordStamp);
      }
      db.prepare('UPDATE device_sessions SET generation = generation + 1 WHERE id = ?')
        .run(principal.deviceSessionId);
      return readSnapshot(principal.deviceSessionId)!;
    });
  },

  remove(principal: DevicePrincipal, slotId: string, expectedGeneration: number): AccountWalletSnapshot {
    return inImmediateTransaction(() => {
      const current = requirePrincipal(principal, expectedGeneration);
      if (current.activeSlotId === slotId) {
        throw new WalletConflictError('active_slot_cannot_be_removed');
      }
      const db = getConnection();
      const changed = db.prepare(`
        UPDATE device_account_slots SET revoked_at = ?
        WHERE id = ? AND device_session_id = ? AND revoked_at IS NULL
      `).run(Date.now(), slotId, principal.deviceSessionId);
      if (!changed.changes) throw new WalletConflictError('slot_not_found');
      db.prepare('UPDATE device_sessions SET generation = generation + 1 WHERE id = ?')
        .run(principal.deviceSessionId);
      return readSnapshot(principal.deviceSessionId)!;
    });
  },

  logout(principal: DevicePrincipal, expectedGeneration: number, all = false): {
    signedOutSlotId: string | null;
    wallet: AccountWalletSnapshot | null;
  } {
    return inImmediateTransaction(() => {
      const current = requirePrincipal(principal, expectedGeneration);
      const db = getConnection();
      const now = Date.now();
      if (all) {
        db.prepare('UPDATE device_sessions SET active_slot_id = NULL WHERE id = ?')
          .run(principal.deviceSessionId);
        db.prepare(`
          UPDATE device_account_slots SET revoked_at = ?
          WHERE device_session_id = ? AND revoked_at IS NULL
        `).run(now, principal.deviceSessionId);
        db.prepare(`
          UPDATE device_sessions SET revoked_at = ?, generation = generation + 1
          WHERE id = ?
        `).run(now, principal.deviceSessionId);
        return { signedOutSlotId: current.activeSlotId, wallet: null };
      }

      const active = current.activeSlotId;
      db.prepare('UPDATE device_sessions SET active_slot_id = NULL WHERE id = ?')
        .run(principal.deviceSessionId);
      if (active) {
        db.prepare('UPDATE device_account_slots SET revoked_at = ? WHERE id = ?')
          .run(now, active);
      }
      const fallback = db.prepare(`
        SELECT s.id FROM device_account_slots s
        JOIN users u ON u.id = s.user_id
        WHERE s.device_session_id = ? AND s.revoked_at IS NULL
          AND u.is_active = 1 AND u.status = 'active' AND u.must_change_password = 0
          AND s.password_stamp = u.password_changed_at
        ORDER BY s.last_used_at DESC, s.id ASC LIMIT 1
      `).get(principal.deviceSessionId) as { id: string } | undefined;
      db.prepare(`
        UPDATE device_sessions
        SET active_slot_id = ?, generation = generation + 1
        WHERE id = ?
      `).run(fallback?.id ?? null, principal.deviceSessionId);
      return { signedOutSlotId: active, wallet: readSnapshot(principal.deviceSessionId)! };
    });
  },

  /**
   * Changes a password, deletes every API key of the user (ADR-240 D4) and
   * atomically rotates or revokes every linked slot. `revokeApiKeys: false`
   * (T-2146, self-service change only) keeps the keys and audits that choice in
   * the same transaction; an admin reset (`forceChange`) always revokes.
   * Returns the affected device sessions and how many keys were deleted.
   */
  rotatePassword(
    userId: number,
    passwordHash: string,
    changedAt: number,
    preserveSlotId: string | null,
    forceChange: boolean,
    revokeApiKeys = true,
  ): { affected: Array<{ deviceSessionId: string; generation: number }>; revokedApiKeys: number } {
    return inImmediateTransaction(() => {
      const db = getConnection();
      const affected = db.prepare(`
        SELECT DISTINCT device_session_id AS deviceSessionId
        FROM device_account_slots WHERE user_id = ? AND revoked_at IS NULL
      `).all(userId) as Array<{ deviceSessionId: string }>;

      db.prepare(`
        UPDATE device_sessions SET active_slot_id = NULL
        WHERE active_slot_id IN (
          SELECT id FROM device_account_slots
          WHERE user_id = ? AND revoked_at IS NULL AND (? IS NULL OR id != ?)
        )
      `).run(userId, preserveSlotId, preserveSlotId);
      db.prepare(`
        UPDATE users
        SET password_hash = ?, password_changed_at = ?, must_change_password = ?
        WHERE id = ?
      `).run(passwordHash, changedAt, forceChange ? 1 : 0, userId);
      // ADR-240 D4: a credential change deletes every API key in this transaction;
      // T-2146: a self-service change may keep them (audited), a reset never does.
      const revokedApiKeys = forceChange || revokeApiKeys
        ? revokeApiKeysForCredentialChangeOn(db, userId, forceChange ? 'password_reset_by_admin' : 'password_changed')
        : recordApiKeysKeptOn(db, userId);
      db.prepare(`
        UPDATE device_account_slots SET revoked_at = ?
        WHERE user_id = ? AND revoked_at IS NULL AND (? IS NULL OR id != ?)
      `).run(changedAt, userId, preserveSlotId, preserveSlotId);
      if (preserveSlotId) {
        db.prepare(`
          UPDATE device_account_slots SET password_stamp = ?
          WHERE id = ? AND user_id = ? AND revoked_at IS NULL
        `).run(changedAt, preserveSlotId, userId);
      }

      const fallback = db.prepare(`
        SELECT s.id FROM device_account_slots s
        JOIN users u ON u.id = s.user_id
        WHERE s.device_session_id = ? AND s.revoked_at IS NULL
          AND u.is_active = 1 AND u.status = 'active' AND u.must_change_password = 0
          AND s.password_stamp = u.password_changed_at
        ORDER BY s.last_used_at DESC, s.id ASC LIMIT 1
      `);
      for (const { deviceSessionId } of affected) {
        const session = db.prepare(`
          SELECT active_slot_id AS activeSlotId FROM device_sessions
          WHERE id = ? AND revoked_at IS NULL
        `).get(deviceSessionId) as { activeSlotId: string | null } | undefined;
        if (!session) continue;
        if (!session.activeSlotId) {
          const next = fallback.get(deviceSessionId) as { id: string } | undefined;
          db.prepare('UPDATE device_sessions SET active_slot_id = ? WHERE id = ?')
            .run(next?.id ?? null, deviceSessionId);
        }
        db.prepare('UPDATE device_sessions SET generation = generation + 1 WHERE id = ?')
          .run(deviceSessionId);
      }
      const rotated = affected.map(({ deviceSessionId }) => {
        const row = db.prepare('SELECT generation FROM device_sessions WHERE id = ?')
          .get(deviceSessionId) as { generation: number };
        return { deviceSessionId, generation: row.generation };
      });
      return { affected: rotated, revokedApiKeys };
    });
  },
};
