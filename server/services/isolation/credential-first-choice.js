/**
 * credential-first-choice — whether a member never had anything to run a unit on (T-2260). Only then
 * may a key they just added become what their new chats run on: a key costs money per use, so in any
 * doubt the member is asked instead.
 */
import fs from 'node:fs';
import path from 'node:path';

// Namespace import on purpose: spawn-path tests mock the database barrel with a partial export set.
import * as database from '../../modules/database/index.js';

import { CLAUDE_SETTINGS_KEYS } from './claude-credential-keys.js';
import { EXTRA_KEY_UNITS, requirementUnitOf } from './credential-extras.js';
import { isVendorSecretProvider, readLinkModeRecordState, readVendorKeyState } from './provider-secrets-store.js';
import { userConfigDir } from './provision-user-dirs.js';

/** The files a first account is read from, and what in each one shows an account was ever linked. */
const ACCOUNT_FILES = Object.freeze({
  claude: [
    { dir: '.claude', name: '.credentials.json', holdsAccount: (data) => Boolean(data.claudeAiOauth) },
    { dir: '.claude', name: 'settings.json', holdsAccount: (data) => CLAUDE_SETTINGS_KEYS.some((key) => Boolean(data.env?.[key])) },
  ],
  codex: [{ dir: '.codex', name: 'auth.json', holdsAccount: (data) => Boolean(data.OPENAI_API_KEY || data.tokens) }],
});

/** Harness ids whose recorded chats spent the unit, besides the harness named like it. */
const OTHER_HARNESSES = Object.freeze({ deepseek: ['dsh'] });

/**
 * True unless the file is certainly not there, or is whole and holds no account. A file being
 * rewritten or that cannot be read may still be the member's account.
 */
function mayHoldAccount(file, holdsAccount) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data === null || typeof data !== 'object' || Array.isArray(data) || holdsAccount(data);
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT';
  }
}

/** True when the member's own first account of `unit` is linked, or may be. */
function primaryMayExist(memberId, unit) {
  const files = ACCOUNT_FILES[unit];
  if (files) {
    return readLinkModeRecordState(memberId, unit).state !== 'absent'
      || files.some(({ dir, name, holdsAccount }) => mayHoldAccount(path.join(userConfigDir(memberId, dir), name), holdsAccount));
  }
  return !isVendorSecretProvider(unit) || readVendorKeyState(memberId, unit).state !== 'absent';
}

/**
 * True when nothing shows the member ever had a credential or a choice for `unit`: no stored
 * default, share, pin, recorded chat or other key, and no first account, linked or in doubt.
 * @param {number} memberId
 * @param {string} unit requirement unit in storage form (`claude`, `codex`, …)
 * @param {string|null} [addedId] the extra credential being linked now
 * @returns {boolean} false after a failed read
 */
export function neverHadCredential(memberId, unit, addedId = null) {
  try {
    const storageUnits = EXTRA_KEY_UNITS.filter((candidate) => requirementUnitOf(candidate) === unit);
    const harnesses = [unit, ...(OTHER_HARNESSES[unit] ?? [])];
    return !database.credentialExtrasDb.hadCredential(memberId, { unit, storageUnits, harnesses, exceptId: addedId })
      && !primaryMayExist(memberId, unit);
  } catch (error) {
    console.warn('[credential-first-choice] could not tell; the member is asked', {
      userId: memberId, unit, error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
