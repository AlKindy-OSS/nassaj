/**
 * credential-grants.db — rows of `provider_credential_grants` (T-1675).
 *
 * A grant says "owner's <provider> credential may be used by grantee". The
 * repository stores and reads rows: grants, the grantee's explicit choice per
 * unit (`provider_credential_selections`, T-2159) and the grant-use audit
 * rollup. Which grant is EFFECTIVE for a spawn (the chosen one, live owner, no
 * fallback onto another grantor, no chaining) is decided by
 * `resolveCredentialPrincipal` in
 * server/services/isolation/credential-principal.js, the single seam every
 * spawn path already funnels through.
 *
 * ADR-273 §6.2: every write here also writes the credential registry in the
 * same transaction, flag on or off, so no path in this binary changes one side
 * alone (credential-registry.db.ts `mirror*`).
 *
 * `version()` is a monotonic counter bumped by every write in this process, so
 * the spawn-path cache can answer "has anything changed since I looked" without
 * a query. This install runs one server process, so in-process is enough.
 */

import { getConnection } from '@/modules/database/connection.js';
import { credentialRegistryDb } from '@/modules/database/repositories/credential-registry.db.js';
import { guardSchemaGroup } from '@/modules/database/schema-catchup-registry.js';

export type CredentialGrantRow = {
  ownerUserId: number;
  granteeUserId: number;
  provider: string;
  createdAt: string;
  declinedAt: string | null;
};

type DbRow = {
  owner_user_id: number;
  grantee_user_id: number;
  provider: string;
  created_at: string;
  declined_at: string | null;
};

/** A grantee's explicit choice for one unit: a grantor id, or null for own (T-2159). */
export type CredentialSelectionRow = {
  granteeUserId: number;
  provider: string;
  ownerUserId: number | null;
  selectedAt: string;
};

type SelectionDbRow = {
  grantee_user_id: number;
  provider: string;
  owner_user_id: number | null;
  selected_at: string;
};

/** One grantee's use of an owner's grant, aggregated from the audit (no content). */
export type CredentialGrantUseRow = {
  granteeUserId: number;
  sessions: number;
  lastUsedAt: string;
};

const SELECTION_COLUMNS = 'grantee_user_id, provider, owner_user_id, selected_at';

const toSelection = (row: SelectionDbRow): CredentialSelectionRow => ({
  granteeUserId: row.grantee_user_id,
  provider: row.provider,
  ownerUserId: row.owner_user_id,
  selectedAt: row.selected_at,
});

/** Uses of a grantor's PRIMARY; an extra key's use carries its own `credentialId` (ADR-273 §3.8). */
const GRANT_USE_WHERE = `action = 'credential_grant_used' AND user_id IS NOT NULL
  AND json_extract(metadata, '$.ownerUserId') = ? AND json_extract(metadata, '$.provider') = ?
  AND json_extract(metadata, '$.credentialId') IS NULL`;

const SELECT_COLUMNS =
  'owner_user_id, grantee_user_id, provider, created_at, declined_at';

let writeVersion = 0;

function numericUserId(userId: string | number | null | undefined): number | null {
  if (userId === null || userId === undefined || userId === '') return null;
  const parsed = Number(userId);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function toPublic(row: DbRow): CredentialGrantRow {
  return {
    ownerUserId: row.owner_user_id,
    granteeUserId: row.grantee_user_id,
    provider: row.provider,
    createdAt: row.created_at,
    declinedAt: row.declined_at,
  };
}

const credentialGrantsDbUnguarded = {
  /** Monotonic write counter for cache invalidation (in-process). */
  version(): number {
    return writeVersion;
  },

  /** Every grant this owner has given, all providers, oldest first. */
  listByOwner(ownerUserId: string | number | null | undefined): CredentialGrantRow[] {
    const owner = numericUserId(ownerUserId);
    if (owner === null) return [];
    const rows = getConnection()
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM provider_credential_grants
          WHERE owner_user_id = ?
          ORDER BY provider ASC, created_at ASC, grantee_user_id ASC`,
      )
      .all(owner) as DbRow[];
    return rows.map(toPublic);
  },

  /** Direct grants including unselected ones, excluding disabled or deleted owners. */
  activeOwnerIds(grantee: number, provider: string): number[] {
    const rows = getConnection().prepare(
      `SELECT g.owner_user_id FROM provider_credential_grants g
         JOIN users u ON u.id = g.owner_user_id
        WHERE g.grantee_user_id = ? AND g.provider = ?
          AND u.is_active = 1 AND u.status = 'active'
        ORDER BY g.created_at ASC, g.owner_user_id ASC`,
    ).all(grantee, provider) as Array<{ owner_user_id: number }>;
    return rows.map(row => row.owner_user_id);
  },

  /** Every grant offered to this grantee, declined ones included, oldest first. */
  listByGrantee(granteeUserId: string | number | null | undefined): CredentialGrantRow[] {
    const grantee = numericUserId(granteeUserId);
    if (grantee === null) return [];
    const rows = getConnection()
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM provider_credential_grants
          WHERE grantee_user_id = ?
          ORDER BY provider ASC, created_at ASC, owner_user_id ASC`,
      )
      .all(grantee) as DbRow[];
    return rows.map(toPublic);
  },

  /**
   * Non-declined grants offered to `grantee` for `provider` whose owner is an
   * ACTIVE account, oldest first. The first one is the effective grant; an owner
   * who was disabled or deleted stops sharing without any bookkeeping.
   */
  listUsableForGrantee(
    granteeUserId: string | number | null | undefined,
    provider: string,
  ): CredentialGrantRow[] {
    const grantee = numericUserId(granteeUserId);
    if (grantee === null || !provider) return [];
    const rows = getConnection()
      .prepare(
        `SELECT g.owner_user_id, g.grantee_user_id, g.provider, g.created_at, g.declined_at
           FROM provider_credential_grants g
           JOIN users u ON u.id = g.owner_user_id
          WHERE g.grantee_user_id = ? AND g.provider = ? AND g.declined_at IS NULL
            AND u.is_active = 1 AND u.status = 'active'
          ORDER BY g.created_at ASC, g.owner_user_id ASC`,
      )
      .all(grantee, provider) as DbRow[];
    return rows.map(toPublic);
  },

  /**
   * Every usable grant offered to `grantee` across ALL providers (same
   * predicate as listUsableForGrantee), oldest first — one query per spawn.
   */
  listUsableByGrantee(granteeUserId: string | number | null | undefined): CredentialGrantRow[] {
    const grantee = numericUserId(granteeUserId);
    if (grantee === null) return [];
    const rows = getConnection()
      .prepare(
        `SELECT g.owner_user_id, g.grantee_user_id, g.provider, g.created_at, g.declined_at
           FROM provider_credential_grants g
           JOIN users u ON u.id = g.owner_user_id
          WHERE g.grantee_user_id = ? AND g.declined_at IS NULL
            AND u.is_active = 1 AND u.status = 'active'
          ORDER BY g.created_at ASC, g.owner_user_id ASC`,
      )
      .all(grantee) as DbRow[];
    return rows.map(toPublic);
  },

  /** The grantee's explicit choice for `provider`, or null when none was ever recorded. */
  getSelection(
    granteeUserId: string | number | null | undefined,
    provider: string,
  ): CredentialSelectionRow | null {
    const grantee = numericUserId(granteeUserId);
    if (grantee === null || !provider) return null;
    const row = getConnection()
      .prepare(`SELECT ${SELECTION_COLUMNS} FROM provider_credential_selections
                 WHERE grantee_user_id = ? AND provider = ?`)
      .get(grantee, provider) as SelectionDbRow | undefined;
    return row ? toSelection(row) : null;
  },

  /** Every explicit choice of this grantee, all units — one query per spawn. */
  listSelectionsByGrantee(granteeUserId: string | number | null | undefined): CredentialSelectionRow[] {
    const grantee = numericUserId(granteeUserId);
    if (grantee === null) return [];
    const rows = getConnection()
      .prepare(`SELECT ${SELECTION_COLUMNS} FROM provider_credential_selections
                 WHERE grantee_user_id = ? ORDER BY provider ASC`)
      .all(grantee) as SelectionDbRow[];
    return rows.map(toSelection);
  },

  /**
   * Records the grantee's explicit choice (`ownerUserId` null = own credential).
   * The caller checks that a grant from that owner exists; this only stores it.
   */
  select(granteeUserId: string | number, provider: string, ownerUserId: string | number | null): void {
    const grantee = numericUserId(granteeUserId);
    const owner = ownerUserId === null ? null : numericUserId(ownerUserId);
    if (grantee === null || !provider || (ownerUserId !== null && owner === null) || owner === grantee) {
      throw new Error('credential selection requires a valid grantee, provider and owner');
    }
    getConnection().transaction(() => {
      getConnection()
        .prepare(`INSERT INTO provider_credential_selections (grantee_user_id, provider, owner_user_id)
                  VALUES (?, ?, ?)
                  ON CONFLICT (grantee_user_id, provider)
                  DO UPDATE SET owner_user_id = excluded.owner_user_id, selected_at = CURRENT_TIMESTAMP`)
        .run(grantee, provider, owner);
      credentialRegistryDb.mirrorSelection(grantee, provider, owner);
    })();
    writeVersion += 1;
  },

  /**
   * True once `credential_grant_used` was recorded for this grantee and session: on the
   * owner's primary of the unit, or on the extra key named by `credentialId`.
   */
  hasGrantUse(
    granteeUserId: number, ownerUserId: number, provider: string, sessionId: string, credentialId: string | null = null,
  ): boolean {
    if (credentialId !== null) {
      return getConnection().prepare(`SELECT 1 FROM audit_log WHERE action = 'credential_grant_used' AND user_id = ?
        AND json_extract(metadata, '$.credentialId') = ? AND json_extract(metadata, '$.sessionId') = ? LIMIT 1`)
        .get(granteeUserId, credentialId, sessionId) !== undefined;
    }
    return getConnection()
      .prepare(`SELECT 1 FROM audit_log WHERE ${GRANT_USE_WHERE} AND user_id = ?
                  AND json_extract(metadata, '$.sessionId') = ? LIMIT 1`)
      .get(ownerUserId, provider, granteeUserId, sessionId) !== undefined;
  },

  /**
   * Who used `owner`'s grant of `provider`, from the audit: per grantee, the
   * number of recorded sessions and the last use. Newest first, paginated.
   */
  listGrantUseByOwner(
    ownerUserId: number,
    provider: string,
    page: { limit: number; offset: number },
  ): { items: CredentialGrantUseRow[]; total: number } {
    const db = getConnection();
    const items = db
      .prepare(`SELECT user_id AS granteeUserId, COUNT(*) AS sessions, MAX(created_at) AS lastUsedAt
                  FROM audit_log WHERE ${GRANT_USE_WHERE}
                 GROUP BY user_id ORDER BY lastUsedAt DESC, user_id ASC LIMIT ? OFFSET ?`)
      .all(ownerUserId, provider, page.limit, page.offset) as CredentialGrantUseRow[];
    const { total } = db
      .prepare(`SELECT COUNT(DISTINCT user_id) AS total FROM audit_log WHERE ${GRANT_USE_WHERE}`)
      .get(ownerUserId, provider) as { total: number };
    return { items, total };
  },

  /**
   * Creates the grant if absent; an existing row (declined or not) is left as
   * is. A grantee who has never chosen for this unit gets this grant as their
   * explicit choice (T-2159); an existing choice — own, another grantor, or a
   * lost one — is never changed by someone else's grant.
   */
  grant(
    ownerUserId: string | number,
    granteeUserId: string | number,
    provider: string,
  ): boolean {
    const owner = numericUserId(ownerUserId);
    const grantee = numericUserId(granteeUserId);
    if (owner === null || grantee === null || owner === grantee || !provider) {
      throw new Error('credential grant requires two distinct valid user ids and a provider');
    }
    const inserted = getConnection().transaction(() => {
      const result = getConnection()
        .prepare(
          `INSERT OR IGNORE INTO provider_credential_grants (owner_user_id, grantee_user_id, provider)
           VALUES (?, ?, ?)`,
        )
        .run(owner, grantee, provider);
      if (result.changes === 0) return false;
      getConnection()
        .prepare(`INSERT OR IGNORE INTO provider_credential_selections (grantee_user_id, provider, owner_user_id)
                  VALUES (?, ?, ?)`)
        .run(grantee, provider, owner);
      credentialRegistryDb.mirrorGrant(owner, grantee, provider);
      return true;
    })();
    if (inserted) writeVersion += 1;
    return inserted;
  },

  /**
   * Owner-side revocation: the row disappears for both parties. The grantee's
   * selection is kept, so a grantee who chose this owner falls back to their
   * own credential instead of moving onto another grantor (T-2159).
   */
  revoke(
    ownerUserId: string | number,
    granteeUserId: string | number,
    provider: string,
  ): boolean {
    const owner = numericUserId(ownerUserId);
    const grantee = numericUserId(granteeUserId);
    if (owner === null || grantee === null || !provider) return false;
    const changes = getConnection().transaction(() => {
      const result = getConnection()
        .prepare(
          `DELETE FROM provider_credential_grants
            WHERE owner_user_id = ? AND grantee_user_id = ? AND provider = ?`,
        )
        .run(owner, grantee, provider);
      credentialRegistryDb.mirrorRevoke(owner, grantee, provider);
      return result.changes;
    })();
    if (changes > 0) writeVersion += 1;
    return changes > 0;
  },

  /**
   * Grantee-side switch. `declined = true` parks the grant (the grantee runs on
   * their own credential); `false` picks it back up. Returns false when no such
   * row exists — a grantee cannot conjure a grant by "accepting" one.
   */
  setDeclined(
    ownerUserId: string | number,
    granteeUserId: string | number,
    provider: string,
    declined: boolean,
  ): boolean {
    const owner = numericUserId(ownerUserId);
    const grantee = numericUserId(granteeUserId);
    if (owner === null || grantee === null || !provider) return false;
    const changes = getConnection().transaction(() => {
      const result = getConnection()
        .prepare(
          `UPDATE provider_credential_grants
              SET declined_at = ${declined ? 'CURRENT_TIMESTAMP' : 'NULL'}
            WHERE owner_user_id = ? AND grantee_user_id = ? AND provider = ?`,
        )
        .run(owner, grantee, provider);
      if (result.changes > 0) credentialRegistryDb.mirrorDeclined(owner, grantee, provider, declined);
      return result.changes;
    })();
    if (changes > 0) writeVersion += 1;
    return changes > 0;
  },
};
/** ADR-242 C-1: methods touching catch-up group objects refuse with 503 when the group failed. */
export const credentialGrantsDb = guardSchemaGroup('credential_grants', credentialGrantsDbUnguarded);
