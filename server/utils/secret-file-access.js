/**
 * HTTP contract for opening a project secret file (B-1593).
 *
 * Service secrets (the running service's own .env, service database, credential
 * and transcript stores) are always refused by the path guards. An ordinary
 * project dotenv or SQLite file is served only when the request carries an
 * explicit confirmation flag (`confirmSecret=1` in the query for reads,
 * `confirmSecret: true` in the body for saves). Without it the route answers
 * 428 with SECRET_FILE_CONFIRMATION_CODE, the client asks the user and retries
 * with the flag. A confirmed access is audited without its content.
 *
 * B-1825: opening a project secret file is reserved to a platform owner or
 * admin (roleSatisfies(role, 'admin')). An ordinary member gets 403 with
 * SECRET_FILE_ADMIN_ONLY_CODE whether or not the request confirms, so the
 * client never offers a confirmation that cannot succeed. The same holds for
 * renaming, moving, overwriting (upload), saving or deleting (also through its
 * folder, B-2125) a project secret file, and
 * each refusal is audited (SECRET_FILE_DENIED_AUDIT_ACTION, rate-limited, no
 * content). The Git panel's untracked delete answers the same 403 without an
 * audit row.
 *
 * IS_PLATFORM: platform mode disables authentication and every request runs
 * as the first (owner) account (server/middleware/auth.js), so this role gate
 * passes for everyone there. Behaviour is unchanged on purpose; platform mode
 * is guarded separately (assertPlatformAuthBypassSafe).
 */

import path from 'node:path';

/** Error code the client turns into a "this is a secrets file, open it?" prompt. */
export const SECRET_FILE_CONFIRMATION_CODE = 'secret_file_confirmation_required';

/** Error code for a project secret file a non-admin member asked to open (B-1825). */
export const SECRET_FILE_ADMIN_ONLY_CODE = 'secret_file_admin_only';

/** Error code for a secrets-capable file too large to inspect (fail closed). */
export const SECRET_FILE_TOO_LARGE_CODE = 'secret_file_too_large';

/** Audit action for a project secret file refused to a non-admin (B-1825). */
export const SECRET_FILE_DENIED_AUDIT_ACTION = 'project_secret_file_denied';

/** One denial line per user, project, path and access within this window. */
export const SECRET_FILE_DENIED_AUDIT_WINDOW_MS = 60_000;

/** Bound on remembered denial keys; the oldest are dropped first. */
const MAX_DENIAL_KEYS = 1_000;

/** Last audited time per denial key (insertion-ordered for eviction). */
const lastDenialAudit = new Map();

/**
 * True when a denial for `key` should be audited now: the first one in each
 * SECRET_FILE_DENIED_AUDIT_WINDOW_MS window. Bounded memory.
 *
 * @param {string} key
 * @param {number} [now]
 * @returns {boolean}
 */
export function shouldAuditSecretFileDenial(key, now = Date.now()) {
  const last = lastDenialAudit.get(key);
  if (last !== undefined && now - last < SECRET_FILE_DENIED_AUDIT_WINDOW_MS) return false;
  lastDenialAudit.delete(key);
  lastDenialAudit.set(key, now);
  while (lastDenialAudit.size > MAX_DENIAL_KEYS) lastDenialAudit.delete(lastDenialAudit.keys().next().value);
  return true;
}

/** Forgets every remembered denial (tests). */
export function resetSecretFileDenialAudit() {
  lastDenialAudit.clear();
}

/** Audit action for a confirmed secret-file read, download or save. */
export const SECRET_FILE_AUDIT_ACTION = 'project_secret_file_accessed';

/**
 * True only for an explicit confirmation value.
 *
 * @param {unknown} value Query string or JSON body value.
 * @returns {boolean}
 */
export function isSecretFileConfirmed(value) {
  return value === true || value === '1' || value === 'true';
}

/**
 * Answers 428 asking the client to confirm opening a project secret file.
 *
 * @param {import('express').Response} res
 */
export function sendSecretFileConfirmationRequired(res) {
  res.set('Cache-Control', 'no-store');
  return res.status(428).json({
    error: 'This is a secrets file; confirm to open it',
    code: SECRET_FILE_CONFIRMATION_CODE,
  });
}

/**
 * Answers 403: only a platform owner or admin may open this secrets file.
 *
 * @param {import('express').Response} res
 */
export function sendSecretFileAdminOnly(res) {
  res.set('Cache-Control', 'no-store');
  return res.status(403).json({
    error: 'Only an administrator can open this secrets file',
    code: SECRET_FILE_ADMIN_ONLY_CODE,
  });
}

/**
 * Answers 403: the file may hold secrets but is too large to check.
 *
 * @param {import('express').Response} res
 */
export function sendSecretFileTooLarge(res) {
  res.set('Cache-Control', 'no-store');
  return res.status(403).json({
    error: 'This file is too large to check for secrets',
    code: SECRET_FILE_TOO_LARGE_CODE,
  });
}

/**
 * Audit options for a confirmed access: who, which project, the
 * project-relative path and how. Never the content. B-1689 (qa M-2): an access
 * through a session overlay also records `overlay: true`, the session and the
 * overlay id, and `path` is then relative to the overlay root. T-2161: an
 * access under an admin's protected-root unlock records `protectedRoot: true`.
 *
 * @param {{ user?: { id?: unknown }, ip?: string, get?: (name: string) => string | undefined }} req
 * @param {{ userId: number | null, projectId: string, projectRoot: string, absolutePath: string,
 *   access: 'read' | 'download' | 'save' | 'rename' | 'upload' | 'delete',
 *   overlayScope?: { overlay: boolean, sessionId: string|null, overlayId: string|null,
 *     protectedRootUnlocked?: boolean } | null }} details
 */
export function buildSecretFileAuditEntry(req, {
  userId, projectId, projectRoot, absolutePath, access, overlayScope = null,
}) {
  const metadata = { projectId: String(projectId), path: path.relative(projectRoot, absolutePath), access };
  if (overlayScope?.overlay === true) {
    Object.assign(metadata, { overlay: true, sessionId: overlayScope.sessionId, overlayId: overlayScope.overlayId });
  }
  if (overlayScope?.protectedRootUnlocked === true) metadata.protectedRoot = true;
  return {
    userId,
    ipAddress: req.ip ?? null,
    userAgent: req.get?.('user-agent') ?? null,
    metadata,
  };
}
