/**
 * credential-choice — the PURE credential decision of ADR-273 §3.1/§3.3 and the
 * CredentialHandle it produces.
 *
 * `resolveCredentialChoice` answers "which credential" for one member, unit and
 * (optionally) session, in this order, first hit wins:
 *   1. the session pin `(session, writer, unit)`;
 *   2. `requestedCredentialId` (only when no pin exists; a different id is
 *      flagged `pinMismatch` and admission refuses it, M-R2-2);
 *   3. the member's default `(user, unit)`;
 *   4. the member's own primary.
 * With NASSAJ_MULTI_CREDENTIALS off (or parity failed) the legacy tables decide,
 * exactly as resolveCredentialPrincipal always did.
 *
 * Pure: no audit write, no grant-use record, no refusal, no warm-process
 * termination (M-R2-3). Admission (credential-gate.js) is built on it and adds
 * those effects; the warm-process check and READ helpers call it directly.
 * This module and credential-gate.js are the only callers of the legacy
 * resolver (static guard, credential-call-sites.guard.test.ts).
 */

// Namespace import on purpose: many spawn-path tests mock the database barrel with
// a partial export set; a missing export reads as "no registry".
import * as database from '../../modules/database/index.js';
import * as utils from '../../shared/utils.js';

import { isMemberActor } from './credential-actor.js';
import { extraCredentialLinked, extraServes, isExtraHandle } from './credential-extras.js';
import { CREDENTIAL_HANDLE } from './credential-handle-key.js';
import {
  GRANTABLE_PROVIDERS,
  credentialUnit,
  decideUnitPrincipal,
  isGrantableKey,
  listDelegatedOwners,
  listDelegatedProvidersFromOwner,
  resolveCredentialPrincipal,
} from './credential-principal.js';
import { multiCredentialsEnabled } from './multi-credentials-flag.js';

/**
 * @typedef {Readonly<{
 *   credentialId: string, ownerId: number, principalId: number, unit: string,
 *   kind: 'subscription'|'api_key'|null, isPrimary: boolean, grantedBy: number|null,
 *   requirementUnit: string, actorId: number, sessionId: string|null, credentialUnit?: string,
 *   selectionLost?: { ownerUserId: number|null, reason: string, credentialId?: string }, pinMismatch?: true,
 *   source?: 'session'|'request'|'default'|'own_primary'
 * }>} CredentialHandle `kind` null = a primary: its kind is the owner's live link
 *   mode (ADR-200 stays the authority, L3). `principalId` = `ownerId` (today's name).
 *   `unit` is always the storage unit of the REQUIREMENT (warm processes and defaults are
 *   keyed by it); `source` (registry only): which step of §3.1 named it; an extra also names its own `credentialUnit` (`vendor:anthropic`, …).
 */

/** The run-context key a turn's admitted handle travels under (leaf module). */
export { CREDENTIAL_HANDLE };

export const CREDENTIAL_PIN_MISMATCH = 'CREDENTIAL_PIN_MISMATCH';

/** The implicit primary id of `(owner, unit)` (ADR-273 §2.1). */
export const primaryCredentialId = (ownerId, unit) => `p${ownerId}-${unit}`;

const PRIMARY_ID = /^p(\d+)-([a-z]+)$/;

/** @returns {{ ownerId: number, unit: string }|null} */
export function parsePrimaryCredentialId(id) {
  const match = typeof id === 'string' ? PRIMARY_ID.exec(id) : null;
  return match ? { ownerId: Number(match[1]), unit: match[2] } : null;
}

/**
 * Builds the frozen handle of a decision.
 * @returns {CredentialHandle}
 */
function makeHandle({ actorId, requirementUnit, sessionId, decision }) {
  const unit = credentialUnit(requirementUnit);
  const ownerId = Number(decision.principalId);
  const extra = decision.extra ?? null;
  return Object.freeze({
    credentialId: extra ? extra.id : primaryCredentialId(ownerId, unit),
    ownerId,
    principalId: ownerId,
    unit,
    kind: extra ? extra.kind : null,
    isPrimary: extra === null,
    ...(extra ? { credentialUnit: extra.unit } : {}),
    grantedBy: decision.grantedBy === null || decision.grantedBy === undefined ? null : Number(decision.grantedBy),
    requirementUnit,
    actorId,
    sessionId: sessionId ?? null,
    ...(decision.selectionLost ? { selectionLost: decision.selectionLost } : {}),
    ...(decision.pinMismatch ? { pinMismatch: true } : {}),
    ...(decision.source ? { source: decision.source } : {}),
  });
}

/**
 * The handle of the actor's own primary for a requirement unit (own-only runs).
 * @param {number} actorId
 * @param {string} requirementUnit
 * @param {string|null} [sessionId]
 * @returns {CredentialHandle}
 */
export function ownCredentialHandle(actorId, requirementUnit, sessionId = null) {
  return makeHandle({ actorId, requirementUnit, sessionId, decision: { principalId: actorId, grantedBy: null } });
}

/** A named credential that names nobody usable: own, with the loss recorded (default 3). */
function lostDecision(actorId, ownerUserId, reason) {
  return { principalId: actorId, grantedBy: null, selectionLost: { ownerUserId, reason } };
}

/**
 * Decides one named EXTRA (§3.1): not removed, serves the unit, owned or live-granted, and
 * its key present. Never through decideUnitPrincipal, so the Decision 8 own-settings probe
 * is not consulted (§3.4): an extra is env-delivered and those settings are not loaded.
 */
function decideExtra(actorId, unit, named) {
  const registry = database.credentialRegistryDb;
  const row = registry.getCredential(named);
  const mine = row?.ownerUserId === actorId;
  const lost = (reason) => lostDecision(actorId, row?.ownerUserId ?? null, mine ? 'selected_credential_unavailable' : reason);
  if (!row || !extraServes(row, unit) || !(mine || registry.isGrantUsable(named, actorId))) return lost('grant_unavailable');
  if (!extraCredentialLinked(row)) return lost('grantor_not_linked');
  return { principalId: row.ownerUserId, grantedBy: mine ? null : row.ownerUserId, extra: row };
}

/** Decides one named credential id against the registry (§3.1 usability and loss rule). */
function decideNamed(actorId, unit, named) {
  const own = { principalId: actorId, grantedBy: null };
  if (!named) return own;
  const primary = parsePrimaryCredentialId(named);
  if (!primary || primary.unit !== unit) return decideExtra(actorId, unit, named);
  if (primary.ownerId === actorId) return own;
  const usable = database.credentialRegistryDb.isGrantUsable(named, actorId) ? [{ ownerUserId: primary.ownerId }] : [];
  return decideUnitPrincipal(actorId, unit, usable, { ownerUserId: primary.ownerId });
}

/**
 * §2.2, a requirement no grant applies to (a Claude vendor engine, dsh): the member's own
 * credentials only. A default on a shared credential says nothing here (own primary); a
 * shared one named by a pin or a request is a loss, never spent.
 */
function ownOnlyDecision(actorId, decision, explicit) {
  const own = decision.grantedBy === null
    && (!decision.selectionLost || decision.selectionLost.reason === 'selected_credential_unavailable');
  if (own) return decision;
  if (!explicit) return { principalId: actorId, grantedBy: null };
  return lostDecision(actorId, decision.grantedBy ?? decision.selectionLost?.ownerUserId ?? null, 'grant_unavailable');
}

/** The registry decision (flag on): pin, request, default, own primary. */
function registryDecision(actorId, unit, { sessionId, requested, ownOnly }) {
  const registry = database.credentialRegistryDb;
  const pin = sessionId ? registry.getPin(sessionId, actorId, unit) : null;
  const explicit = pin ?? requested;
  const chosen = explicit ?? registry.getDefault(actorId, unit);
  const named = decideNamed(actorId, unit, chosen);
  const decision = ownOnly ? ownOnlyDecision(actorId, named, explicit !== null) : named;
  const source = decisionSource(pin, requested, chosen);
  const lost = decision.selectionLost;
  return {
    ...decision, source, ...(lost ? { selectionLost: { ...lost, credentialId: chosen } } : {}), ...(pin && requested && pin !== requested ? { pinMismatch: true } : {}),
  };
}

/** Which step of §3.1 named the credential. */
function decisionSource(pin, requested, chosen) {
  if (pin) return 'session';
  if (requested) return 'request';
  return chosen ? 'default' : 'own_primary';
}

/** The legacy decision (flag off); a request is honoured as a one-turn selection. */
function legacyDecision(actorId, requirementUnit, requested) {
  if (!requested) return resolveCredentialPrincipal(actorId, requirementUnit);
  const unit = credentialUnit(requirementUnit);
  const primary = parsePrimaryCredentialId(requested);
  if (!primary || primary.unit !== unit) return lostDecision(actorId, null, 'grant_unavailable');
  if (primary.ownerId === actorId) return { principalId: actorId, grantedBy: null };
  const usable = database.credentialGrantsDb?.listUsableForGrantee?.(actorId, unit) ?? [];
  return decideUnitPrincipal(actorId, unit, usable, { ownerUserId: primary.ownerId });
}

/**
 * A read that failed. Registry (flag on): the choice is unknown, so it is lost and admission
 * refuses; another credential is never spent instead. Legacy: own primary, as always.
 */
function failedReadHandle(error, registry, { actorId, unit, sessionId }) {
  console.error(`[credential-choice] credential lookup failed; ${registry ? 'refusing the run' : 'using own credential'}`, {
    userId: actorId, unit, error: error instanceof Error ? error.message : String(error),
  });
  if (!registry) return ownCredentialHandle(actorId, unit, sessionId);
  const decision = lostDecision(actorId, null, 'selected_credential_unavailable');
  return makeHandle({ actorId, requirementUnit: unit, sessionId, decision });
}

/**
 * The pure credential decision (ADR-273 §3.3). Never throws for a member: after a failed
 * read the flag decides, see failedReadHandle.
 * @param {{ user: unknown, unit: string, sessionId?: string|null, requestedCredentialId?: string|null,
 *   ownOnly?: boolean }} input `unit`: the requirement unit or provider key ('agy' and 'gemini'
 *   both accepted); `ownOnly`: no grant applies (the legacy tables then always say own primary)
 * @returns {CredentialHandle|null} null for a caller that is not a member
 */
export function resolveCredentialChoice({ user, unit, sessionId = null, requestedCredentialId = null, ownOnly = false }) {
  if (!isMemberActor(user)) return null;
  const actorId = Number(user);
  const requested = typeof requestedCredentialId === 'string' && requestedCredentialId ? requestedCredentialId : null;
  if (!isGrantableKey(unit)) return ownCredentialHandle(actorId, unit, sessionId);
  const registry = multiCredentialsEnabled();
  try {
    if (ownOnly && !registry) return ownCredentialHandle(actorId, unit, sessionId);
    const decision = registry
      ? registryDecision(actorId, credentialUnit(unit), { sessionId, requested, ownOnly })
      : legacyDecision(actorId, unit, requested);
    return makeHandle({ actorId, requirementUnit: unit, sessionId, decision });
  } catch (error) {
    return failedReadHandle(error, registry, { actorId, unit, sessionId });
  }
}

/**
 * Unit → grantor id for every unit the member currently runs on a grantor's PRIMARY tree
 * (registry path). A shared extra key opens no tree of the grantor, so it links no grant home.
 */
function registryDelegations(granteeId) {
  const byUnit = new Map();
  for (const provider of GRANTABLE_PROVIDERS) {
    const handle = resolveCredentialChoice({ user: granteeId, unit: provider });
    if (!isExtraHandle(handle) && handle?.grantedBy !== null && handle?.grantedBy !== undefined) byUnit.set(handle.unit, handle.grantedBy);
  }
  return byUnit;
}

/**
 * Ids of every owner whose credential `granteeId` currently runs on, any unit
 * (the grant homes worth keeping).
 * @param {string|number} granteeId
 * @returns {string[]}
 */
export function delegatedOwnerIds(granteeId) {
  if (!multiCredentialsEnabled()) return listDelegatedOwners(granteeId);
  return [...new Set([...registryDelegations(granteeId).values()].map(String))];
}

/**
 * Every provider for which `granteeId` runs on `ownerId`'s credential: the set a
 * grant home links to that owner. `handle` (when it names that owner) adds its unit.
 * @param {string|number} granteeId
 * @param {string|number} ownerId
 * @param {CredentialHandle|null} [handle]
 * @returns {string[]}
 */
export function delegatedProvidersFrom(granteeId, ownerId, handle = null) {
  let base;
  if (multiCredentialsEnabled()) {
    const byUnit = registryDelegations(granteeId);
    base = GRANTABLE_PROVIDERS.filter((provider) => String(byUnit.get(credentialUnit(provider))) === String(ownerId));
  } else {
    base = listDelegatedProvidersFromOwner(granteeId, ownerId);
  }
  if (!handle || String(handle.grantedBy) !== String(ownerId)) return base;
  const extra = GRANTABLE_PROVIDERS.filter((provider) => credentialUnit(provider) === handle.unit);
  return [...new Set([...base, ...extra])];
}

/**
 * Before a provider assigns a new chat its id, the admission has no session.
 * Once both ids are known, a handle for another chat must stop the run. Returning
 * null here would silently pick another credential. Do not disclose the other pin.
 * @param {CredentialHandle} handle
 * @param {string|null|undefined} sessionId
 */
export function assertCredentialSession(handle, sessionId) {
  const admitted = handle.sessionId?.trim();
  const target = typeof sessionId === 'string' ? sessionId.trim() : null;
  if (!admitted || !target || admitted === target) return;
  throw new utils.AppError('The selected account belongs to a different conversation. Refresh this conversation and try again.', {
    code: CREDENTIAL_PIN_MISMATCH, statusCode: 409, details: {
      code: CREDENTIAL_PIN_MISMATCH, reason: 'credential_changed',
      messageAr: 'اختير هذا الحساب لمحادثة أخرى. حدّث هذه المحادثة وحاول مجددًا.',
    },
  });
}

/**
 * The handle a run carries in its options (set by the entry point after
 * admission), or null. A handle of another member is never returned.
 * @param {object|null|undefined} options
 * @param {unknown} actor
 * @returns {CredentialHandle|null}
 */
export function carriedCredentialHandle(options, actor) {
  const handle = options && typeof options === 'object' ? options[CREDENTIAL_HANDLE] : null;
  if (!handle || !isMemberActor(actor) || handle.actorId !== Number(actor)) return null;
  assertCredentialSession(handle, options.sessionId);
  return handle;
}

/**
 * The credential a model-run spawn site builds its env on (rule PIN): the handle
 * its entry point admitted and carried, else the pure decision for the same
 * member, unit and session (a path that did not carry one, e.g. a REST or
 * scheduled run, decides exactly as its admission did).
 * @param {object|null|undefined} options the run's options
 * @param {unknown} actor
 * @param {string} provider
 * @param {string|null} [sessionId]
 * @returns {CredentialHandle|null}
 */
export function turnCredentialHandle(options, actor, provider, sessionId = null) {
  const handle = carriedCredentialHandle(options, actor);
  if (handle) assertCredentialSession(handle, sessionId);
  return handle ?? resolveCredentialChoice({ user: actor, unit: provider, sessionId: sessionId || null });
}

/**
 * READ helpers (ADR-273 §3.2 rule READ): the member's current choice for a unit,
 * shaped like the legacy principal (`principalId`, `grantedBy`, `selectionLost`).
 * A caller that is not a member reads as itself, with no grant.
 * @template T
 * @param {T} user
 * @param {string} provider sharing-policy key or unit
 * @returns {CredentialHandle | { principalId: T | null, grantedBy: null }}
 */
export function credentialChoiceOf(user, provider) {
  return resolveCredentialChoice({ user, unit: provider }) ?? { principalId: user ?? null, grantedBy: null };
}

/**
 * The grantor whose PRIMARY tree the member's current choice reads, or null: own, or a
 * shared extra key, which never opens the grantor's own tree (ADR-273 §2.3).
 * @param {unknown} user
 * @param {string} provider
 * @returns {number|null}
 */
export function treeGrantorOf(user, provider) {
  const choice = credentialChoiceOf(user, provider);
  return isExtraHandle(choice) ? null : choice.grantedBy;
}

/**
 * The id whose primary tree or key the member's current choice reads: the grantor's id,
 * else `user` exactly as given (also on an extra key: its own home or record is read by
 * handle, see credential-extras.js and chosen-slot-key.js).
 * @template T
 * @param {T} user
 * @param {string} provider
 * @returns {T|number}
 */
export function credentialOwnerId(user, provider) {
  return treeGrantorOf(user, provider) ?? user;
}
