/**
 * credential-grant-use — the `credential_grant_used` audit (T-2159).
 *
 * The first turn a grantee runs on a grantor's credential in a session is
 * recorded once: { provider, ownerUserId, sessionId } — ids only, never turn
 * content. The grantor reads it back as "who used my grant and when"
 * (GET /api/credential-grants/:provider/usage-log). The action is in
 * RETAINED_AUDIT_ACTIONS, so the 90-day prune keeps it like the other
 * credential_grant_* rows.
 *
 * Dedupe: an in-process set (bounded) in front of one indexed audit lookup, so a
 * restart does not record a session twice; a key is kept only after the row
 * is written. Session ids are capped at 128 characters. A turn that opens a NEW conversation
 * has no session id yet and is recorded with `sessionId: null` every time; its
 * next turn (now with an id) is recorded once more. Never throws: auditing must
 * not break a turn.
 *
 * ADR-273 §3.8: a use of a shared EXTRA key also records its `credentialId`; it is counted
 * for that credential only, never for the grantor's primary of the same unit.
 */

// Namespace import on purpose: test files mock the database barrel with a
// partial export set (see credential-principal.js).
import * as database from '../../modules/database/index.js';

const MAX_REMEMBERED = 5000;

/** Longest session id stored; a longer one is cut (ids are UUID-sized; this bounds the row). */
const MAX_SESSION_ID_LENGTH = 128;

/** @type {Set<string>} */
const recorded = new Set();

function remember(key) {
  if (recorded.size >= MAX_REMEMBERED) recorded.delete(recorded.values().next().value);
  recorded.add(key);
}

/**
 * @param {{ granteeUserId: number, ownerUserId: number, unit: string, sessionId: string|null,
 *   credentialId?: string|null }} use `credentialId`: only for an extra key
 */
export function recordCredentialGrantUse({ granteeUserId, ownerUserId, unit, sessionId, credentialId = null }) {
  const session = sessionId === null ? null : String(sessionId).slice(0, MAX_SESSION_ID_LENGTH);
  const key = session === null ? null : `${granteeUserId}:${ownerUserId}:${credentialId ?? unit}:${session}`;
  try {
    const auditLogDb = database.auditLogDb;
    if (!auditLogDb || (key !== null && recorded.has(key))) return;
    if (key !== null && database.credentialGrantsDb?.hasGrantUse?.(granteeUserId, ownerUserId, unit, session, credentialId)) {
      remember(key);
      return;
    }
    // Strict: the key is remembered only once the row exists, so a failed
    // write is retried at the session's next turn (qa T3).
    auditLogDb.recordStrict('credential_grant_used', {
      userId: granteeUserId,
      metadata: { provider: unit, ownerUserId, sessionId: session, ...(credentialId ? { credentialId } : {}) },
    });
    if (key !== null) remember(key);
  } catch (error) {
    console.error('[credential-grant-use] audit failed (non-fatal)', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Test seam: forget the in-process dedupe set. */
export function resetCredentialGrantUseForTests() {
  recorded.clear();
}
