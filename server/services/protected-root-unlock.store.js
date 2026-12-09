/**
 * In-memory grants for read-only browsing of a protected project root
 * (ADR-244, T-2161).
 *
 * A grant is keyed `${userId}:${binding}:${projectId}` (see
 * protected-root-access.js for the binding) and holds only its absolute expiry.
 * It lives PROTECTED_ROOT_UNLOCK_TTL_MS from the step-up that created it and is
 * never extended by use; a new step-up replaces it. Nothing is persisted: a
 * restart drops every grant, which is the safe direction. Single process only,
 * like the step-up challenge and OIDC grant stores.
 */

import { RECENT_AUTH_MAX_AGE_MS } from '../modules/connectors/connector-auth-security.js';

/** Lifetime of one unlock: the same ten-minute recent-auth window as connector step-up. */
export const PROTECTED_ROOT_UNLOCK_TTL_MS = RECENT_AUTH_MAX_AGE_MS;

/** Bound on live grants; expired ones are swept first, then the oldest dropped. */
const MAX_GRANTS = 1_000;

/**
 * Creates a grant store.
 *
 * @param {{ now?: () => number, ttlMs?: number }} [options] clock (ms) and lifetime
 * @returns {{
 *   expiryFromNow: () => number,
 *   set: (key: string, expiresAtMs: number) => void,
 *   has: (key: string) => boolean,
 *   revoke: (key: string) => boolean,
 *   clear: () => void,
 * }}
 */
export function createProtectedRootUnlockStore({ now = Date.now, ttlMs = PROTECTED_ROOT_UNLOCK_TTL_MS } = {}) {
  /** key -> absolute expiry in ms (insertion-ordered for eviction). */
  const grants = new Map();

  function sweep() {
    const current = now();
    for (const [key, expiresAtMs] of grants) if (expiresAtMs <= current) grants.delete(key);
    while (grants.size >= MAX_GRANTS) grants.delete(grants.keys().next().value);
  }

  return {
    /** The expiry a grant created now would carry. */
    expiryFromNow: () => now() + ttlMs,

    /** Stores (or replaces) the grant for `key` until `expiresAtMs`. */
    set(key, expiresAtMs) {
      sweep();
      grants.delete(key);
      grants.set(key, expiresAtMs);
    },

    /** True while `key` holds an unexpired grant; never extends it. */
    has(key) {
      const expiresAtMs = grants.get(key);
      if (expiresAtMs === undefined) return false;
      if (expiresAtMs > now()) return true;
      grants.delete(key);
      return false;
    },

    /** Drops the grant for `key`; true when a live one existed. */
    revoke(key) {
      const live = this.has(key);
      grants.delete(key);
      return live;
    },

    /** Drops every grant (tests). */
    clear() {
      grants.clear();
    },
  };
}

/** The process-wide store the routes use. */
export const protectedRootUnlockStore = createProtectedRootUnlockStore();
