/**
 * NASSAJ_MULTI_CREDENTIALS (ADR-273 §6.3), default OFF.
 *
 * Off: the credential decision reads the legacy grant tables, exactly as before
 * ADR-273. On: it reads the credential registry. The flag reads on only when the
 * boot reconcile proved parity with the legacy tables (§6.1 step 6, fail closed),
 * so a mismatch can never move a member onto another credential.
 */

// Namespace import on purpose: many spawn-path tests mock the database barrel with a
// partial export set; a missing export is then `undefined`, which reads as "off".
import * as database from '../../modules/database/index.js';

const ON_VALUES = new Set(['1', 'true', 'on', 'yes']);

/**
 * True when the multi-credential registry decides which credential a run uses.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function multiCredentialsEnabled(env = process.env) {
  const raw = env?.NASSAJ_MULTI_CREDENTIALS;
  if (typeof raw !== 'string' || !ON_VALUES.has(raw.trim().toLowerCase())) return false;
  try {
    return database.credentialRegistryDb?.parityHolds?.() === true;
  } catch {
    return false;
  }
}

/**
 * ADR-273 M5: the request a background job sends for the credential it stored at
 * creation. The stored id while the flag is on; null (the member's default, as
 * today) while it is off or for a legacy job that stored nothing.
 * @param {unknown} credentialId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function storedCredentialRequest(credentialId, env = process.env) {
  if (typeof credentialId !== 'string' || credentialId.trim() === '') return null;
  return multiCredentialsEnabled(env) ? credentialId.trim() : null;
}
