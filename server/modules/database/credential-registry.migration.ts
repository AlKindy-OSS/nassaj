/**
 * ADR-273 §6.1 — the credential registry: schema, FK-safe primary rows, and the
 * boot reconcile that keeps the registry the exact image of the legacy grant
 * tables for primary credentials (C2, H3, L4).
 *
 * Until P7 the legacy tables (`provider_credential_grants`,
 * `provider_credential_selections`) are AUTHORITATIVE for primary ids. Every
 * boot, after the legacy selections backfill:
 *   1. the four tables exist;
 *   2. every member has a primary row per grantable unit (`p<user>-<unit>`);
 *   3. `credential_grants` for primary ids = the live legacy grants (insert, update
 *      `declined_at`, delete); `agy`-spelled and qwen rows are dead and never copied;
 *   4. `credential_defaults` naming a primary id = the legacy selection;
 *   5. no session pin is backfilled;
 *   6. a data-level parity check; a mismatch keeps NASSAJ_MULTI_CREDENTIALS
 *      reading off (fail closed) and logs one critical line.
 *
 * Runs in the `credential_grants` catch-up group (ADR-242) because the
 * reconcile reads the legacy tables of that group.
 */
import type { Database } from 'better-sqlite3';

/**
 * Units a member can share (credential-principal.js GRANTABLE_UNITS; pinned by test). Rows of a unit
 * that left this list stay stored, untouched and unlisted.
 */
export const REGISTRY_UNITS = Object.freeze(['claude', 'codex', 'gemini', 'opencode', 'kimi', 'deepseek', 'glm']);

export const CREDENTIALS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS credentials (
    id TEXT PRIMARY KEY,
    owner_user_id INTEGER NOT NULL,
    unit TEXT NOT NULL,
    kind TEXT,
    seq INTEGER NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    display_name TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    removed_at DATETIME,
    CHECK (is_primary IN (0, 1)),
    CHECK (is_primary = 1 OR kind IN ('subscription', 'api_key')),
    CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 64),
    UNIQUE (owner_user_id, unit, seq),
    FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
)`;

export const CREDENTIALS_ONE_PRIMARY_INDEX_SQL = 'CREATE UNIQUE INDEX IF NOT EXISTS idx_credentials_one_primary '
  + 'ON credentials(owner_user_id, unit) WHERE is_primary = 1 AND removed_at IS NULL';

export const CREDENTIALS_DISPLAY_NAME_INDEX_SQL = 'CREATE UNIQUE INDEX IF NOT EXISTS idx_credentials_display_name '
  + 'ON credentials(owner_user_id, unit, display_name) WHERE display_name IS NOT NULL AND removed_at IS NULL';

export const CREDENTIAL_GRANTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS credential_grants (
    credential_id TEXT NOT NULL,
    grantee_user_id INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    declined_at DATETIME,
    PRIMARY KEY (credential_id, grantee_user_id),
    FOREIGN KEY (credential_id) REFERENCES credentials(id) ON DELETE CASCADE,
    FOREIGN KEY (grantee_user_id) REFERENCES users(id) ON DELETE CASCADE
)`;

export const CREDENTIAL_GRANTS_GRANTEE_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_credential_grants_grantee ON credential_grants(grantee_user_id)';

/** No FK on `credential_id` on purpose: a lost choice must stay visible (T-2159). */
export const CREDENTIAL_DEFAULTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS credential_defaults (
    user_id INTEGER NOT NULL,
    unit TEXT NOT NULL,
    credential_id TEXT NOT NULL,
    selected_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, unit),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)`;

/** `user_id` is the WRITER (ADR-173: each writer runs on their own choice). */
export const SESSION_CREDENTIAL_PINS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS session_credential_pins (
    session_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    unit TEXT NOT NULL,
    credential_id TEXT NOT NULL,
    pinned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id, user_id, unit)
)`;

/** Every DDL statement of the registry, one per exec, in creation order. */
export const CREDENTIAL_REGISTRY_STATEMENTS = Object.freeze([
  CREDENTIALS_TABLE_SQL,
  CREDENTIALS_ONE_PRIMARY_INDEX_SQL,
  CREDENTIALS_DISPLAY_NAME_INDEX_SQL,
  CREDENTIAL_GRANTS_TABLE_SQL,
  CREDENTIAL_GRANTS_GRANTEE_INDEX_SQL,
  CREDENTIAL_DEFAULTS_TABLE_SQL,
  SESSION_CREDENTIAL_PINS_TABLE_SQL,
]);

/** FK-safe primary rows: selecting from `users` means every inserted owner exists (H3). */
export const PRIMARY_CREDENTIALS_BACKFILL_SQL = `INSERT OR IGNORE INTO credentials
  (id, owner_user_id, unit, kind, seq, is_primary)
  SELECT 'p' || u.id || '-' || ?, u.id, ?, NULL, 1, 1 FROM users u`;

/** The implicit primary id of `(user, unit)` (ADR-273 §2.1). */
export const primaryCredentialId = (userId: number, unit: string): string => `p${userId}-${unit}`;

const PRIMARY_ID = /^p(\d+)-([a-z]+)$/;

/** The owner and unit a primary id names, or null for any other id. */
export const parsePrimaryCredentialId = (id: string): { ownerId: number; unit: string } | null => {
  const match = PRIMARY_ID.exec(id);
  return match ? { ownerId: Number(match[1]), unit: match[2] } : null;
};

/**
 * qa M1: only rows spelled with a registry unit are live today. The legacy
 * resolver reads `gemini` and never `agy` (credential-principal.js), so an
 * `agy`-spelled row is dead and stays dead: it is skipped, never normalised.
 * qwen rows are skipped the same way (L4). No legacy row is changed.
 */
const isLiveUnit = (provider: string): boolean => REGISTRY_UNITS.includes(provider);

/**
 * The registry's rows of live primaries. A removed harness's rows (ADR-229) have no legacy image,
 * so they are left out here: the reconcile would otherwise delete them.
 */
const livePrimaryGrants = (db: Database): ImageGrant[] =>
  (db.prepare(`SELECT g.credential_id AS credentialId, g.grantee_user_id AS grantee, g.created_at AS createdAt,
      g.declined_at AS declinedAt, c.unit FROM credential_grants g JOIN credentials c ON c.id = g.credential_id
     WHERE c.is_primary = 1`).all() as Array<ImageGrant & { unit: string }>).filter((row) => isLiveUnit(row.unit));

type LegacyGrant = { owner: number; grantee: number; provider: string; createdAt: string; declinedAt: string | null };
type LegacySelection = { grantee: number; provider: string; owner: number | null; selectedAt: string };
type ImageGrant = { credentialId: string; grantee: number; createdAt: string; declinedAt: string | null };

/** The legacy grants as primary-credential rows, keyed `credentialId|grantee`. */
export function legacyGrantImage(db: Database): Map<string, ImageGrant> {
  const rows = db.prepare(`SELECT g.owner_user_id AS owner, g.grantee_user_id AS grantee, g.provider,
      g.created_at AS createdAt, g.declined_at AS declinedAt
    FROM provider_credential_grants g
    WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = g.owner_user_id)
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = g.grantee_user_id)`).all() as LegacyGrant[];
  const image = new Map<string, ImageGrant>();
  for (const row of rows) {
    if (!isLiveUnit(row.provider)) continue;
    const credentialId = primaryCredentialId(row.owner, row.provider);
    image.set(`${credentialId}|${row.grantee}`,
      { credentialId, grantee: row.grantee, createdAt: row.createdAt, declinedAt: row.declinedAt });
  }
  return image;
}

/** The live legacy choices per `(grantee, unit)`. */
export function legacySelectionImage(db: Database): Map<string, LegacySelection> {
  const rows = db.prepare(`SELECT grantee_user_id AS grantee, provider, owner_user_id AS owner, selected_at AS selectedAt
    FROM provider_credential_selections`).all() as LegacySelection[];
  const image = new Map<string, LegacySelection>();
  for (const row of rows) {
    if (isLiveUnit(row.provider)) image.set(`${row.grantee}|${row.provider}`, row);
  }
  return image;
}

type Counts = { inserted: number; updated: number; deleted: number };

/** Step 3: `credential_grants` for primary ids becomes the exact legacy image. */
function reconcileGrants(db: Database, counts: Counts): void {
  const image = legacyGrantImage(db);
  const current = livePrimaryGrants(db);
  const seen = new Set<string>();
  const update = db.prepare('UPDATE credential_grants SET declined_at = ? WHERE credential_id = ? AND grantee_user_id = ?');
  const remove = db.prepare('DELETE FROM credential_grants WHERE credential_id = ? AND grantee_user_id = ?');
  for (const row of current) {
    const key = `${row.credentialId}|${row.grantee}`;
    const legacy = image.get(key);
    seen.add(key);
    if (!legacy) counts.deleted += remove.run(row.credentialId, row.grantee).changes;
    else if (legacy.declinedAt !== row.declinedAt) counts.updated += update.run(legacy.declinedAt, row.credentialId, row.grantee).changes;
  }
  const insert = db.prepare(`INSERT OR IGNORE INTO credential_grants (credential_id, grantee_user_id, created_at, declined_at)
    SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM credentials WHERE id = ?)`);
  for (const [key, row] of image) {
    if (seen.has(key)) continue;
    counts.inserted += insert.run(row.credentialId, row.grantee, row.createdAt, row.declinedAt, row.credentialId).changes;
  }
}

type DefaultRow = { user: number; unit: string; credentialId: string; selectedAt: string };

/** Step 4: a default naming a primary id follows the legacy choice; an extra stays only when newer. */
function reconcileDefaults(db: Database, counts: Counts): void {
  const legacy = legacySelectionImage(db);
  const current = new Map((db.prepare(`SELECT user_id AS user, unit, credential_id AS credentialId, selected_at AS selectedAt
    FROM credential_defaults`).all() as DefaultRow[]).map((row) => [`${row.user}|${row.unit}`, row]));
  const upsert = db.prepare(`INSERT INTO credential_defaults (user_id, unit, credential_id, selected_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, unit) DO UPDATE SET credential_id = excluded.credential_id, selected_at = excluded.selected_at`);
  for (const [key, choice] of legacy) {
    const target = primaryCredentialId(choice.owner ?? choice.grantee, choice.provider);
    const row = current.get(key);
    current.delete(key);
    if (row?.credentialId === target) continue;
    if (row && !parsePrimaryCredentialId(row.credentialId) && row.selectedAt >= choice.selectedAt) continue;
    upsert.run(choice.grantee, choice.provider, target, choice.selectedAt);
    if (row) counts.updated += 1; else counts.inserted += 1;
  }
  const remove = db.prepare('DELETE FROM credential_defaults WHERE user_id = ? AND unit = ?');
  for (const row of current.values()) {
    if (isLiveUnit(row.unit) && parsePrimaryCredentialId(row.credentialId)) counts.deleted += remove.run(row.user, row.unit).changes;
  }
}

type UsableRow = { owner: number; grantee: number; provider: string };

/** Owner a member runs on at data level under the LEGACY rule (presence probes are common to both). */
function legacyOwner(usable: UsableRow[], selection: LegacySelection | undefined, grantee: number): number {
  if (!selection) return usable.length > 0 ? usable[0].owner : grantee;
  if (selection.owner === null) return grantee;
  return usable.some((row) => row.owner === selection.owner) ? selection.owner : grantee;
}

/** Step 6: grant sets equal row for row, and the same owner decided per `(member, unit)`. */
export function registryParityHolds(db: Database): boolean {
  const image = legacyGrantImage(db);
  const registry = livePrimaryGrants(db);
  if (registry.length !== image.size) return false;
  if (registry.some((row) => image.get(`${row.credentialId}|${row.grantee}`)?.declinedAt !== row.declinedAt)) return false;
  return decisionsAgree(db);
}

/** Per `(grantee, unit)` with any legacy row: the legacy owner equals the registry owner. */
function decisionsAgree(db: Database): boolean {
  const usable = db.prepare(`SELECT g.owner_user_id AS owner, g.grantee_user_id AS grantee, g.provider
    FROM provider_credential_grants g JOIN users u ON u.id = g.owner_user_id
    WHERE g.declined_at IS NULL AND u.is_active = 1 AND u.status = 'active'
    ORDER BY g.created_at ASC, g.owner_user_id ASC`).all() as UsableRow[];
  const selections = new Map((db.prepare(`SELECT grantee_user_id AS grantee, provider, owner_user_id AS owner,
      selected_at AS selectedAt FROM provider_credential_selections`).all() as LegacySelection[])
    .map((row) => [`${row.grantee}|${row.provider}`, row]));
  const defaults = (db.prepare('SELECT user_id AS user, unit FROM credential_defaults').all() as Array<{ user: number; unit: string }>)
    .map((row) => `${row.user}|${row.unit}`);
  const keys = new Set([...usable.map((row) => `${row.grantee}|${row.provider}`), ...selections.keys(), ...defaults]);
  for (const key of keys) {
    const [granteeText, unit] = key.split('|');
    const grantee = Number(granteeText);
    if (!REGISTRY_UNITS.includes(unit)) continue;
    const rows = usable.filter((row) => row.grantee === grantee && row.provider === unit);
    if (legacyOwner(rows, selections.get(key), grantee) !== registryOwner(db, grantee, unit)) return false;
  }
  return true;
}

/** Owner the registry decides at data level: the default's primary when its grant is usable, else own. */
function registryOwner(db: Database, grantee: number, unit: string): number {
  const row = db.prepare('SELECT credential_id AS id FROM credential_defaults WHERE user_id = ? AND unit = ?')
    .get(grantee, unit) as { id: string } | undefined;
  const named = row ? parsePrimaryCredentialId(row.id) : null;
  if (!named || named.ownerId === grantee) return grantee;
  const live = db.prepare(`SELECT 1 FROM credential_grants g JOIN users u ON u.id = ?
    WHERE g.credential_id = ? AND g.grantee_user_id = ? AND g.declined_at IS NULL
      AND u.is_active = 1 AND u.status = 'active'`).get(named.ownerId, row!.id, grantee);
  return live ? named.ownerId : grantee;
}

let parityVerdict = false;

/** The parity verdict of the last registry boot in this process; false until one passed. */
export const credentialRegistryParityHolds = (): boolean => parityVerdict;

const tableExists = (db: Database, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/** S9: the reconcile's counts as a retained audit row; a database without `audit_log` keeps the log line only. */
function auditReconcile(db: Database, counts: Counts): void {
  if (!tableExists(db, 'audit_log')) return;
  db.prepare("INSERT INTO audit_log (user_id, action, metadata) VALUES (NULL, 'credential_migration_reconciled', ?)")
    .run(JSON.stringify(counts));
}

/**
 * True on the one boot that first builds the registry from existing shares or choices: the
 * database is copied before it (init-db.ts). The `credentials` table itself is the done-marker.
 */
export const credentialRegistrySnapshotDue = (db: Database): boolean => !tableExists(db, 'credentials')
  && ['provider_credential_grants', 'provider_credential_selections']
    .some((table) => tableExists(db, table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined);

/**
 * One boot of the registry (§6.1 steps 1–6). Must run after the legacy
 * selections backfill. Returns the parity verdict and what the reconcile changed.
 * @param db the open database
 */
export function runCredentialRegistryBoot(db: Database): { parity: boolean; counts: Counts } {
  parityVerdict = false;
  for (const statement of CREDENTIAL_REGISTRY_STATEMENTS) db.exec(statement);
  const counts: Counts = { inserted: 0, updated: 0, deleted: 0 };
  db.transaction(() => {
    const primaries = db.prepare(PRIMARY_CREDENTIALS_BACKFILL_SQL);
    for (const unit of REGISTRY_UNITS) primaries.run(unit, unit);
    reconcileGrants(db, counts);
    reconcileDefaults(db, counts);
  })();
  parityVerdict = registryParityHolds(db);
  if (counts.inserted + counts.updated + counts.deleted > 0) {
    process.stderr.write(`${JSON.stringify({ level: 'info', scope: 'credential-registry', code: 'credential_migration_reconciled', ...counts })}\n`);
    auditReconcile(db, counts);
  }
  if (!parityVerdict) {
    process.stderr.write(`${JSON.stringify({ level: 'critical', scope: 'credential-registry', code: 'credential_registry_parity_failed' })}\n`);
  }
  return { parity: parityVerdict, counts };
}
