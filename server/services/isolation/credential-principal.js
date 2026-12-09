/**
 * resolveCredentialPrincipal(userId, provider) — WHOSE credential a spawn uses.
 *
 * T-1675 / ADR-152. Isolation is the base: a member's provider spawn runs on
 * that member's own tree (or injected key). A member may, from the provider's
 * own settings page, delegate their credential to specific other members. For
 * such a grantee this function answers with the OWNER's id instead of their
 * own, and resolveProviderEnv builds the spawn environment for the owner's
 * credential of THAT PROVIDER ONLY:
 *   • providers with a dedicated knob (claude → CLAUDE_CONFIG_DIR, codex →
 *     CODEX_HOME, vendor keys) point straight at
 *     the owner's provider dir / key;
 *   • providers steered by HOME or XDG (agy, cursor, opencode)
 *     get a GRANT HOME (grant-home.js): the grantee's own tree with just the
 *     granted provider dirs linked to the owner's. Never the owner's root — the
 *     root holds every other credential the owner has.
 *
 * Rules, all decided HERE and nowhere else:
 *   • no delegation for an anonymous caller (null/undefined/'') — returned as is;
 *   • qwen is NOT grantable (T-1906, 2026-09-28; reverses 2026-09-10): the
 *     Alibaba Coding Plan key is personal and may not be shared (vendor terms).
 *     Grant rows stored for it before the change are ignored on every read;
 *   • only a grant whose owner is an ACTIVE account counts — read live on every
 *     call, no cache, so disabling or deleting the owner ends it on the very
 *     next spawn (an indexed query per lookup; a HOME-steered spawn makes two:
 *     the principal, then one snapshot of all units for the grant home);
 *   • a declined grant does not count (the grantee chose their own credential);
 *   • EXPLICIT SELECTION (T-2159): the grantee's recorded choice per
 *     unit (provider_credential_selections) decides — a grantor, or own (null).
 *     If the chosen grant is revoked, declined, its owner inactive, or the owner
 *     no longer linked (the gate's presence probe), the grantee falls back to
 *     their OWN credential and the result carries `selectionLost`; it NEVER
 *     moves onto another grantor. The first grant a grantee receives becomes
 *     their choice; the upgrade migration made everyone's current grant explicit;
 *   • no recorded choice at all (a row written outside the repository) ⇒ the
 *     historical rule: the oldest usable grant wins;
 *   • NO chaining: the owner's own grants are not consulted. If A shares with B
 *     and B shares with C, C runs on B's tree, never on A's.
 *
 * What a grant IS, stated plainly because the UI and ADR-152 repeat it: the
 * grantee's turns run with the owner's credential file reachable, so a copy
 * taken during a grant outlives its revocation. Revoking stops use THROUGH
 * nassaj; reclaiming a copied token means logging out / rotating at the vendor.
 */

// Namespace import on purpose: this module sits on EVERY spawn path, and a
// dozen test files mock the database barrel with a partial export set. A named
// import of `credentialGrantsDb` would turn each of those into a link-time
// SyntaxError; through the namespace a missing export is simply `undefined`,
// which the lookup below treats as "no grants" — the base state.
import * as database from '../../modules/database/index.js';

/**
 * Providers a member may delegate: every KNOWN_PROVIDER (known-providers.js).
 * Spelled out rather than derived so this file pulls in no policy module on the
 * spawn path; credential-grants.test.ts pins the two lists against each other.
 */
export const GRANTABLE_PROVIDERS = Object.freeze([
  'claude',
  'codex',
  'agy',
  'cursor',
  'opencode',
  'kimi',
  'deepseek',
  'glm',
]);

/**
 * @typedef {{ ownerUserId: number, reason: 'grant_unavailable'|'grantor_not_linked'|'own_settings_credential' }} SelectionLost
 * @typedef {object} CredentialPrincipal
 * @property {string|number|null} principalId whose tree/key the spawn uses
 * @property {number|null} grantedBy the owner's id when delegated, else null
 * @property {SelectionLost} [selectionLost] present only when the grantee's
 *   chosen grant cannot be used and the result fell back to their own credential
 */

/** @type {((unit: string, ownerUserId: number) => boolean) | null} */
let grantorPresenceProbe = null;

/**
 * Registers the presence check of a grantor's credential per unit (the gate
 * owns the presence predicates; registering keeps this module free of their
 * imports). Without a probe every grantor counts as linked. Returns the
 * previous probe so tests can restore it.
 * @param {((unit: string, ownerUserId: number) => boolean) | null} probe
 */
export function registerGrantorPresenceProbe(probe) {
  const previous = grantorPresenceProbe;
  grantorPresenceProbe = probe;
  return previous;
}

/** @type {((unit: string, granteeId: string|number) => boolean) | null} */
let granteeOverrideProbe = null;

/**
 * ADR-248 Decision 8: registers the check "the grantee's own settings hold a
 * credential the CLI prefers over a grant" (the gate owns it; Claude only, switch
 * on). Returns the previous probe so tests can restore it.
 * @param {((unit: string, granteeId: string|number) => boolean) | null} probe
 */
export function registerGranteeOverrideProbe(probe) {
  const previous = granteeOverrideProbe;
  granteeOverrideProbe = probe;
  return previous;
}

/** A failing or throwing override probe counts as no override. */
function granteeOverrides(unit, granteeId) {
  if (!granteeOverrideProbe) return false;
  try {
    return granteeOverrideProbe(unit, granteeId) === true;
  } catch {
    return false;
  }
}

/** A grant that would be used, unless the grantee's own settings override it (Decision 8). */
function grantOrOverride(userId, unit, ownerUserId) {
  if (granteeOverrides(unit, userId)) {
    return { principalId: userId, grantedBy: null, selectionLost: { ownerUserId: Number(ownerUserId), reason: 'own_settings_credential' } };
  }
  return { principalId: Number(ownerUserId), grantedBy: Number(ownerUserId) };
}

/** A failing or throwing probe counts as linked: presence is the gate's job, this only steers. */
function grantorLinked(unit, ownerUserId) {
  if (!grantorPresenceProbe) return true;
  try {
    return grantorPresenceProbe(unit, Number(ownerUserId)) !== false;
  } catch {
    return true;
  }
}

/**
 * The one decision per unit, shared by every reader so spawn env, grant home
 * and warm-process checks agree.
 * @param {string|number} userId the grantee
 * @param {string} unit storage unit
 * @param {Array<{ ownerUserId: number }>} usable usable grants of that unit, oldest first
 * @param {{ ownerUserId: number|null } | null | undefined} selection null/undefined = none recorded
 * @returns {CredentialPrincipal}
 */
export function decideUnitPrincipal(userId, unit, usable, selection) {
  const own = { principalId: userId, grantedBy: null };
  if (!selection) {
    return usable.length > 0 ? grantOrOverride(userId, unit, usable[0].ownerUserId) : own;
  }
  const chosen = selection.ownerUserId;
  if (chosen === null || chosen === undefined) return own;
  if (!usable.some((row) => Number(row.ownerUserId) === Number(chosen))) {
    return { ...own, selectionLost: { ownerUserId: Number(chosen), reason: 'grant_unavailable' } };
  }
  if (!grantorLinked(unit, chosen)) {
    return { ...own, selectionLost: { ownerUserId: Number(chosen), reason: 'grantor_not_linked' } };
  }
  return grantOrOverride(userId, unit, chosen);
}

/** The recorded choice, or null when the repository cannot say (older mocks, none recorded). */
function readSelection(credentialGrantsDb, userId, unit) {
  return typeof credentialGrantsDb.getSelection === 'function'
    ? credentialGrantsDb.getSelection(userId, unit)
    : null;
}

/**
 * agy's credential lives in `~/.gemini/antigravity-cli`, so its grant rows are
 * stored under the unit key 'gemini' (the settings client addresses that unit
 * directly). Every other provider is its own unit.
 * @param {string} provider
 * @returns {string}
 */
export function credentialUnit(provider) {
  return provider === 'agy' ? 'gemini' : provider;
}

/** The distinct units a member can grant (GRANTABLE_PROVIDERS collapsed). */
export const GRANTABLE_UNITS = Object.freeze([...new Set(GRANTABLE_PROVIDERS.map(credentialUnit))]);

/**
 * True for a grantable provider or its storage unit. The settings client and
 * the grant rows address agy by its unit key, so both spellings are accepted.
 * @param {string} key
 * @returns {boolean}
 */
export function isGrantableKey(key) {
  return GRANTABLE_PROVIDERS.includes(key) || GRANTABLE_UNITS.includes(key);
}

function isAnonymous(userId) {
  return userId === null || userId === undefined || userId === '';
}

/**
 * @param {string|number|null|undefined} userId authenticated caller
 * @param {string} provider sharing-policy key ('agy', not 'antigravity')
 * @returns {CredentialPrincipal}
 */
export function resolveCredentialPrincipal(userId, provider) {
  if (isAnonymous(userId)) {
    return { principalId: userId ?? null, grantedBy: null };
  }
  const own = { principalId: userId, grantedBy: null };
  if (!isGrantableKey(provider)) {
    return own;
  }
  const credentialGrantsDb = database.credentialGrantsDb;
  if (!credentialGrantsDb) {
    return own;
  }
  try {
    const unit = credentialUnit(provider);
    const usable = credentialGrantsDb.listUsableForGrantee(userId, unit);
    return decideUnitPrincipal(userId, unit, usable, readSelection(credentialGrantsDb, userId, unit));
  } catch (error) {
    // A failed read must never break a spawn: fall back to the caller's own
    // credential, which is the base state anyway.
    console.error('[credential-principal] grant lookup failed; using own credential', {
      userId,
      provider,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return own;
}

/**
 * Convenience for the many read-side helpers that only need the id. A real id
 * in always yields a real id out (own or owner's); only an anonymous caller
 * gets null back.
 * @template {string|number|null|undefined} T
 * @param {T} userId
 * @param {string} provider
 * @returns {T extends null|undefined ? null : string|number}
 */
export function credentialPrincipalId(userId, provider) {
  return /** @type {any} */ (resolveCredentialPrincipal(userId, provider).principalId);
}

/**
 * Ids of every owner whose credential `granteeId` currently runs on, for any
 * unit — the grant homes worth keeping. One query.
 * @param {string|number} granteeId
 * @returns {string[]}
 */
export function listDelegatedOwners(granteeId) {
  const credentialGrantsDb = database.credentialGrantsDb;
  if (isAnonymous(granteeId) || !credentialGrantsDb) {
    return [];
  }
  try {
    const owners = new Set();
    for (const [unit, grantedBy] of delegatedOwnerByUnit(credentialGrantsDb, granteeId)) {
      // A row for a no-longer-grantable unit (qwen before T-1906) is dead.
      if (isGrantableKey(unit)) owners.add(String(grantedBy));
    }
    return [...owners];
  } catch {
    return [];
  }
}

/**
 * One snapshot of every unit (usable grants + recorded choices, two queries),
 * decided per unit by decideUnitPrincipal. Units that run on own are absent.
 * @returns {Map<string, number>} unit → grantor id
 */
function delegatedOwnerByUnit(credentialGrantsDb, granteeId) {
  const usableByUnit = new Map();
  for (const row of credentialGrantsDb.listUsableByGrantee(granteeId)) {
    if (!usableByUnit.has(row.provider)) usableByUnit.set(row.provider, []);
    usableByUnit.get(row.provider).push(row);
  }
  const selections = typeof credentialGrantsDb.listSelectionsByGrantee === 'function'
    ? new Map(credentialGrantsDb.listSelectionsByGrantee(granteeId).map((row) => [row.provider, row]))
    : new Map();
  const winners = new Map();
  for (const [unit, usable] of usableByUnit) {
    const { grantedBy } = decideUnitPrincipal(granteeId, unit, usable, selections.get(unit) ?? null);
    if (grantedBy !== null) winners.set(unit, grantedBy);
  }
  return winners;
}

/**
 * Every provider for which `granteeId` currently runs on `ownerId`'s credential
 * — the set a grant home links to the owner. Same rules as above, per provider.
 * @param {string|number} granteeId
 * @param {string|number} ownerId
 * @returns {string[]}
 */
export function listDelegatedProvidersFromOwner(granteeId, ownerId) {
  const credentialGrantsDb = database.credentialGrantsDb;
  if (isAnonymous(granteeId) || !credentialGrantsDb) {
    return [];
  }
  // One snapshot for every unit, then the same per-unit decision as
  // resolveCredentialPrincipal — so a spawn costs two queries, not two per
  // provider, and every unit is judged from the same instant.
  let winnerByUnit;
  try {
    winnerByUnit = delegatedOwnerByUnit(credentialGrantsDb, granteeId);
  } catch (error) {
    console.error('[credential-principal] grant snapshot failed; treating as none', {
      granteeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
  return GRANTABLE_PROVIDERS.filter(
    (provider) => String(winnerByUnit.get(credentialUnit(provider))) === String(ownerId),
  );
}
