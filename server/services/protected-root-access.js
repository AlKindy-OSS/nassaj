/**
 * Who may read a protected project root, and for how long (ADR-244, T-2161).
 *
 * B-1373 refuses any project root that is or holds the service home or a
 * secret location. A root that only CONTAINS a secret location (nassaj-core,
 * the real directory behind ~/.claude) may be browsed read-only by a platform
 * owner/admin for ten minutes after a fresh step-up. Every request re-checks:
 *   - the auth kind is an interactive one ('session' or 'device_session'),
 *     never an API key, never platform mode;
 *   - the request carries a device-session binding (the JWT's refresh sid, or
 *     the wallet device session), so a grant never crosses devices;
 *   - the caller is owner/admin NOW (req.user is reloaded per request);
 *   - the root is still unlockable (isUnlockableProtectedRoot);
 *   - an unexpired grant exists for this user, binding and project.
 * Callers honour it only for reads without a sessionId (never overlays), and
 * per-file secret rules still apply inside the root.
 */

import { IS_PLATFORM } from '../constants/config.js';
import { roleSatisfies } from '../middleware/auth.js';
import { isUnlockableProtectedRoot } from '../shared/secret-path-guard.js';

import { protectedRootUnlockStore } from './protected-root-unlock.store.js';

/** Step-up audience of an unlock (step-up-audiences.js). */
export const PROTECTED_ROOT_BROWSE_AUDIENCE = 'protected_root_browse';

/** Auth kinds that may hold or use an unlock. */
const INTERACTIVE_AUTH_KINDS = new Set(['session', 'device_session']);

/** True for a non-empty binding string of sane length. */
function isBindingValue(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

/**
 * Creates the access policy over a grant store.
 *
 * @param {{ store: ReturnType<typeof import('./protected-root-unlock.store.js').createProtectedRootUnlockStore>,
 *   isPlatform?: boolean }} deps
 */
export function createProtectedRootAccess({ store, isPlatform = IS_PLATFORM }) {
  /**
   * The device-session binding of `req`, or null when the request may not
   * hold an unlock (platform mode, an API key or any other auth kind, or no
   * binding at all: fail closed).
   * @param {import('express').Request} req
   * @returns {string|null}
   */
  function bindingOf(req) {
    if (isPlatform) return null;
    const kind = req.user?.authenticationKind;
    if (!INTERACTIVE_AUTH_KINDS.has(kind)) return null;
    const sid = req.tokenSession?.refreshSid;
    if (kind === 'session') return isBindingValue(sid) ? `sid:${sid}` : null;
    const device = req.user?.deviceSessionId;
    return isBindingValue(device) || Number.isSafeInteger(device) ? `device:${device}` : null;
  }

  /**
   * The grant key for `req` on `projectId`, or null when it cannot hold one.
   * @param {import('express').Request} req
   * @param {string} projectId
   * @returns {string|null}
   */
  function grantKey(req, projectId) {
    const binding = bindingOf(req);
    const userId = req.user?.id;
    if (!binding || !Number.isSafeInteger(userId) || typeof projectId !== 'string' || projectId === '') return null;
    return `${userId}:${binding}:${projectId}`;
  }

  /** True when the caller is owner/admin now. */
  function isAdmin(req) {
    return roleSatisfies(req.user?.role, 'admin');
  }

  /**
   * True when `req` may read `projectRoot` of `projectId` under a live unlock.
   * Callers must not consult it for requests that name a sessionId.
   * @param {import('express').Request} req
   * @param {string} projectId
   * @param {string} projectRoot
   * @returns {boolean}
   */
  function isUnlocked(req, projectId, projectRoot) {
    const key = grantKey(req, projectId);
    if (!key || !isAdmin(req) || !isUnlockableProtectedRoot(projectRoot)) return false;
    return store.has(key);
  }

  /**
   * The 403 body for a forbidden root (B-1917 shape). `unlockable` is true only
   * for an owner/admin on an interactive session, a root that may be unlocked,
   * and a read without a sessionId (overlays and writes never unlock).
   * @param {import('express').Request} req
   * @param {string} projectRoot
   * @param {'home'|'secret'} reason
   * @param {{ sessionId?: unknown, write?: boolean }} [request]
   */
  function forbiddenRootBody(req, projectRoot, reason, { sessionId, write = false } = {}) {
    const unlockable = !sessionId && !write && isAdmin(req) && bindingOf(req) !== null
      && isUnlockableProtectedRoot(projectRoot);
    return { error: 'Project root is not allowed', code: 'PROJECT_ROOT_FORBIDDEN', reason, unlockable };
  }

  return { store, bindingOf, grantKey, isAdmin, isUnlocked, forbiddenRootBody };
}

/** The process-wide policy over the process-wide store. */
export const protectedRootAccess = createProtectedRootAccess({ store: protectedRootUnlockStore });

/**
 * Sends `body` as JSON with `Cache-Control: no-store` and without Express's
 * automatic ETag, so a response from an unlocked root is never cached nor
 * answered 304.
 * @param {import('express').Response} res
 * @param {number} status
 * @param {unknown} body
 */
export function sendUncachedJson(res, status, body) {
  res.status(status);
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}
