/**
 * credential-gate — the pre-spawn credential gate (ADR-152 A1 §3.5, T-2083).
 *
 * Every model run is admitted here ONCE, before any child process exists:
 *
 *   1. the actor must be a real member (`assertModelRunActor`; null and the
 *      system actor are refused with CREDENTIAL_ACTOR_REQUIRED);
 *   2. the CREDENTIAL is decided once (ADR-273 §3.1): the pure
 *      `resolveCredentialChoice` (pin, request, default, own primary; the legacy
 *      tables while NASSAJ_MULTI_CREDENTIALS is off), read live, no cache. The
 *      result is a CredentialHandle the env builders consume and never re-decide;
 *   3. the provider's PRESENCE predicate runs against that principal's own tree
 *      or key slot. Presence only: no network call, no cache, no refresh, no
 *      environment variable (inherited credentials are stripped, §3.5).
 *
 * A missing predicate, an unknown provider or a model the predicate cannot
 * place is refused (fail closed). The refusal is CREDENTIAL_NOT_LINKED (409)
 * with a payload the UI renders as "link my account" / "ask a member to share".
 *
 * `resolveModelRunEnv` is the ONE model-run environment seam: gate first, then
 * `resolveProviderEnv` with the admitted handle. It replaces
 * `resolveProviderEnvStrict` (removed). PTY
 * terminals never come here: they run on the caller's own tree with grants off,
 * and linking happens there.
 *
 * The presence predicates mirror the readers in each provider's auth module
 * (claude-auth / codex-auth / antigravity-token-reader / cursor login /
 * opencode-auth / vendor-auth); they are spelled out here so
 * the spawn path pulls in no provider module graph.
 */

import fs from 'node:fs';
import path from 'node:path';

// Namespace import on purpose: many test files mock the database barrel with a
// partial export set; a named import would break them at link time.
import * as database from '../../modules/database/index.js';
import { AppError } from '../../shared/utils.js';

import { CLAUDE_SETTINGS_KEYS } from './claude-credential-keys.js';
import { granteeOwnSettingsCredential, grantorBearerObtainable } from './claude-grant-bearer.js';
import { claudeGrantOwnDirEnabled } from './claude-grant-own-dir.js';
import { assertModelRunActor } from './credential-actor.js';
import { linkedCredentialIds } from './credential-alternatives.js';
import { extraHandleLinked, isExtraHandle } from './credential-extras.js';
import { recordCredentialGrantUse } from './credential-grant-use.js';
import {
  CREDENTIAL_HANDLE, CREDENTIAL_PIN_MISMATCH, assertCredentialSession, ownCredentialHandle, resolveCredentialChoice,
} from './credential-choice.js';
import { credentialRefField } from './credential-ref.js';
import { credentialUnit, registerGranteeOverrideProbe, registerGrantorPresenceProbe } from './credential-principal.js';
import { KNOWN_PROVIDERS } from './known-providers.js';
import { isLocalEngineValue } from './local-engine-pin.js';
import { isLocalModel } from './local-model-config.js';
import { multiCredentialsEnabled } from './multi-credentials-flag.js';
import { isQwenPlanModel } from './opencode-qwen-plan.js';
import { spawnVendorRunOf } from './opencode-spawn-vendor.js';
import { resolveSlotKey } from './provider-slot-key.js';
import { userConfigDir } from './provision-user-dirs.js';
import { resolveProviderEnv } from './resolve-provider-env.js';
import { terminateStaleWarmProcesses } from './warm-credential-processes.js';

export const CREDENTIAL_NOT_LINKED = 'CREDENTIAL_NOT_LINKED';

/** The run-context key an entry point keeps the admitted handle under (ADR-273 §3.1). */
export { CREDENTIAL_HANDLE };

/** The two ways out the UI offers, in display order. */
export const CREDENTIAL_NOT_LINKED_ACTIONS = Object.freeze(['link_own', 'request_share']);

/** The Claude engine that is NOT a vendor (the official Anthropic path). */
const OFFICIAL_ENGINE = 'anthropic';

/** Claude settings.json env keys that make a Claude tree linked (claude-auth parity, AT17). */
export { CLAUDE_SETTINGS_KEYS };

/** OpenCode models that need no credential: opencode's own `-free` tier. */
const OPENCODE_FREE_MODEL = /^opencode\/[^/\s]+-free$/;

/** Provider aliases callers use for the same isolation unit. */
const PROVIDER_ALIASES = Object.freeze({ antigravity: 'agy' });

/** Isolation key → the id the settings UI knows the provider by. */
const UI_PROVIDER_ID = Object.freeze({ agy: 'antigravity' });

const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

/** Parsed JSON object at `file`, or null on any failure (missing, unreadable, invalid). */
function readJsonObject(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** True when `slot` holds a key for `principalId` (own scope only; §3.8). */
function hasSlotKey(principalId, slot) {
  try {
    return resolveSlotKey(principalId, slot) !== null;
  } catch {
    return false;
  }
}

/** Claude: OAuth credential file, or a key/token in the member's own settings.json. */
function claudeTreeLinked(principalId) {
  const dir = userConfigDir(principalId, '.claude');
  const oauth = readJsonObject(path.join(dir, '.credentials.json'))?.claudeAiOauth;
  if (nonEmpty(oauth?.accessToken)) return true;
  const env = readJsonObject(path.join(dir, 'settings.json'))?.env;
  return CLAUDE_SETTINGS_KEYS.some((key) => nonEmpty(env?.[key]));
}

/**
 * Claude presence for a principal. Through a grant with the ADR-248 switch on, it
 * is the bearer predicate ("a usable bearer can be obtained now", Decision 5): an
 * expired grantor token counts as linked only when Nassaj may refresh it.
 * @param {number} principalId
 * @param {boolean} [viaGrant]
 */
function claudeLinked(principalId, viaGrant = false) {
  return viaGrant && claudeGrantOwnDirEnabled() ? grantorBearerObtainable(principalId) : claudeTreeLinked(principalId);
}

/** Codex: auth.json login tokens or a stored OPENAI_API_KEY. */
function codexTreeLinked(principalId) {
  const auth = readJsonObject(path.join(userConfigDir(principalId, '.codex'), 'auth.json'));
  if (!auth) return false;
  if (nonEmpty(auth.OPENAI_API_KEY)) return true;
  const tokens = auth.tokens;
  return ['refresh_token', 'id_token', 'access_token'].some((field) => nonEmpty(tokens?.[field]));
}

/** agy: the OAuth token file under the principal's home. */
function agyTreeLinked(principalId) {
  const file = path.join(userConfigDir(principalId, '.gemini'), 'antigravity-cli', 'antigravity-oauth-token');
  const token = readJsonObject(file)?.token;
  return nonEmpty(token?.access_token) || nonEmpty(token?.refresh_token);
}

/** OpenCode auth.json entry for `vendor` (or any entry when `vendor` is null). */
function opencodeAuthEntry(principalId, vendor) {
  const auth = readJsonObject(path.join(userConfigDir(principalId, '.local/share/opencode'), 'auth.json'));
  if (!auth) return false;
  const entries = vendor === null ? Object.values(auth) : [auth[vendor]];
  return entries.some((entry) => entry && typeof entry === 'object'
    && Object.values(entry).some((value) => nonEmpty(value) || (value && typeof value === 'object')));
}

/**
 * Presence of a grantor's credential per storage unit (credential-principal's
 * units: agy is stored as 'gemini'). Used by resolveCredentialPrincipal so an
 * unlinked chosen grantor falls back to the grantee's own credential, never to
 * another grantor (T-2159). OpenCode: any vendor entry counts at unit level.
 * @type {Readonly<Record<string, (principalId: number) => boolean>>}
 */
const UNIT_PRESENCE = Object.freeze({
  claude: (id) => claudeLinked(id, true),
  codex: codexTreeLinked,
  gemini: agyTreeLinked,
  opencode: (id) => opencodeAuthEntry(id, null),
  kimi: (id) => hasSlotKey(id, 'kimi'),
  deepseek: (id) => hasSlotKey(id, 'deepseek'),
  glm: (id) => hasSlotKey(id, 'glm'),
});

registerGrantorPresenceProbe((unit, ownerUserId) => {
  const linked = UNIT_PRESENCE[unit];
  return typeof linked === 'function' ? linked(ownerUserId) : true;
});

// ADR-248 Decision 8: with the switch on, a Claude grantee whose OWN settings hold a
// key, token or apiKeyHelper runs on it (the CLI prefers it over the injected bearer),
// so the principal says so: own, with selectionLost `own_settings_credential`.
registerGranteeOverrideProbe((unit, granteeId) => unit === 'claude'
  && claudeGrantOwnDirEnabled() && granteeOwnSettingsCredential(granteeId));

/** The member's own settings were found to hold a credential (Decision 8): linked. */
const OWN_SETTINGS_CREDENTIAL = 'own_settings_credential';

/**
 * @typedef {{ actor: number, mode: string, model: string|null, engine: string|null,
 *   honorGrants: boolean }} GateContext
 * @typedef {{ principalId: number, grantedBy: number|null }} Principal
 * @typedef {import('./credential-choice.js').CredentialHandle & { ownOnly: boolean }} Admission
 *   the handle of the credential a turn runs on (ADR-273 §3.1), and whether its
 *   requirement admits only the actor's own credential.
 * @typedef {{ unit: string, own?: boolean, ownExtras?: boolean, linked: (principalId: number, viaGrant?: boolean) => boolean }} Requirement
 */

/** A requirement on the actor's OWN credential only (no grant applies). */
const own = (unit, linked) => ({ unit, own: true, linked });
/** An own-only vendor key, where the actor may also choose one of their own EXTRA keys (ADR-273 §2.2, L1). */
const ownKey = (slot) => ({ unit: slot, own: true, ownExtras: true, linked: (id) => hasSlotKey(id, slot) });
/** A requirement on the actor's credential, or a grantor's under a usable grant. */
const granted = (unit, linked) => ({ unit, linked });

/**
 * OpenCode's requirement for one model. The data home (auth.json) follows a
 * grant; the per-turn keys Nassaj injects (qwen-plan, spawn vendors) are the
 * sender's own; a credential-free model needs nothing. Anything else needs the
 * auth.json entry of the model's vendor. A model with no vendor is refused.
 * @param {string|null} model
 * @returns {Requirement|null}
 */
function opencodeRequirement(model) {
  if (model === null) return granted('opencode', (id) => opencodeAuthEntry(id, null));
  if (isLocalModel(model) || OPENCODE_FREE_MODEL.test(model)) return own('opencode', () => true);
  if (isQwenPlanModel(model)) return own('qwen', (id) => hasSlotKey(id, 'qwen'));
  const spawnVendor = spawnVendorRunOf(model);
  if (spawnVendor) return own(spawnVendor.slot, (id) => hasSlotKey(id, spawnVendor.slot));
  const slash = model.indexOf('/');
  if (slash <= 0) return null;
  const vendor = model.slice(0, slash);
  return granted('opencode', (id) => opencodeAuthEntry(id, vendor));
}

/**
 * The presence predicate per KNOWN_PROVIDER. Each returns the requirement the
 * run must meet, or null when it cannot be placed (fail closed).
 * @type {Readonly<Record<string, (ctx: GateContext) => Requirement|null>>}
 */
export const CREDENTIAL_PREDICATES = Object.freeze({
  claude: (ctx) => {
    // ADR-227: a caller-owned local model server spends no Anthropic credential
    // and no vendor key. Own-only: sharing a local server waits for T-1807. The
    // run profile proves the server is the caller's before any spawn.
    if (isLocalEngineValue(ctx.engine) || (ctx.engine === null && isLocalModel(ctx.model))) {
      return own('local', () => true);
    }
    if (ctx.engine === null || ctx.engine === OFFICIAL_ENGINE) return granted('claude', claudeLinked);
    // A vendor engine drives the Claude body on the CALLER's own key of that
    // vendor (ADR-037; apply-claude-engine-provider-env keyOwner 'caller'), so
    // no grant applies here — the gate must match what the run spends (qa M2).
    return ['kimi', 'deepseek', 'glm'].includes(ctx.engine)
      ? ownKey(ctx.engine)
      : null;
  },
  codex: () => granted('codex', codexTreeLinked),
  agy: () => granted('agy', agyTreeLinked),
  opencode: (ctx) => opencodeRequirement(ctx.model),
  kimi: () => granted('kimi', (id) => hasSlotKey(id, 'kimi')),
  deepseek: () => granted('deepseek', (id) => hasSlotKey(id, 'deepseek')),
  glm: () => granted('glm', (id) => hasSlotKey(id, 'glm')),
  qwen: () => own('qwen', (id) => hasSlotKey(id, 'qwen')),
  // T-2086/ADR-224: the dsh body spends the member's OWN deepseek key slot —
  // like the deepseek engine above, no grant ever admits a dsh turn. ADR-227 /
  // T-2108: a chat pinned to the caller's local server, or a new chat on a local
  // model, spends no DeepSeek key; the runtime proves the server is the caller's.
  dsh: (ctx) => (isLocalEngineValue(ctx.engine) || (ctx.engine === null && isLocalModel(ctx.model))
    ? own('local', () => true)
    : ownKey('deepseek')),
});

/** The username of `userId`, or null. Never the email (qa condition 10). */
function usernameOf(userId) {
  try {
    const name = database.userDb?.getUserById?.(Number(userId))?.username;
    return nonEmpty(name) ? name : null;
  } catch {
    return null;
  }
}

/**
 * Builds the CREDENTIAL_NOT_LINKED refusal.
 * @param {string} provider isolation key
 * @param {Principal|null} principal null when no requirement could be placed
 * @param {string|null} [requestedCredentialId] the credential the turn itself named
 * @returns {AppError}
 */
export function credentialNotLinkedError(provider, principal, requestedCredentialId = null) {
  const uiProvider = UI_PROVIDER_ID[provider] ?? provider;
  const lost = principal?.selectionLost ?? null;
  const grantor = principal?.grantedBy ?? lost?.ownerUserId ?? null;
  const grantorUsername = grantor === null ? null : usernameOf(grantor);
  const canChoose = principal?.canChoose === true;
  const reason = canChoose && !lost ? MUST_CHOOSE_CREDENTIAL : refusalReason(principal?.grantedBy ?? null, lost);
  const text = REFUSAL_TEXT[reason];
  const details = {
    code: CREDENTIAL_NOT_LINKED,
    provider: uiProvider,
    reason,
    ...(grantorUsername ? { grantorUsername } : {}),
    ...(requestedCredentialId ? { requestedCredentialId } : {}),
    ...credentialRefField('lostCredential', lost?.credentialId, principal?.actorId),
    actions: requestedCredentialId || canChoose ? ['choose_credential', 'link_own'] : refusalActions(reason, lost),
    settingsAnchor: `agents/${uiProvider}`,
    messageAr: text.ar,
  };
  return new AppError(text.en(uiProvider), { code: CREDENTIAL_NOT_LINKED, statusCode: 409, details });
}

/**
 * Why a turn was refused: nothing linked, the running grantor unlinked, or
 * (T-2159) the grant the member CHOSE is gone and they have no own credential.
 * @param {number|null} grantedBy
 * @param {{ reason: string }|null} lost
 * @returns {'not_linked'|'grantor_not_linked'|'selected_grant_unavailable'|'selected_credential_unavailable'}
 */
function refusalReason(grantedBy, lost) {
  if (lost?.reason === SELECTED_CREDENTIAL_UNAVAILABLE) return SELECTED_CREDENTIAL_UNAVAILABLE;
  if (lost) return lost.reason === 'grantor_not_linked' ? 'grantor_not_linked' : 'selected_grant_unavailable';
  return grantedBy === null ? 'not_linked' : 'grantor_not_linked';
}

/** ADR-273 §3.1 (Q1): the member's OWN chosen credential is removed or unlinked: refused, never moved. */
const SELECTED_CREDENTIAL_UNAVAILABLE = 'selected_credential_unavailable';

/** T-2260: nothing works by default, but the member has linked credentials to choose from. */
const MUST_CHOOSE_CREDENTIAL = 'must_choose_credential';

/** The ways out the UI offers per refusal reason (a lost choice adds "choose"). */
function refusalActions(reason, lost) {
  if (reason === SELECTED_CREDENTIAL_UNAVAILABLE) return ['choose_credential', 'link_own'];
  return lost ? ['link_own', 'choose_grant', 'request_share'] : [...CREDENTIAL_NOT_LINKED_ACTIONS];
}

const REFUSAL_TEXT = Object.freeze({
  selected_credential_unavailable: {
    ar: 'الاعتماد الذي اخترته لم يعد متاحاً. اختر اعتماداً آخر أو اربطه من جديد.',
    en: (p) => `The ${p} credential you chose is no longer available. Choose another credential or link it again.`,
  },
  must_choose_credential: {
    ar: 'حسابك الافتراضي لهذا المزوّد غير مربوط. اختر الحساب الذي تعمل عليه هذه المحادثة.',
    en: (p) => `Your default ${p} account is not linked. Choose the account this conversation runs on.`,
  },
  not_linked: {
    ar: 'لم تربط حساباً لهذا المزوّد بعد. اربط حسابك، أو اطلب من عضو أن يشارك اعتماده معك.',
    en: (p) => `You have not linked an account for ${p}. Link your own account, or ask a member to share theirs.`,
  },
  grantor_not_linked: {
    ar: 'العضو الذي شارك معك اعتماده لم يعد مربوطاً بهذا المزوّد. اربط حسابك، أو اطلب مشاركة من عضو آخر.',
    en: (p) => `The member who shared ${p} with you is no longer linked. Link your own account, or ask for a share.`,
  },
  selected_grant_unavailable: {
    ar: 'المشاركة التي اخترتها لم تعد متاحة. اختر مشاركة أخرى، أو اربط حسابك، أو اطلب مشاركة من عضو.',
    en: (p) => `The ${p} share you chose is no longer available. Choose another share, link your own account, or ask for one.`,
  },
});

/** True for a CREDENTIAL_NOT_LINKED refusal from this gate. */
export function isCredentialNotLinked(error) {
  return Boolean(error) && typeof error === 'object' && /** @type {any} */ (error).code === CREDENTIAL_NOT_LINKED;
}

/**
 * The client-safe payload of a CREDENTIAL_NOT_LINKED refusal, or null.
 * @param {unknown} error
 * @returns {Record<string, unknown>|null}
 */
export function credentialNotLinkedPayload(error) {
  if (!isCredentialNotLinked(error)) return null;
  const details = /** @type {any} */ (error).details;
  return details && typeof details === 'object' ? { ...details } : null;
}

const normalizeText = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

export { CREDENTIAL_PIN_MISMATCH };

/** M-R2-2: a turn that names a credential other than its session's pin runs nothing; the client learns the pin. */
function pinMismatchError(provider, { sessionId, actorId, unit }) {
  const uiProvider = UI_PROVIDER_ID[provider] ?? provider;
  return new AppError('This conversation is pinned to another credential; change it from the conversation first.', {
    code: CREDENTIAL_PIN_MISMATCH, statusCode: 409, details: {
      code: CREDENTIAL_PIN_MISMATCH,
      provider: uiProvider,
      pinnedCredentialId: database.credentialRegistryDb.getPin(sessionId, actorId, unit),
      reason: 'credential_changed',
      messageAr: 'هذه المحادثة تعمل على اعتماد آخر. بدّل اعتمادها من المحادثة نفسها أولاً.',
    },
  });
}

/**
 * The decision for one requirement (ADR-273 §3.1): own primary only; else the handle the
 * entry point admitted and carried, consumed as is (never re-decided); else the
 * pure resolve. An own-only vendor key may still be one of the actor's own extras.
 */
function decideCredential(memberId, requirement, ownOnly, { sessionId, requestedCredentialId, carried }) {
  if (ownOnly && !requirement.ownExtras) return ownCredentialHandle(memberId, requirement.unit, sessionId);
  const mayCarry = carried && carried.actorId === memberId && carried.requirementUnit === requirement.unit
    && (!ownOnly || carried.grantedBy === null);
  if (mayCarry) {
    assertCredentialSession(carried, sessionId);
    return carried;
  }
  return resolveCredentialChoice({ user: memberId, unit: requirement.unit, sessionId, requestedCredentialId, ownOnly });
}

/** Presence of the decided credential itself: an extra's own key, else the owner's tree or slot. */
function handleLinked(requirement, handle) {
  if (isExtraHandle(handle)) return extraHandleLinked(handle);
  return requirement.linked(handle.ownerId, handle.grantedBy !== null);
}

/** Q1: a chat pinned to the member's own first credential, now unlinked, asks them to choose. */
const unlinkedPin = (handle) => (handle.source === 'session' && handle.grantedBy === null
  ? { ownerUserId: handle.ownerId, reason: SELECTED_CREDENTIAL_UNAVAILABLE, credentialId: handle.credentialId }
  : null);

/**
 * T-2260: true when the credential a turn defaults to is not linked but the member has another
 * that is. They are asked: a shared one is never taken for them.
 */
function canChooseAnother(requirement, handle, ownOnly) {
  if (!multiCredentialsEnabled() || handle.source === 'request' || (ownOnly && !requirement.ownExtras)) return false;
  const { own: mine, shared } = linkedCredentialIds(handle.actorId, handle.unit, primaryCredentialLinked);
  return [...mine, ...(ownOnly ? [] : shared)].some((id) => id !== handle.credentialId);
}

/** Refuses an own extra whose key is gone (Q1: ask the member to choose, never move them). */
function assertOwnExtraLinked(requirement, handle) {
  if (!isExtraHandle(handle) || handle.grantedBy !== null || handleLinked(requirement, handle)) return;
  throw credentialNotLinkedError(requirement.unit, {
    ...handle, selectionLost: { ownerUserId: handle.ownerId, reason: SELECTED_CREDENTIAL_UNAVAILABLE, credentialId: handle.credentialId },
  });
}

/**
 * The member and the credential requirement of one turn, or the refusal.
 * @returns {{ memberId: number, key: string, requirement: Requirement }}
 */
function turnRequirement({ actor, provider, mode, model, engine, honorGrants }) {
  const memberId = assertModelRunActor(actor);
  const key = PROVIDER_ALIASES[provider] ?? provider;
  const predicate = KNOWN_PROVIDERS.includes(key) ? CREDENTIAL_PREDICATES[key] : undefined;
  /** @type {GateContext} */
  const ctx = { actor: memberId, mode, model: normalizeText(model), engine: normalizeText(engine), honorGrants };
  const requirement = typeof predicate === 'function' ? predicate(ctx) : null;
  if (!requirement) throw credentialNotLinkedError(key, null);
  return { memberId, key, requirement };
}

/**
 * Admits one model turn: decides its credential ONCE (ADR-273 §3.1), terminates
 * any warm process of this member and unit that runs on another credential (AT3),
 * then checks presence. Returns the handle every env builder of the turn consumes.
 * A spawn site passes the handle its entry point admitted as `credential`: the
 * presence check then runs on that credential, which is never re-decided (P1-L2).
 *
 * @param {{ actor: unknown, provider: string, mode?: string, model?: string|null,
 *   engine?: string|null, honorGrants?: boolean, sessionId?: string|null,
 *   requestedCredentialId?: string|null, storedRequest?: boolean, credential?: Admission|import('./credential-choice.js').CredentialHandle|null }} input
 *   `sessionId`: the session this turn serves (its pin, and its warm process checked for bearer expiry)
 * @returns {Admission}
 * @throws {AppError} CREDENTIAL_ACTOR_REQUIRED (500), CREDENTIAL_NOT_LINKED (409) or
 *   CREDENTIAL_PIN_MISMATCH (409)
 */
export function assertCredentialLinked({
  actor, provider, mode = 'chat', model = null, engine = null, honorGrants = true, sessionId = null,
  requestedCredentialId = null, storedRequest = false, credential = null,
}) {
  const { memberId, key, requirement } = turnRequirement({ actor, provider, mode, model, engine, honorGrants });
  const ownOnly = Boolean(requirement.own) || !honorGrants;
  const session = normalizeText(sessionId);
  const handle = decideCredential(memberId, requirement, ownOnly, {
    sessionId: session, requestedCredentialId: normalizeText(requestedCredentialId), carried: credential,
  });
  if (handle.pinMismatch) throw pinMismatchError(key, handle);
  // A carried handle was judged at its entry point.
  if (handle !== credential) assertRequestUsable(requirement, handle, requestedCredentialId, storedRequest);
  // Revocation reaches warm sessions at the next turn (§3.5): a reusable live
  // process of this credential unit still on another credential ends first.
  // ADR-248 (qa r1 H1): the admitted session's own process may also be asked to expire.
  terminateStaleWarmProcesses({ userId: memberId, unit: handle.unit, sessionId: session });
  const lost = handle.selectionLost ?? null;
  if (lost?.reason === SELECTED_CREDENTIAL_UNAVAILABLE) throw credentialNotLinkedError(requirement.unit, { ...handle, selectionLost: lost });
  // The refusal names the credential actually missing: a Claude turn on the glm
  // engine needs the glm key, an OpenCode qwen-plan turn the qwen key.
  const ownSettings = lost?.reason === OWN_SETTINGS_CREDENTIAL;
  assertOwnExtraLinked(requirement, handle);
  if (!ownSettings && !handleLinked(requirement, handle)) {
    throw credentialNotLinkedError(requirement.unit, {
      ...handle, selectionLost: lost ?? unlinkedPin(handle), canChoose: canChooseAnother(requirement, handle, ownOnly),
    });
  }
  return Object.freeze({ ...handle, ownOnly });
}

/**
 * A credential the member named with the message is spent or refused, never replaced (review I2,
 * billing), also when the chat is already pinned to it. One a schedule stored earlier
 * (`storedRequest`) follows the loss rule instead.
 */
function assertRequestUsable(requirement, handle, requestedCredentialId, storedRequest) {
  const named = normalizeText(requestedCredentialId);
  if (storedRequest || !named || !handle?.selectionLost) return;
  throw credentialNotLinkedError(requirement.unit, handle, named);
}

/** The loss rule for a queued grant turn: own with the loss recorded, or the refusal. */
function ownAfterQueuedLoss(memberId, requirement, admitted, current) {
  const selectionLost = current?.grantedBy === null && current.selectionLost
    ? current.selectionLost
    : { ownerUserId: admitted.grantedBy, reason: 'choice_changed', credentialId: admitted.credentialId };
  const own = Object.freeze({
    ...ownCredentialHandle(memberId, requirement.unit, admitted.sessionId), selectionLost, ownOnly: false,
  });
  terminateStaleWarmProcesses({ userId: memberId, unit: own.unit, sessionId: admitted.sessionId });
  if (!requirement.linked(memberId, false)) throw credentialNotLinkedError(requirement.unit, own);
  return own;
}

/** True when the switch route moved this chat's pin off the admitted credential. */
function pinMovedWhileQueued(requirement, admitted) {
  if (!admitted.sessionId || !admitted.source) return false;
  const current = resolveCredentialChoice({
    user: admitted.actorId, unit: requirement.unit, sessionId: admitted.sessionId, ownOnly: admitted.ownOnly,
  });
  return current?.source === 'session' && !current.selectionLost && current.credentialId !== admitted.credentialId;
}

/**
 * Re-admits a queued turn at dequeue (ADR-273 P1-L2) with the pure resolve.
 * Unchanged, own-only or own → the entry admission itself. A grant turn whose
 * decision changed while it waited (grant revoked, choice moved) follows the
 * loss rule (T-2159): own with the loss recorded if own is linked, else
 * CREDENTIAL_NOT_LINKED. It never moves to another grantor. A chat its writer moved while
 * the turn waited (the switch route) runs on its new pin: the pin and the run never disagree.
 */
function reconfirmQueuedAdmission(admitted, input) {
  const { memberId, key, requirement } = turnRequirement({ ...input, honorGrants: true });
  if (admitted?.actorId !== memberId) throw new TypeError('a queued admission belongs to its own member');
  assertCredentialSession(admitted, input.sessionId);
  if (pinMovedWhileQueued(requirement, admitted)) {
    const { requestedCredentialId: _entryRequest, ...turn } = input;
    return assertCredentialLinked({ ...turn, sessionId: admitted.sessionId });
  }
  if (admitted.ownOnly || admitted.grantedBy === null) {
    assertOwnExtraLinked(requirement, admitted);
    return admitted;
  }
  const current = resolveCredentialChoice({
    user: memberId, unit: requirement.unit, sessionId: admitted.sessionId,
    requestedCredentialId: normalizeText(input.requestedCredentialId),
  });
  if (current?.pinMismatch) throw pinMismatchError(key, current);
  assertRequestUsable(requirement, current, input.requestedCredentialId, input.storedRequest);
  if (current?.credentialId === admitted.credentialId && current.grantedBy === admitted.grantedBy) return admitted;
  return ownAfterQueuedLoss(memberId, requirement, admitted, current);
}

export const CREDENTIAL_DELIVERY_UNSUPPORTED = 'CREDENTIAL_DELIVERY_UNSUPPORTED';

/** Bodies whose extra keys only a verified delivery injects, never the plain env seam (§3.4). */
const VERIFIED_DELIVERY_BODIES = new Set(['claude']);

/**
 * ADR-273 §3.4: an extra Anthropic key reaches a run only through `claudeCredentialEnv`,
 * into a verified derived dir. This plain seam injects nothing, so a Claude run here would
 * silently spend the member's own subscription: it is refused instead (fail closed).
 */
function assertNoClaudeInjectionNeeded(provider, handle) {
  if (!VERIFIED_DELIVERY_BODIES.has(provider) || !isExtraHandle(handle)) return;
  throw new AppError('This task cannot run on the extra Anthropic key you chose. Choose another Claude credential for it.', {
    code: CREDENTIAL_DELIVERY_UNSUPPORTED,
    statusCode: 409,
    details: {
      code: CREDENTIAL_DELIVERY_UNSUPPORTED, provider: 'claude', settingsAnchor: 'agents/claude',
      messageAr: 'لا يمكن تشغيل هذه المهمة على مفتاح Anthropic الإضافي الذي اخترته. اختر اعتماد Claude آخر لها.',
    },
  });
}

/**
 * The model-run environment: the gate, then the isolated environment of the
 * credential it admitted (the handle is passed on, never re-decided). The single
 * seam for every model-run spawn (replaces `resolveProviderEnvStrict`).
 *
 * @param {unknown} actor the member running the turn
 * @param {import('./resolve-provider-env.js').ProviderName} provider
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {import('./resolve-provider-env.js').ProviderMode} [mode]
 * @param {{ model?: string|null, engine?: string|null, honorGrants?: boolean,
 *   sessionId?: string|null, requestedCredentialId?: string|null, storedRequest?: boolean,
 *   credential?: import('./credential-choice.js').CredentialHandle|null }} [options]
 *   `credential`: the handle the turn's entry point admitted
 * @returns {NodeJS.ProcessEnv}
 */
export function resolveModelRunEnv(actor, provider, baseEnv = process.env, mode = 'chat', options = {}) {
  const handle = assertCredentialLinked({
    actor, provider, mode, model: options.model, engine: options.engine, honorGrants: options.honorGrants !== false,
    sessionId: options.sessionId ?? null, requestedCredentialId: options.requestedCredentialId ?? null,
    storedRequest: options.storedRequest === true,
    credential: options.credential ?? null,
  });
  assertNoClaudeInjectionNeeded(provider, handle);
  return resolveProviderEnv(handle.actorId, provider, baseEnv, mode, { credential: handle });
}

/**
 * The engine a Claude turn on `sessionId` is pinned to, or null (official or
 * unknown). A read failure answers null: the run profile re-checks with the
 * authoritative pin before any spawn.
 * @param {string|null|undefined} sessionId
 * @returns {string|null}
 */
function storedEnginePin(sessionId) {
  if (!sessionId) return null;
  try {
    return normalizeText(database.sessionsDb?.getSessionEnginePin?.(sessionId)?.engine);
  } catch {
    return null;
  }
}

/** The engine a turn is admitted on: the client's, else the session's stored pin. */
function turnEngine(provider, clientEngine, sessionId) {
  // T-2108: a dsh turn reads only the stored pin (its client sends no engine).
  if (provider === 'claude') return normalizeText(clientEngine) ?? storedEnginePin(sessionId);
  return provider === 'dsh' ? storedEnginePin(sessionId) : null;
}

/**
 * Turn admission for an entry point that knows the session but not the final
 * engine (chat WebSocket, REST /api/agent): a Claude turn is checked against the
 * client's engine, else the session's stored pin. The run profile repeats the
 * check with the authoritative engine before the child process.
 *
 * `admitted`: the admission this turn got at entry, given again at dequeue (the
 * start point after any wait): the turn is re-admitted against it (P1-L2).
 *
 * `storedRequest`: a schedule stored `requestedCredentialId` earlier (server-side only), so a lost
 * one follows the loss rule; one named with the message is refused.
 *
 * @param {{ actor: unknown, provider: string, mode?: string, model?: string|null,
 *   clientEngine?: string|null, sessionId?: string|null, requestedCredentialId?: string|null, storedRequest?: boolean,
 *   admitted?: Admission|null }} input
 * @returns {Admission} the handle the run context keeps (CREDENTIAL_HANDLE)
 */
export function admitCredentialTurn({
  actor, provider, mode = 'chat', model = null, clientEngine = null, sessionId = null, requestedCredentialId = null,
  storedRequest = false, admitted = null,
}) {
  const engine = turnEngine(provider, clientEngine, sessionId);
  if (admitted) return reconfirmQueuedAdmission(admitted, { actor, provider, mode, model, engine, sessionId, requestedCredentialId, storedRequest });
  const admission = assertCredentialLinked({ actor, provider, mode, model, engine, sessionId, requestedCredentialId, storedRequest });
  // T-2159: a turn on a grantor's credential is recorded once per session (ids only).
  if (admission.grantedBy !== null) {
    recordCredentialGrantUse({ granteeUserId: admission.actorId, ownerUserId: admission.grantedBy,
      unit: admission.unit, sessionId: normalizeText(sessionId),
      credentialId: isExtraHandle(admission) ? admission.credentialId : null });
  }
  return admission;
}

/**
 * What one turn needs: the storage unit it spends, whether only the actor's own credentials may
 * serve it, and whether there is anything to choose (a local model or the Qwen plan offers
 * nothing). Null when the gate cannot place it or the caller is not a member. No side effect.
 * @param {{ actor: unknown, provider: string, mode?: string, model?: string|null,
 *   clientEngine?: string|null, sessionId?: string|null }} input
 * @returns {{ unit: string, requirementUnit: string, ownOnly: boolean, choosable: boolean }|null}
 */
export function credentialRequirementOf({ actor, provider, mode = 'chat', model = null, clientEngine = null, sessionId = null }) {
  try {
    const engine = turnEngine(provider, clientEngine, sessionId);
    const { requirement } = turnRequirement({ actor, provider, mode, model, engine, honorGrants: true });
    const ownOnly = Boolean(requirement.own);
    return { unit: credentialUnit(requirement.unit), requirementUnit: requirement.unit, ownOnly, choosable: !ownOnly || Boolean(requirement.ownExtras) };
  } catch {
    return null;
  }
}

/**
 * The credential id a background job stores at creation (ADR-273 M5): the pure
 * decision for the requirement its turn will have. Null when there is nothing to
 * choose, a requirement the gate cannot place, or a caller that is not a member. No
 * presence check and no side effect: a missing link is refused at dispatch.
 * @param {{ actor: unknown, provider: string, mode?: string, model?: string|null,
 *   clientEngine?: string|null, sessionId?: string|null }} input
 * @returns {string|null}
 */
export function credentialToStore(input) {
  const requirement = credentialRequirementOf(input);
  if (!requirement?.choosable) return null;
  const { requirementUnit: unit, ownOnly } = requirement;
  return resolveCredentialChoice({ user: input.actor, unit, ownOnly, sessionId: normalizeText(input.sessionId) })?.credentialId ?? null;
}

/** True when `ownerId`'s primary credential of a storage unit is linked (the settings overview). */
export function primaryCredentialLinked(unit, ownerId) {
  return typeof UNIT_PRESENCE[unit] === 'function' && UNIT_PRESENCE[unit](Number(ownerId));
}

/** Exposed for the static guard: every KNOWN_PROVIDER has a predicate. */
export function hasCredentialPredicate(provider) {
  return typeof CREDENTIAL_PREDICATES[PROVIDER_ALIASES[provider] ?? provider] === 'function';
}
