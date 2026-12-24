/**
 * credential-extras — where an EXTRA API key (ADR-273 §2.2, §2.3) lives and which runs it
 * may serve. A leaf: it reads a registry row or a handle that was already decided, and
 * never decides (credential-choice.js does).
 *
 *   - `vendor:anthropic`, `kimi`, `glm`, `deepseek`: AES record `credential:<id>` in the
 *     owner's keys.json; delivered as a spawn-time env value;
 *   - `codex`: `auth.json` of the credential's own home,
 *     `~/.nassaj-users/<owner>/.nassaj-credentials/<id>/codex` (a full CODEX_HOME).
 *
 * S4: an id must match the strict pattern before it becomes a path segment or a record
 * key, and a resolved home must stay under the owner's `.nassaj-credentials/`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Namespace import on purpose: many spawn-path tests mock this module with a partial
// export set; a named import would break them at link time.
import { EXTRA_CREDENTIAL_ID } from './credential-handle-key.js';
import * as secrets from './provider-secrets-store.js';

/**
 * @typedef {{ id: string, ownerUserId: number, unit: string }} ExtraCredentialRef
 */

/** Directory of per-credential homes inside the owner's tree. */
export const CREDENTIAL_HOMES_DIR = '.nassaj-credentials';

/** The credential units an extra API key can belong to, in display order. */
export const EXTRA_KEY_UNITS = Object.freeze(['vendor:anthropic', 'codex', 'kimi', 'glm', 'deepseek']);

/** Credential unit → the requirement unit it serves (§2.2). OpenCode, agy and qwen have none. */
const SERVES = Object.freeze({
  'vendor:anthropic': 'claude', codex: 'codex', kimi: 'kimi', glm: 'glm', deepseek: 'deepseek',
});

/** Units whose extra credential lives in a home of its own (§2.3), not as a record of the key store. */
const OWN_HOME_UNITS = new Set(['codex']);

/** @param {string|null|undefined} unit @returns {boolean} */
export const extraLivesInOwnHome = (unit) => OWN_HOME_UNITS.has(unit ?? '');

/** @param {unknown} id @returns {boolean} */
export function isExtraCredentialId(id) {
  return typeof id === 'string' && EXTRA_CREDENTIAL_ID.test(id);
}

/**
 * The requirement unit (gate, defaults) a credential unit serves; a primary's unit is its own.
 * @param {string} unit
 * @returns {string}
 */
export function requirementUnitOf(unit) {
  return SERVES[unit] ?? unit;
}

/** True when a registry row is an extra key that may serve `requirementUnit`. */
export function extraServes(row, requirementUnit) {
  return !row.isPrimary && !row.removed && row.kind === 'api_key' && isExtraCredentialId(row.id)
    && SERVES[row.unit] === requirementUnit;
}

/**
 * A directory of one member's own tree: the path of `userConfigDir`, without the provisioning
 * module's graph, which this leaf must not pull into every spawn path.
 * @param {number|string} memberId
 * @param {string} sub
 * @returns {string}
 */
export const memberTreeDir = (memberId, sub) => path.join(os.homedir(), '.nassaj-users', String(memberId), sub);

/** The owner's `.nassaj-credentials` directory. */
const credentialHomesRoot = (ownerId) => memberTreeDir(ownerId, CREDENTIAL_HOMES_DIR);

/**
 * The CODEX_HOME of an extra Codex key.
 * @param {number|string} ownerId
 * @param {string} credentialId
 * @returns {string}
 * @throws {TypeError} for an id outside the strict pattern
 */
export function codexCredentialHome(ownerId, credentialId) {
  if (!isExtraCredentialId(credentialId)) throw new TypeError('invalid credential id');
  const root = path.resolve(credentialHomesRoot(ownerId));
  const home = path.resolve(root, credentialId, 'codex');
  if (!home.startsWith(`${root}${path.sep}`)) throw new TypeError('credential home escapes its root');
  return home;
}

/**
 * Every extra Codex home of one member that exists on disk, removed credentials included:
 * their conversations stay readable. Real directories only (never a planted link).
 * @param {number|string} ownerId
 * @returns {Array<{ credentialId: string, home: string }>}
 */
export function listCodexCredentialHomes(ownerId) {
  let names;
  try {
    names = fs.readdirSync(credentialHomesRoot(ownerId));
  } catch {
    return [];
  }
  return names.filter(isExtraCredentialId).sort()
    .map((credentialId) => ({ credentialId, home: codexCredentialHome(ownerId, credentialId) }))
    .filter(({ home }) => fs.lstatSync(home, { throwIfNoEntry: false })?.isDirectory() === true);
}

/**
 * The extra credential whose CODEX_HOME this is, or null. The path is rebuilt from the
 * parsed parts and compared, so a look-alike directory is never accepted.
 * @param {string|null|undefined} home
 * @returns {{ ownerId: number, credentialId: string }|null}
 */
export function extraCredentialOfCodexHome(home) {
  if (typeof home !== 'string') return null;
  const credentialDir = path.dirname(home);
  const credentialId = path.basename(credentialDir);
  const ownerId = Number(path.basename(path.dirname(path.dirname(credentialDir))));
  if (!isExtraCredentialId(credentialId) || !Number.isSafeInteger(ownerId) || ownerId <= 0) return null;
  return codexCredentialHome(ownerId, credentialId) === home ? { ownerId, credentialId } : null;
}

/** The API key in a Codex home's auth.json, or null. */
function codexHomeKey(home) {
  try {
    const key = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'))?.OPENAI_API_KEY;
    return typeof key === 'string' && key.trim() !== '' ? key : null;
  } catch {
    return null;
  }
}

/**
 * The stored key of an extra credential, or null when none is linked. Server-side use
 * only: never returned to a client or logged.
 * @param {ExtraCredentialRef} ref
 * @returns {string|null}
 */
export function extraCredentialKey({ id, ownerUserId, unit }) {
  if (!isExtraCredentialId(id) || !EXTRA_KEY_UNITS.includes(unit)) return null;
  try {
    return extraLivesInOwnHome(unit)
      ? codexHomeKey(codexCredentialHome(ownerUserId, id))
      : secrets.getNamespacedSecret(ownerUserId, 'credential', id);
  } catch {
    return null;
  }
}

/** True when the handle names an extra credential (never a primary). */
export function isExtraHandle(handle) {
  return Boolean(handle) && handle.isPrimary === false;
}

/** The key of the extra credential a handle names, or null. */
export function extraHandleKey(handle) {
  return isExtraHandle(handle)
    ? extraCredentialKey({ id: handle.credentialId, ownerUserId: handle.ownerId, unit: handle.credentialUnit })
    : null;
}

/**
 * Every extra key one member stores, for the redaction set (S11) only.
 * @param {number|string} ownerId
 * @returns {string[]}
 */
export function listExtraCredentialKeys(ownerId) {
  const codexKeys = listCodexCredentialHomes(ownerId).map(({ home }) => codexHomeKey(home));
  return [...secrets.listExtraCredentialSecrets(ownerId), ...codexKeys].filter((key) => key !== null);
}
