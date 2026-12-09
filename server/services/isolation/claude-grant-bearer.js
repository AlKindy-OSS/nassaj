/**
 * claude-grant-bearer — what a Claude grant hands the grantee (ADR-248 Decision 2,
 * Decision 5). Read-only and synchronous: the spawn path's presence predicate and
 * the bearer obtainer (claude-grant-bearer.service.ts) read the grantor's tree here.
 *
 * The read set follows the CLI's precedence (F2) over CLAUDE_SETTINGS_KEYS:
 *   - grantor settings `env.ANTHROPIC_AUTH_TOKEN`, else `env.ANTHROPIC_API_KEY`:
 *     delivered under the same name, as stored;
 *   - else a settings `apiKeyHelper`: a script in the grantor's settings, which is
 *     NOT delegated — the grantor reads as `grantor_not_linked` for grants;
 *   - else `env.CLAUDE_CODE_OAUTH_TOKEN`: delivered as stored;
 *   - else `.credentials.json` `claudeAiOauth.accessToken` → `CLAUDE_CODE_OAUTH_TOKEN`.
 * The refresh token is read only so the lock-holding refresher can compare it; it
 * is never placed in any environment (F6).
 *
 * "Obtainable" (Decision 5) is the grantor predicate the gate, the principal and
 * the usage sources share: a settings value, or a `/login` token with at least the
 * copy floor left, or one the proven refresher may renew now. A grantor whose
 * refresh just failed is marked unavailable for a short cooldown, so the very next
 * resolution falls back to the grantee's own credential (m1 `selectionLost`).
 */

import fs from 'node:fs';
import path from 'node:path';

import { CLAUDE_BEARER_PRECEDENCE, CLAUDE_SETTINGS_KEYS, KEYS_ABOVE_API_KEY_HELPER } from './claude-credential-keys.js';
import { isRefreshLockVersionProven } from './claude-refresh-lock-proof.js';
import { GRANT_COPY_FLOOR_MS } from './claude-grant-own-dir.js';
import { userConfigDir } from './provision-user-dirs.js';

/** The keys the grant bearer reads from grantor settings (AT17: = CLAUDE_SETTINGS_KEYS). */
export const GRANTOR_BEARER_KEYS = CLAUDE_BEARER_PRECEDENCE;

/**
 * What, in the GRANTEE's own settings, the CLI prefers over an injected
 * CLAUDE_CODE_OAUTH_TOKEN (Decision 8, F2/F4): any settings key, or an apiKeyHelper.
 */
export const GRANTEE_OVERRIDE_KEYS = Object.freeze([...CLAUDE_SETTINGS_KEYS, 'apiKeyHelper']);

const UNAVAILABLE_COOLDOWN_MS = 5 * 60_000;

/** @type {Map<number, number>} owner id → time until which the bearer counts as unavailable */
const unavailableUntil = new Map();

/** The installed CLI version last read by the obtainer (null until read). */
let cachedCliVersion = null;

const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

function readJsonObject(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The first settings key, in `keys` order, that holds a value. */
function settingsBearer(env, keys) {
  const name = keys.find((key) => nonEmpty(env?.[key]));
  return name ? { source: 'settings', name, value: env[name] } : null;
}

/**
 * @typedef {{ source: 'settings', name: string, value: string }
 *   | { source: 'oauth', accessToken: string, refreshToken: string|null, expiresAt: number|null, credPath: string }
 *   | { source: 'api_key_helper' }} GrantorBearer
 */

/**
 * The grantor's Claude bearer, read-only. Null when the grantor has none.
 * @param {number|string} ownerId
 * @returns {GrantorBearer|null}
 */
export function readGrantorClaudeBearer(ownerId) {
  const dir = userConfigDir(ownerId, '.claude');
  const settings = readJsonObject(path.join(dir, 'settings.json'));
  const above = settingsBearer(settings?.env, KEYS_ABOVE_API_KEY_HELPER);
  if (above) return above;
  if (nonEmpty(settings?.apiKeyHelper)) return { source: 'api_key_helper' };
  const below = settingsBearer(settings?.env, GRANTOR_BEARER_KEYS.filter((key) => !KEYS_ABOVE_API_KEY_HELPER.includes(key)));
  if (below) return below;
  const credPath = path.join(dir, '.credentials.json');
  const oauth = readJsonObject(credPath)?.claudeAiOauth;
  if (!nonEmpty(oauth?.accessToken)) return null;
  return {
    source: 'oauth',
    accessToken: oauth.accessToken,
    refreshToken: nonEmpty(oauth.refreshToken) ? oauth.refreshToken : null,
    expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null,
    credPath,
  };
}

/**
 * Decision 8: true when the member's OWN Claude settings hold a credential the CLI
 * would use instead of a grant bearer (a settings key, or an apiKeyHelper).
 * @param {number|string} userId
 * @returns {boolean}
 */
export function granteeOwnSettingsCredential(userId) {
  const settings = readJsonObject(path.join(userConfigDir(userId, '.claude'), 'settings.json'));
  if (nonEmpty(settings?.apiKeyHelper)) return true;
  return CLAUDE_SETTINGS_KEYS.some((key) => nonEmpty(settings?.env?.[key]));
}

/**
 * Decision 9 (F9): true when the member has their own unexpired `/login` access
 * token, which the CLI may switch to after a 401 on the grant token.
 * @param {number|string} userId
 * @param {number} [now]
 * @returns {boolean}
 */
export function granteeHasValidOwnLogin(userId, now = Date.now()) {
  const oauth = readJsonObject(path.join(userConfigDir(userId, '.claude'), '.credentials.json'))?.claudeAiOauth;
  if (!nonEmpty(oauth?.accessToken)) return false;
  return typeof oauth.expiresAt !== 'number' || oauth.expiresAt > now;
}

/**
 * Life left on a `/login` token; Infinity when it carries no expiry.
 * @param {{ expiresAt: number|null }} bearer
 * @param {number} [now]
 */
export function bearerRemainingMs(bearer, now = Date.now()) {
  return bearer.expiresAt === null ? Infinity : bearer.expiresAt - now;
}

/** True when Nassaj may refresh a grantor `/login` token next to the installed CLI. */
export function grantorRefreshEligible() {
  return isRefreshLockVersionProven(cachedCliVersion);
}

/**
 * Decision 5: a usable bearer can be obtained for this grantor now.
 * @param {number|string} ownerId
 * @param {number} [now]
 * @returns {boolean}
 */
export function grantorBearerObtainable(ownerId, now = Date.now()) {
  const bearer = readGrantorClaudeBearer(ownerId);
  if (!bearer || bearer.source === 'api_key_helper') return false;
  if (bearer.source === 'settings') return true;
  if (bearerRemainingMs(bearer, now) >= GRANT_COPY_FLOOR_MS) return true;
  if ((unavailableUntil.get(Number(ownerId)) ?? 0) > now) return false;
  return bearer.refreshToken !== null && grantorRefreshEligible();
}

/**
 * Marks a grantor's bearer unobtainable for a short cooldown (a refresh failed
 * with too little life left); a successful obtain clears it.
 * @param {number|string} ownerId
 * @param {boolean} unavailable
 */
export function setGrantorBearerUnavailable(ownerId, unavailable) {
  if (unavailable) unavailableUntil.set(Number(ownerId), Date.now() + UNAVAILABLE_COOLDOWN_MS);
  else unavailableUntil.delete(Number(ownerId));
}

/**
 * Records the installed CLI version the obtainer just read (the predicate is
 * synchronous and reads this copy).
 * @param {string|null} version
 */
export function noteInstalledClaudeCliVersion(version) {
  cachedCliVersion = typeof version === 'string' ? version : null;
}

/** Test seam: forget marks and the cached version. */
export function resetGrantorBearerMarksForTests() {
  unavailableUntil.clear();
  cachedCliVersion = null;
}
