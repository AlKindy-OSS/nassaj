/**
 * warm-credential-processes — revocation reaches warm sessions (ADR-152 A1 §3.5, AT3).
 *
 * A provider process that outlives its turn (a Claude run held open for a
 * scheduled wake-up or a background task) keeps the credential it was spawned
 * on. When the grant behind it is revoked, declined or its owner disabled, the
 * next turn would still run on the former grantor's credential. Such a process
 * registers here with the CREDENTIAL ID it was admitted on (ADR-273 H4); at every
 * turn admission (and on every grant change) the PURE resolve
 * (`resolveCredentialChoice`, pin-aware for the entry's own session; no audit, no
 * refusal, no termination, M-R2-3) answers again, and a process whose credential
 * id no longer matches is terminated before the turn.
 *
 * ADR-248 Decision 7 (qa r1 H1): a process spawned with a grantor's access token in
 * its env also registers that token's expiry and an `expire` handle. Expiry NEVER
 * terminates: closing the control channel mid-turn cancels Agent/Task calls and
 * permission prompts with a phantom "user doesn't want…" denial (B-117 class). So:
 *   - at `expiresAt − 10 min` the process is asked to expire: an idle one (after its
 *     result, grace armed) closes now; one mid-turn is marked and closes after its
 *     next result;
 *   - a turn admission asks the process serving the ADMITTED session (never another
 *     session of the same member) to expire when less than the effective refresh
 *     margin is left, so that session's next turn respawns with a fresh bearer.
 *
 * In-memory only: a warm process does not survive a server restart either.
 */

import { GRANT_EXPIRY_LEAD_MS, effectiveGrantMarginMs } from './claude-grant-own-dir.js';
import { resolveCredentialChoice } from './credential-choice.js';

/**
 * A warm process, recorded with the credential UNIT it was admitted under (a
 * Claude run on the glm engine is unit 'glm', own key only) — so a turn on
 * another unit never recomputes it on the wrong one (qa M3).
 * @typedef {{ userId: number, unit: string, ownOnly: boolean, credentialId: string,
 *   expiresAt: number|null, sessionKey: (() => string|null), expiring: boolean,
 *   timer: NodeJS.Timeout|null, expire: (() => void)|null,
 *   terminate: (reason: string) => void }} WarmProcess
 */

/** @type {Map<symbol, WarmProcess>} */
const warmProcesses = new Map();

/** The reason handed to `terminate` when the credential changed. */
export const WARM_PRINCIPAL_CHANGED = 'credential-principal-changed';

/** The reason a process without an `expire` handle is closed with when its bearer expires. */
export const WARM_CREDENTIAL_EXPIRING = 'credential-expiring';

/** Calls `fn`, logging (never throwing) a failure. */
function safely(entry, what, fn) {
  try {
    fn();
  } catch (error) {
    console.error(`[warm-credential] ${what} failed`, {
      userId: entry.userId,
      unit: entry.unit,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Drops one entry and calls its terminate (credential change). */
function endWarmProcess(token, entry, reason) {
  warmProcesses.delete(token);
  if (entry.timer) clearTimeout(entry.timer);
  safely(entry, 'terminate', () => entry.terminate(reason));
}

/** Asks one entry to expire once: it closes when idle, else after its next result. */
function expireWarmProcess(token, entry) {
  if (entry.expiring) return false;
  entry.expiring = true;
  if (entry.timer) clearTimeout(entry.timer);
  if (entry.expire) {
    safely(entry, 'expire', entry.expire);
  } else {
    warmProcesses.delete(token);
    safely(entry, 'terminate', () => entry.terminate(WARM_CREDENTIAL_EXPIRING));
  }
  return true;
}

/** The expiry timer of a grant-bearing process: fires at `expiresAt − 10 min`. */
function armExpiryTimer(token, entry) {
  if (entry.expiresAt === null) return null;
  const delay = Math.max(0, entry.expiresAt - GRANT_EXPIRY_LEAD_MS - Date.now());
  const timer = setTimeout(() => {
    if (warmProcesses.get(token) === entry) expireWarmProcess(token, entry);
  }, delay);
  timer.unref?.();
  return timer;
}

/** A session key as a getter (the run learns its session id after spawn). */
function sessionGetter(key) {
  if (typeof key === 'function') return key;
  return () => (typeof key === 'string' && key ? key : null);
}

/**
 * Registers a warm process from its admission handle (credential-gate.js
 * assertCredentialLinked: credentialId, unit, ownOnly). Returns its unregister
 * function (idempotent).
 * @param {{ userId: number, unit: string, ownOnly?: boolean, credentialId: string,
 *   expiresAt?: number|null, sessionKey?: string|(() => string|null)|null,
 *   expire?: () => void, terminate: (reason: string) => void }} entry `expiresAt`:
 *   the grant bearer's access-token expiry (ms epoch); `expire` closes the process
 *   when idle or after its next result (ADR-248); `sessionKey` the session it serves
 * @returns {() => void}
 */
export function registerWarmCredentialProcess(entry) {
  const token = Symbol('warm-credential-process');
  const record = {
    userId: Number(entry.userId),
    unit: entry.unit,
    ownOnly: entry.ownOnly === true,
    credentialId: String(entry.credentialId),
    expiresAt: Number.isFinite(entry.expiresAt) ? Number(entry.expiresAt) : null,
    sessionKey: sessionGetter(entry.sessionKey ?? null),
    expiring: false,
    timer: null,
    expire: typeof entry.expire === 'function' ? entry.expire : null,
    terminate: entry.terminate,
  };
  warmProcesses.set(token, record);
  record.timer = armExpiryTimer(token, record);
  return () => {
    if (record.timer) clearTimeout(record.timer);
    warmProcesses.delete(token);
  };
}

/** True when the entry's credential no longer matches the one the pure resolve gives now. */
function credentialChanged(entry) {
  const current = resolveCredentialChoice({
    user: entry.userId, unit: entry.unit, sessionId: entry.sessionKey(), ownOnly: entry.ownOnly,
  });
  return current?.credentialId !== entry.credentialId;
}

/** True when the entry serves `sessionId` and its bearer has less than the margin left. */
function expiresBeforeTurn(entry, sessionId) {
  if (entry.expiresAt === null || !sessionId || entry.sessionKey() !== sessionId) return false;
  return entry.expiresAt - Date.now() < effectiveGrantMarginMs();
}

/**
 * At a turn admission (and on every grant change): terminates every warm process
 * (optionally of one member and/or credential unit) whose freshly resolved
 * credential differs from the one it runs on, and asks the process serving the
 * admitted `sessionId` to expire when its grant bearer is below the margin.
 * An own-key-only process is recomputed as its own member. Never throws.
 * @param {{ userId?: number|string|null, unit?: string|null, sessionId?: string|null }} [filter]
 * @returns {number} how many processes were terminated or asked to expire
 */
export function terminateStaleWarmProcesses(filter = {}) {
  const userId = filter.userId === null || filter.userId === undefined ? null : Number(filter.userId);
  let affected = 0;
  for (const [token, entry] of [...warmProcesses]) {
    if (userId !== null && entry.userId !== userId) continue;
    if (filter.unit && entry.unit !== filter.unit) continue;
    if (credentialChanged(entry)) {
      affected += 1;
      endWarmProcess(token, entry, WARM_PRINCIPAL_CHANGED);
    } else if (expiresBeforeTurn(entry, filter.sessionId ?? null) && expireWarmProcess(token, entry)) {
      affected += 1;
    }
  }
  return affected;
}

/**
 * After the KEY of a credential was replaced: its id is unchanged, so no process reads as stale,
 * yet each still holds the old key. Every process on it, whoever runs it, closes when idle or
 * after its next result (never mid-turn, B-117).
 * @param {string} credentialId
 * @returns {number} how many processes were asked to expire
 */
export function expireWarmProcessesOfCredential(credentialId) {
  let affected = 0;
  for (const [token, entry] of [...warmProcesses]) {
    if (entry.credentialId === credentialId && expireWarmProcess(token, entry)) affected += 1;
  }
  return affected;
}

/** Test seam: number of registered warm processes. */
export function countWarmCredentialProcessesForTests() {
  return warmProcesses.size;
}

/** Test seam: forget every registration. */
export function resetWarmCredentialProcessesForTests() {
  for (const entry of warmProcesses.values()) if (entry.timer) clearTimeout(entry.timer);
  warmProcesses.clear();
}
