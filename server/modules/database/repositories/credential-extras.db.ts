/**
 * credential-extras.db — the ADR-273 P2 rows behind `/api/credentials`: a member's named
 * credentials, who each one is shared with, and what is shared with a member. Rows only: who may
 * change what is decided by the caller (named-credentials.service.ts), who runs on what by
 * `resolveCredentialChoice`.
 *
 * Grants, declines and choices of a PRIMARY go through credential-grants.db.ts, which writes both
 * the legacy table and the registry (§6.2). The writes here are for EXTRA credentials, which have
 * no legacy row; a default on an extra writes the legacy choice as "own" in the same transaction.
 */
import crypto from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import { REGISTRY_UNITS } from '@/modules/database/credential-registry.migration.js';
import { credentialGrantsDb, type CredentialGrantUseRow } from '@/modules/database/repositories/credential-grants.db.js';
import { guardSchemaGroup } from '@/modules/database/schema-catchup-registry.js';

/** A stored credential with what the settings list shows (no secret is ever stored). */
export type NamedCredentialRow = {
  id: string;
  ownerUserId: number;
  unit: string;
  kind: 'subscription' | 'api_key' | null;
  seq: number;
  isPrimary: boolean;
  displayName: string | null;
  createdAt: string;
};

/** One member a credential is shared with, and their answer. */
export type CredentialGranteeRow = { credentialId: string; userId: number; createdAt: string; declinedAt: string | null };

/** A credential shared with a member by an active owner. */
export type SharedCredentialRow = NamedCredentialRow & { sharedAt: string; declinedAt: string | null };

type CredentialDbRow = Omit<NamedCredentialRow, 'isPrimary'> & { isPrimary: number };

const COLUMNS = `c.id, c.owner_user_id AS ownerUserId, c.unit, c.kind, c.seq, c.is_primary AS isPrimary,
  c.display_name AS displayName, c.created_at AS createdAt`;

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** `c` + 20 lowercase base32 characters (100 random bits). */
const newCredentialId = (): string =>
  `c${[...crypto.randomBytes(20)].map((byte) => ID_ALPHABET[byte & 31]).join('')}`;

/** A removed harness's credential (ADR-229) stays stored and is never listed or found. */
const isListed = (row: CredentialDbRow): boolean => row.isPrimary === 0 || REGISTRY_UNITS.includes(row.unit);

const toRow = <T extends CredentialDbRow>(row: T) => ({ ...row, isPrimary: row.isPrimary === 1 });

/** A member's default for a requirement unit, registry side. */
function writeDefault(userId: number, requirementUnit: string, credentialId: string): void {
  // The legacy choice becomes "own" (§6.2); its mirror writes the registry, then the extra wins.
  credentialGrantsDb.select(userId, requirementUnit, null);
  getConnection().prepare(`UPDATE credential_defaults SET credential_id = ?, selected_at = CURRENT_TIMESTAMP
    WHERE user_id = ? AND unit = ?`).run(credentialId, userId, requirementUnit);
}

const hasChoice = (userId: number, unit: string): boolean =>
  getConnection().prepare(`SELECT 1 FROM credential_defaults WHERE user_id = ? AND unit = ?
    UNION ALL SELECT 1 FROM provider_credential_selections WHERE grantee_user_id = ? AND provider = ?`)
    .get(userId, unit, userId, unit) !== undefined;

const credentialExtrasDbUnguarded = {
  /** Every stored, non-removed credential of a member, oldest first per unit. */
  listOwned(ownerUserId: number): NamedCredentialRow[] {
    return (getConnection().prepare(`SELECT ${COLUMNS} FROM credentials c
      WHERE c.owner_user_id = ? AND c.removed_at IS NULL ORDER BY c.unit, c.seq`).all(ownerUserId) as CredentialDbRow[]).filter(isListed).map(toRow);
  },

  /** Whom each of a member's credentials is shared with, oldest grant first. */
  listGrantees(ownerUserId: number): CredentialGranteeRow[] {
    return getConnection().prepare(`SELECT g.credential_id AS credentialId, g.grantee_user_id AS userId,
        g.created_at AS createdAt, g.declined_at AS declinedAt
      FROM credential_grants g JOIN credentials c ON c.id = g.credential_id
      WHERE c.owner_user_id = ? AND c.removed_at IS NULL
      ORDER BY g.created_at, g.grantee_user_id`).all(ownerUserId) as CredentialGranteeRow[];
  },

  /** What active owners share with a member, declined ones included. */
  listShared(granteeUserId: number): SharedCredentialRow[] {
    return (getConnection().prepare(`SELECT ${COLUMNS}, g.created_at AS sharedAt, g.declined_at AS declinedAt
      FROM credential_grants g JOIN credentials c ON c.id = g.credential_id JOIN users u ON u.id = c.owner_user_id
      WHERE g.grantee_user_id = ? AND c.removed_at IS NULL AND u.is_active = 1 AND u.status = 'active'
      ORDER BY c.unit, g.created_at, c.id`).all(granteeUserId) as Array<CredentialDbRow & { sharedAt: string; declinedAt: string | null }>).filter(isListed).map(toRow);
  },

  /** One non-removed credential, or null. Ids are not capabilities: the caller checks who asks. */
  find(id: string): NamedCredentialRow | null {
    const row = getConnection().prepare(`SELECT ${COLUMNS} FROM credentials c WHERE c.id = ? AND c.removed_at IS NULL`)
      .get(id) as CredentialDbRow | undefined;
    return row && isListed(row) ? toRow(row) : null;
  },

  /**
   * A credential for a notice, for `viewerId` only: their own one, a removed one included, or one an
   * active owner shares with them. One whose sharing ended, still named by a default or a chat's
   * pin, comes `formerShare`: its name is the owner's again. Null for anyone else.
   */
  describeFor(id: string, viewerId: number): (NamedCredentialRow & { formerShare: boolean }) | null {
    const row = getConnection().prepare(`SELECT ${COLUMNS}, (c.owner_user_id <> @viewerId AND NOT (c.removed_at IS NULL AND EXISTS (
        SELECT 1 FROM credential_grants g JOIN users u ON u.id = c.owner_user_id
        WHERE g.credential_id = @id AND g.grantee_user_id = @viewerId AND u.is_active = 1 AND u.status = 'active'))) AS formerShare
      FROM credentials c WHERE c.id = @id AND (c.owner_user_id = @viewerId
      OR EXISTS (SELECT 1 FROM credential_grants WHERE credential_id = @id AND grantee_user_id = @viewerId)
      OR EXISTS (SELECT 1 FROM credential_defaults WHERE credential_id = @id AND user_id = @viewerId)
      OR EXISTS (SELECT 1 FROM session_credential_pins WHERE credential_id = @id AND user_id = @viewerId))`)
      .get({ id, viewerId }) as (CredentialDbRow & { formerShare: number }) | undefined;
    if (!row || !isListed(row)) return null;
    const formerShare = row.formerShare === 1;
    return { ...row, isPrimary: row.isPrimary === 1, formerShare, displayName: formerShare ? null : row.displayName };
  },

  /**
   * True when any row shows the member had a credential or a choice for `unit`: a default, a share
   * (declined too), a pin, a recorded chat of `harnesses`, or another key, a deleted one included.
   */
  hadCredential(userId: number, { unit, storageUnits, harnesses, exceptId }: {
    unit: string; storageUnits: string[]; harnesses: string[]; exceptId: string | null;
  }): boolean {
    return hasChoice(userId, unit) || getConnection().prepare(`
      SELECT 1 FROM session_credential_pins WHERE user_id = @userId AND unit = @unit
      UNION ALL SELECT 1 FROM credential_grants g JOIN credentials c ON c.id = g.credential_id
        WHERE g.grantee_user_id = @userId AND c.unit IN (SELECT value FROM json_each(@units))
      UNION ALL SELECT 1 FROM credentials WHERE owner_user_id = @userId AND is_primary = 0 AND id IS NOT @exceptId
        AND unit IN (SELECT value FROM json_each(@units))
      UNION ALL SELECT 1 FROM session_participants p JOIN sessions s ON s.session_id = p.session_id
        WHERE p.user_id = @userId AND s.provider IN (SELECT value FROM json_each(@harnesses))
      LIMIT 1`).get({
      userId, unit, exceptId, units: JSON.stringify([unit, ...storageUnits]), harnesses: JSON.stringify(harnesses),
    }) !== undefined;
  },

  /** True when another live credential of the same owner and unit carries this name. */
  nameTaken(ownerUserId: number, unit: string, displayName: string, exceptId: string | null): boolean {
    return getConnection().prepare(`SELECT 1 FROM credentials WHERE owner_user_id = ? AND unit = ?
      AND display_name = ? AND removed_at IS NULL AND id IS NOT ?`).get(ownerUserId, unit, displayName, exceptId) !== undefined;
  },

  /** How many live extra keys a member holds for one unit. */
  countExtras(ownerUserId: number, unit: string): number {
    const { total } = getConnection().prepare(`SELECT COUNT(*) AS total FROM credentials
      WHERE owner_user_id = ? AND unit = ? AND is_primary = 0 AND removed_at IS NULL`).get(ownerUserId, unit) as { total: number };
    return total;
  },

  /**
   * Creates an extra credential: unshared and unlinked. Its number is never reused, and starts at 2
   * because number 1 is the member's primary.
   */
  createExtra(ownerUserId: number, unit: string, displayName: string | null, kind: 'api_key' | 'subscription'): NamedCredentialRow {
    const id = newCredentialId();
    getConnection().prepare(`INSERT INTO credentials (id, owner_user_id, unit, kind, seq, is_primary, display_name)
      SELECT ?, ?, ?, ?, COALESCE(MAX(seq), 1) + 1, 0, ? FROM credentials WHERE owner_user_id = ? AND unit = ?`)
      .run(id, ownerUserId, unit, kind, displayName, ownerUserId, unit);
    return this.find(id) as NamedCredentialRow;
  },

  /** Key-only entry point for existing integrations. */
  createExtraKey(ownerUserId: number, unit: string, displayName: string | null): NamedCredentialRow {
    return this.createExtra(ownerUserId, unit, displayName, 'api_key');
  },

  /** Renames a stored credential (null = back to the automatic label). */
  rename(id: string, displayName: string | null): void {
    getConnection().prepare('UPDATE credentials SET display_name = ? WHERE id = ? AND removed_at IS NULL').run(displayName, id);
  },

  /** Soft-deletes an extra and ends its grants; returns the members it was shared with. */
  removeExtra(id: string): number[] {
    const db = getConnection();
    return db.transaction(() => {
      const grantees = db.prepare('SELECT grantee_user_id AS id FROM credential_grants WHERE credential_id = ?').all(id) as Array<{ id: number }>;
      db.prepare('DELETE FROM credential_grants WHERE credential_id = ?').run(id);
      db.prepare('UPDATE credentials SET removed_at = CURRENT_TIMESTAMP WHERE id = ? AND is_primary = 0').run(id);
      return grantees.map((row) => row.id);
    })();
  },

  /**
   * Shares an extra. A member who never chose for the requirement unit gets it as their choice
   * (T-2159, today's rule); an existing choice is never changed by someone else's grant.
   */
  grantExtra(id: string, granteeUserId: number, requirementUnit: string): boolean {
    const db = getConnection();
    return db.transaction(() => {
      const added = db.prepare('INSERT OR IGNORE INTO credential_grants (credential_id, grantee_user_id) VALUES (?, ?)')
        .run(id, granteeUserId).changes > 0;
      if (added && !hasChoice(granteeUserId, requirementUnit)) writeDefault(granteeUserId, requirementUnit, id);
      return added;
    })();
  },

  /** Ends one grant of an extra; the member's choice is kept, so it reads as lost (T-2159). */
  revokeExtra(id: string, granteeUserId: number): boolean {
    return getConnection().prepare('DELETE FROM credential_grants WHERE credential_id = ? AND grantee_user_id = ?')
      .run(id, granteeUserId).changes > 0;
  },

  /** The grantee's answer on an extra; false when nothing changed or no such grant exists. */
  setExtraDeclined(id: string, granteeUserId: number, declined: boolean): boolean {
    return getConnection().prepare(`UPDATE credential_grants SET declined_at = ${declined ? 'CURRENT_TIMESTAMP' : 'NULL'}
      WHERE credential_id = ? AND grantee_user_id = ? AND declined_at IS ${declined ? 'NULL' : 'NOT NULL'}`)
      .run(id, granteeUserId).changes > 0;
  },

  /** Makes an extra the member's default for a requirement unit. */
  setExtraDefault(userId: number, requirementUnit: string, credentialId: string): void {
    getConnection().transaction(() => writeDefault(userId, requirementUnit, credentialId))();
  },

  /** Who ran on an extra: per member, recorded sessions and the last use, newest first. */
  listExtraUse(credentialId: string, page: { limit: number; offset: number }): { items: CredentialGrantUseRow[]; total: number } {
    const where = `action = 'credential_grant_used' AND user_id IS NOT NULL AND json_extract(metadata, '$.credentialId') = ?`;
    const items = getConnection().prepare(`SELECT user_id AS granteeUserId, COUNT(*) AS sessions, MAX(created_at) AS lastUsedAt
      FROM audit_log WHERE ${where} GROUP BY user_id ORDER BY lastUsedAt DESC, user_id LIMIT ? OFFSET ?`)
      .all(credentialId, page.limit, page.offset) as CredentialGrantUseRow[];
    const { total } = getConnection().prepare(`SELECT COUNT(DISTINCT user_id) AS total FROM audit_log WHERE ${where}`)
      .get(credentialId) as { total: number };
    return { items, total };
  },
};

/** ADR-242 C-1: the registry belongs to the `credential_grants` catch-up group. */
export const credentialExtrasDb = guardSchemaGroup('credential_grants', credentialExtrasDbUnguarded);
