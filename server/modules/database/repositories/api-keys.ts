/**
 * API keys repository.
 *
 * Manages API keys used for external/programmatic access to the backend.
 * Keys are prefixed with `ck_` and tied to a user via foreign key.
 */

import crypto from 'crypto';

import type Database from 'better-sqlite3';

import {
  API_KEY_PREFIX_LENGTH,
  digestApiKey,
} from '@/modules/database/api-key-digest.js';
import { getConnection } from '@/modules/database/connection.js';
import { recordStrictAuditOnConnection } from '@/modules/database/repositories/audit-log.js';
import {
  API_KEY_ROLE_SQL,
  apiKeyCredentialState,
  apiKeySsoAttestationClause,
  type ApiKeyCredentialState,
} from '@/modules/database/repositories/api-key-sso-window.js';

type ApiKeyRow = {
  id: number;
  key_name: string;
  api_key: string;
  key_prefix: string;
  created_at: string;
  last_used: string | null;
  is_active: number;
};

export const MAX_API_KEYS_PER_USER = 20;
export const MAX_API_KEY_NAME_LENGTH = 80;

export class ApiKeyInputError extends Error {
  constructor(public readonly code: 'invalid_name' | 'limit_reached' | 'identity_changed') {
    super(code);
    this.name = 'ApiKeyInputError';
  }
}

/**
 * ADR-240 D3: the login the caller authenticated with. Create and re-enable
 * write only while the user row still carries exactly this generation and
 * password stamp, so a request authenticated by a token that a concurrent
 * password change just killed cannot mint or revive a key.
 */
export type ApiKeyWriteFence = Readonly<{
  authorizationGeneration: number;
  passwordChangedAt: number | null;
}>;

/** Why every API key of a user is deleted on a credential change (ADR-240 D4). */
export type ApiKeyCredentialChangeTrigger = 'password_changed' | 'password_reset_by_admin';

type FencePrincipal = Readonly<{
  authorization_generation?: unknown;
  authorizationGeneration?: unknown;
  password_changed_at?: unknown;
}>;

/** Builds the write fence from the request's authenticated principal (req.user). */
export function apiKeyFenceOf(principal: FencePrincipal): ApiKeyWriteFence {
  const generation = principal.authorization_generation ?? principal.authorizationGeneration;
  const stamp = principal.password_changed_at;
  return {
    authorizationGeneration: generation as number,
    passwordChangedAt: stamp === undefined ? null : stamp as number | null,
  };
}

/** Throws unless the fence names a positive integer generation and an integer-or-null stamp. */
function assertWriteFence(fence: ApiKeyWriteFence | undefined): asserts fence is ApiKeyWriteFence {
  const generation = fence?.authorizationGeneration;
  const stamp = fence?.passwordChangedAt;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0
    || !(stamp === null || (typeof stamp === 'number' && Number.isSafeInteger(stamp)))) {
    throw new TypeError('api_key_fence_invalid');
  }
}

/** The fence predicate over users; binds (userId, generation, stamp). `IS ?` is NULL-safe. */
const FENCE_SQL = `EXISTS (SELECT 1 FROM users WHERE id = ? AND authorization_generation = ?
  AND password_changed_at IS ? AND is_active = 1 AND status = 'active')`;

const fenceParams = (userId: number, fence: ApiKeyWriteFence) =>
  [userId, fence.authorizationGeneration, fence.passwordChangedAt] as const;

/**
 * Deletes every API key of `userId` on `db` and, when any existed, writes the
 * strict `api_keys_revoked` audit (trigger, target and count only). Must run
 * inside the caller's credential-change transaction, so a failed delete or
 * audit rolls the password change back (ADR-240 D4). Returns the count.
 */
export function revokeApiKeysForCredentialChangeOn(
  db: Database.Database,
  userId: number,
  trigger: ApiKeyCredentialChangeTrigger,
): number {
  if (!db.inTransaction) throw new Error('API_KEY_REVOCATION_TRANSACTION_REQUIRED');
  const count = db.prepare('DELETE FROM api_keys WHERE user_id = ?').run(userId).changes;
  if (count > 0) {
    recordStrictAuditOnConnection(db, 'api_keys_revoked', {
      userId, metadata: { trigger, targetUserId: userId, count },
    });
  }
  return count;
}

/**
 * T-2146: the self-service password change where the user chose to keep their
 * API keys. Deletes nothing; writes the strict `api_keys_kept` audit (trigger,
 * target and count only) on `db`, inside the caller's credential-change
 * transaction so a failed audit rolls the password change back. Returns 0, the
 * number of keys revoked.
 */
export function recordApiKeysKeptOn(db: Database.Database, userId: number): number {
  if (!db.inTransaction) throw new Error('API_KEY_REVOCATION_TRANSACTION_REQUIRED');
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM api_keys WHERE user_id = ?')
    .get(userId) as { count: number };
  recordStrictAuditOnConnection(db, 'api_keys_kept', {
    userId, metadata: { trigger: 'password_changed', targetUserId: userId, count },
  });
  return 0;
}

type CreateApiKeyResult = {
  id: number | bigint;
  keyName: string;
  apiKey: string;
};

type ValidatedApiKeyUser = {
  id: number;
  username: string;
  role: 'owner' | 'admin' | 'user';
  api_key_id: number;
  authorization_generation: number;
};

/** Outcome of resolveApiKey: the owning user, or why the key was refused. */
export type ApiKeyResolution =
  | { ok: true; user: ValidatedApiKeyUser }
  | { ok: false; reason: 'invalid' | 'sso_attestation_expired' };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Generates a cryptographically random API key with the `ck_` prefix. */
function generateApiKey(): string {
  return 'ck_' + crypto.randomBytes(32).toString('hex');
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const apiKeysDb = {
  generateApiKey,

  /**
   * Creates a new API key for the given user and returns it for one-time display.
   * One immediate transaction holds the 20-key cap and the fenced insert; a stale
   * `fence` stores nothing and throws `identity_changed` (ADR-240 D3). The
   * creation is strictly audited with the key id only (D5).
   */
  createApiKey(userId: number, keyName: string, fence: ApiKeyWriteFence): CreateApiKeyResult {
    assertWriteFence(fence);
    const db = getConnection();
    const normalizedName = typeof keyName === 'string' ? keyName.trim() : '';
    if (normalizedName.length === 0 || normalizedName.length > MAX_API_KEY_NAME_LENGTH) {
      throw new ApiKeyInputError('invalid_name');
    }

    return db.transaction(() => {
      const count = db
        .prepare('SELECT COUNT(*) AS count FROM api_keys WHERE user_id = ?')
        .get(userId) as { count: number };
      if (count.count >= MAX_API_KEYS_PER_USER) {
        throw new ApiKeyInputError('limit_reached');
      }

      const apiKey = generateApiKey();
      const keyDigest = digestApiKey(apiKey);
      if (!keyDigest) throw new Error('generated_api_key_invalid');
      const result = db
        .prepare(`INSERT INTO api_keys (user_id, key_name, key_digest, key_prefix)
          SELECT ?, ?, ?, ? WHERE ${FENCE_SQL}`)
        .run(userId, normalizedName, keyDigest, apiKey.slice(0, API_KEY_PREFIX_LENGTH),
          ...fenceParams(userId, fence));
      if (result.changes !== 1) throw new ApiKeyInputError('identity_changed');
      recordStrictAuditOnConnection(db, 'api_key_created', {
        userId, metadata: { apiKeyId: Number(result.lastInsertRowid) },
      });
      return { id: result.lastInsertRowid, keyName: normalizedName, apiKey };
    }).immediate();
  },

  /** Lists all API keys for a user, most recent first. */
  getApiKeys(userId: number): ApiKeyRow[] {
    const db = getConnection();
    return db
      .prepare(
        `SELECT id, key_name, key_prefix || '...' AS api_key, key_prefix,
                created_at, last_used, is_active
         FROM api_keys WHERE user_id = ? ORDER BY created_at DESC`
      )
      .all(userId) as ApiKeyRow[];
  },

  /**
   * Resolves an API key to its owning user, or says why it is refused.
   * `last_used` is stamped only on success.
   *
   * SEC-APIKEY-STATUS: the owner must be fully active (`is_active = 1 AND
   * status = 'active'`), exactly like every JWT path (`userDb.getUserById`).
   *
   * T-1946: an SSO-linked non-owner is refused with `sso_attestation_expired`
   * once their newest SSO sign-in is older than the owner's window (see
   * api-key-sso-window.ts). The key itself is untouched, so the next SSO
   * sign-in makes it work again.
   *
   * B-464: the owner's CURRENT role must be owner/admin; a member's key (minted
   * before the creation gate) or a demoted admin's key is refused as `invalid`.
   */
  resolveApiKey(apiKey: string, nowMs: number = Date.now()): ApiKeyResolution {
    const keyDigest = digestApiKey(apiKey);
    if (!keyDigest) return { ok: false, reason: 'invalid' };
    const db = getConnection();
    const clause = apiKeySsoAttestationClause(db, nowMs);
    const row = db
      .prepare(
        `SELECT u.id, u.username, u.role, u.authorization_generation, ak.id as api_key_id,
                CASE WHEN ${clause.sql} THEN 1 ELSE 0 END AS sso_attested
         FROM api_keys ak
         JOIN users u ON ak.user_id = u.id
         WHERE ak.key_digest = ?
           AND ak.is_active = 1
           AND u.is_active = 1
           AND u.status = 'active'
           AND ${API_KEY_ROLE_SQL}`
      )
      .get(...clause.params, keyDigest) as
      | (ValidatedApiKeyUser & { sso_attested: number })
      | undefined;

    if (!row) return { ok: false, reason: 'invalid' };
    if (row.sso_attested !== 1) return { ok: false, reason: 'sso_attestation_expired' };
    db.prepare('UPDATE api_keys SET last_used = CURRENT_TIMESTAMP WHERE id = ?').run(row.api_key_id);
    return {
      ok: true,
      user: {
        id: row.id,
        username: row.username,
        role: row.role,
        api_key_id: row.api_key_id,
        authorization_generation: row.authorization_generation,
      },
    };
  },

  /**
   * Revalidates the exact credential row and its immutable owning principal,
   * including the SSO attestation window (T-1946).
   */
  isAuthenticationPrincipalCurrent(
    apiKeyId: number,
    userId: number,
    authorizationGeneration: number,
  ): boolean {
    return apiKeysDb.authenticationPrincipalState(apiKeyId, userId, authorizationGeneration)
      === 'current';
  },

  /**
   * Same check as isAuthenticationPrincipalCurrent, but says why a principal is
   * refused, so a caller can answer `api_key_sso_attestation_expired`.
   */
  authenticationPrincipalState(
    apiKeyId: number,
    userId: number,
    authorizationGeneration: number,
  ): ApiKeyCredentialState {
    if (!Number.isSafeInteger(authorizationGeneration) || authorizationGeneration <= 0) {
      return 'invalid';
    }
    return apiKeyCredentialState(getConnection(), { apiKeyId, userId, authorizationGeneration });
  },

  /**
   * Permanently removes an API key. Returns true if a row was deleted. Never
   * fenced: removing authority must always work (ADR-240 D3, D5). Audited
   * strictly in the same transaction.
   */
  deleteApiKey(userId: number, apiKeyId: number): boolean {
    const db = getConnection();
    return db.transaction(() => {
      const result = db
        .prepare('DELETE FROM api_keys WHERE id = ? AND user_id = ?')
        .run(apiKeyId, userId);
      if (result.changes === 0) return false;
      recordStrictAuditOnConnection(db, 'api_key_deleted', { userId, metadata: { apiKeyId } });
      return true;
    }).immediate();
  },

  /**
   * Permanently removes every API key of a user and returns how many were
   * removed (T-1939: the IdP withdrew the member's grant or signed them out).
   * Deleted, not disabled, so the member cannot re-enable a revoked key.
   */
  revokeAllForUser(userId: number): number {
    return getConnection()
      .prepare('DELETE FROM api_keys WHERE user_id = ?')
      .run(userId).changes;
  },

  /**
   * Enables or disables an API key without deleting it. `fence` is mandatory;
   * only a re-enable is fenced (a disable only reduces authority). A stale
   * fence on re-enable changes nothing and throws `identity_changed`; an
   * unknown key returns false. Audited strictly with the key id (ADR-240 D5).
   */
  toggleApiKey(
    userId: number,
    apiKeyId: number,
    isActive: boolean,
    fence: ApiKeyWriteFence,
  ): boolean {
    assertWriteFence(fence);
    const db = getConnection();
    return db.transaction(() => {
      const result = isActive
        ? db.prepare(`UPDATE api_keys SET is_active = 1 WHERE id = ? AND user_id = ? AND ${FENCE_SQL}`)
          .run(apiKeyId, userId, ...fenceParams(userId, fence))
        : db.prepare('UPDATE api_keys SET is_active = 0 WHERE id = ? AND user_id = ?').run(apiKeyId, userId);
      if (result.changes === 0) {
        const exists = db.prepare('SELECT 1 FROM api_keys WHERE id = ? AND user_id = ?').get(apiKeyId, userId);
        if (exists && isActive) throw new ApiKeyInputError('identity_changed');
        return false;
      }
      recordStrictAuditOnConnection(db, 'api_key_toggled', { userId, metadata: { apiKeyId, isActive } });
      return true;
    }).immediate();
  },
};
