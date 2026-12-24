/**
 * credential-registry.db — rows of the ADR-273 credential registry: credentials,
 * per-credential grants, defaults and session pins. Stores and reads only;
 * which credential a turn runs on is decided by `resolveCredentialChoice`
 * (server/services/isolation/credential-choice.js).
 *
 * The legacy grant repository (credential-grants.db.ts) dual-writes through the
 * `mirror*` methods here, in its own transaction, flag on or off (ADR-273 §6.2):
 * no code path in this binary changes one side alone.
 */

import { getConnection } from '@/modules/database/connection.js';
import {
  REGISTRY_UNITS,
  credentialRegistryParityHolds,
  parsePrimaryCredentialId,
  primaryCredentialId,
} from '@/modules/database/credential-registry.migration.js';
import { guardSchemaGroup } from '@/modules/database/schema-catchup-registry.js';

/** One registry credential row (no secret is ever stored). */
export type CredentialRow = {
  id: string;
  ownerUserId: number;
  unit: string;
  kind: 'subscription' | 'api_key' | null;
  isPrimary: boolean;
  removed: boolean;
};

type CredentialDbRow = { id: string; owner_user_id: number; unit: string; kind: CredentialRow['kind']; is_primary: number; removed_at: string | null };

/**
 * The registry unit a legacy write is mirrored under, or null when the legacy row
 * is dead today: qwen (L4) and the `agy` spelling, which the legacy resolver
 * never reads (qa M1). A dead row is never brought to life by the mirror.
 */
const registryUnit = (provider: string): string | null => (REGISTRY_UNITS.includes(provider) ? provider : null);

/** Materialises the implicit primary row `p<user>-<unit>` (H3); idempotent. */
function ensurePrimaryRow(userId: number, unit: string): string {
  const id = primaryCredentialId(userId, unit);
  getConnection().prepare(`INSERT OR IGNORE INTO credentials (id, owner_user_id, unit, kind, seq, is_primary)
    VALUES (?, ?, ?, NULL, 1, 1)`).run(id, userId, unit);
  return id;
}

const credentialRegistryDbUnguarded = {
  /** The boot parity verdict of this process (ADR-273 §6.1 step 6); false keeps the flag reading off. */
  parityHolds(): boolean {
    return credentialRegistryParityHolds();
  },

  /** A credential by id, or null. Ids are not capabilities: callers check ownership or a grant. */
  getCredential(id: string): CredentialRow | null {
    const row = getConnection().prepare(`SELECT id, owner_user_id, unit, kind, is_primary, removed_at
      FROM credentials WHERE id = ?`).get(id) as CredentialDbRow | undefined;
    return row ? {
      id: row.id, ownerUserId: row.owner_user_id, unit: row.unit, kind: row.kind,
      isPrimary: row.is_primary === 1, removed: row.removed_at !== null,
    } : null;
  },

  /** The member's default credential id for a requirement unit, or null. */
  getDefault(userId: number, unit: string): string | null {
    const row = getConnection().prepare('SELECT credential_id AS id FROM credential_defaults WHERE user_id = ? AND unit = ?')
      .get(userId, unit) as { id: string } | undefined;
    return row?.id ?? null;
  },

  /** The writer's pin for a session and unit, or null. */
  getPin(sessionId: string, userId: number, unit: string): string | null {
    const row = getConnection().prepare(`SELECT credential_id AS id FROM session_credential_pins
      WHERE session_id = ? AND user_id = ? AND unit = ?`).get(sessionId, userId, unit) as { id: string } | undefined;
    return row?.id ?? null;
  },

  /** Pins a session for its writer unless a pin exists; true when this call wrote it (ADR-273 §3.3). */
  pinSession(sessionId: string, userId: number, unit: string, credentialId: string): boolean {
    return getConnection().prepare(`INSERT OR IGNORE INTO session_credential_pins (session_id, user_id, unit, credential_id)
      VALUES (?, ?, ?, ?)`).run(sessionId, userId, unit, credentialId).changes > 0;
  },

  /** Moves (or writes) a writer's pin: the explicit switch only. */
  movePin(sessionId: string, userId: number, unit: string, credentialId: string): void {
    getConnection().prepare(`INSERT INTO session_credential_pins (session_id, user_id, unit, credential_id) VALUES (?, ?, ?, ?)
      ON CONFLICT (session_id, user_id, unit) DO UPDATE SET credential_id = excluded.credential_id, pinned_at = CURRENT_TIMESTAMP`)
      .run(sessionId, userId, unit, credentialId);
  },

  /** True when the writer has any pin on the session. */
  hasPin(sessionId: string, userId: number): boolean {
    return getConnection().prepare('SELECT 1 FROM session_credential_pins WHERE session_id = ? AND user_id = ? LIMIT 1')
      .get(sessionId, userId) !== undefined;
  },

  /** Gives a forked session its source's pins of one writer; returns the ones written. */
  copyPins(fromSessionId: string, toSessionId: string, userId: number): Array<{ unit: string; credentialId: string }> {
    return getConnection().prepare(`INSERT OR IGNORE INTO session_credential_pins (session_id, user_id, unit, credential_id)
      SELECT ?, user_id, unit, credential_id FROM session_credential_pins WHERE session_id = ? AND user_id = ?
      RETURNING unit, credential_id AS credentialId`).all(toSessionId, fromSessionId, userId) as Array<{ unit: string; credentialId: string }>;
  },

  /**
   * True when `grantee` holds a non-declined grant on `credentialId` from an
   * ACTIVE owner and the credential is not removed (credential-grants.db.ts predicate).
   */
  isGrantUsable(credentialId: string, granteeUserId: number): boolean {
    return getConnection().prepare(`SELECT 1 FROM credential_grants g
        JOIN credentials c ON c.id = g.credential_id
        JOIN users u ON u.id = c.owner_user_id
       WHERE g.credential_id = ? AND g.grantee_user_id = ? AND g.declined_at IS NULL
         AND c.removed_at IS NULL AND u.is_active = 1 AND u.status = 'active'`)
      .get(credentialId, granteeUserId) !== undefined;
  },

  /** Materialises the implicit primary row `p<user>-<unit>` (H3); idempotent. */
  ensurePrimary(userId: number, unit: string): string {
    return ensurePrimaryRow(userId, unit);
  },

  /** Dual-write of a new legacy grant (and its first choice when the grantee had none). */
  mirrorGrant(owner: number, grantee: number, provider: string): void {
    const unit = registryUnit(provider);
    if (!unit) return;
    const id = ensurePrimaryRow(owner, unit);
    getConnection().prepare('INSERT OR IGNORE INTO credential_grants (credential_id, grantee_user_id) VALUES (?, ?)').run(id, grantee);
    getConnection().prepare('INSERT OR IGNORE INTO credential_defaults (user_id, unit, credential_id) VALUES (?, ?, ?)')
      .run(grantee, unit, id);
  },

  /** Dual-write of a legacy revoke. */
  mirrorRevoke(owner: number, grantee: number, provider: string): void {
    const unit = registryUnit(provider);
    if (!unit) return;
    getConnection().prepare('DELETE FROM credential_grants WHERE credential_id = ? AND grantee_user_id = ?')
      .run(primaryCredentialId(owner, unit), grantee);
  },

  /** Dual-write of a legacy decline or accept. */
  mirrorDeclined(owner: number, grantee: number, provider: string, declined: boolean): void {
    const unit = registryUnit(provider);
    if (!unit) return;
    getConnection().prepare(`UPDATE credential_grants SET declined_at = ${declined ? 'CURRENT_TIMESTAMP' : 'NULL'}
      WHERE credential_id = ? AND grantee_user_id = ?`).run(primaryCredentialId(owner, unit), grantee);
  },

  /** Dual-write of a legacy choice: a grantor's primary, or the member's own (null). */
  mirrorSelection(grantee: number, provider: string, owner: number | null): void {
    const unit = registryUnit(provider);
    if (!unit) return;
    getConnection().prepare(`INSERT INTO credential_defaults (user_id, unit, credential_id) VALUES (?, ?, ?)
      ON CONFLICT (user_id, unit) DO UPDATE SET credential_id = excluded.credential_id, selected_at = CURRENT_TIMESTAMP`)
      .run(grantee, unit, primaryCredentialId(owner ?? grantee, unit));
  },
};

export { parsePrimaryCredentialId, primaryCredentialId };

/** ADR-242 C-1: the registry belongs to the `credential_grants` catch-up group. */
export const credentialRegistryDb = guardSchemaGroup('credential_grants', credentialRegistryDbUnguarded, [
  'getCredential', 'getDefault', 'getPin', 'pinSession', 'movePin', 'hasPin', 'copyPins', 'isGrantUsable', 'ensurePrimary',
  'mirrorGrant', 'mirrorRevoke', 'mirrorDeclined', 'mirrorSelection',
]);
