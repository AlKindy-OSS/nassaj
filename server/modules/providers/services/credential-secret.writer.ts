/**
 * credential-secret.writer — stores and removes the key of an EXTRA credential (ADR-273 §2.3).
 *
 *   - `vendor:anthropic`, `kimi`, `glm`, `deepseek`: one AES record in the owner's keys.json;
 *   - `codex`: `auth.json` of the credential's own home, plus the ADR-200 ledger entry
 *     `{ harness: 'codex', target: <id> }`, which proves the key is ours when it is removed.
 *
 * Always the owner's own storage: a write never follows a grant (S7, B-1251). Nothing here
 * returns or logs a key.
 */
import fs from 'node:fs';
import path from 'node:path';

import { removeCodexHomeApiKey, writeCodexHomeApiKey } from '@/modules/providers/list/codex/codex-credentials.writer.js';
import { assertNotClaudeSubscriptionToken } from '@/modules/providers/shared/credentials/subscription-token-guard.js';
import {
  checkedCodexLoginHome,
  codexCredentialHome,
  codexSubscriptionTokens,
  extraCredentialKey,
  extraLivesInOwnHome,
} from '@/services/isolation/credential-extras.js';
import { provisionCodexCredentialHome } from '@/services/isolation/provision-user-dirs.js';
import { withProviderSecretsStore } from '@/services/isolation/provider-secrets-store.errors.js';
import {
  PROJECTION_FINGERPRINT_KEY_VERSION,
  deleteNamespacedSecret,
  isUnifiedVendorKeysEnabled,
  projectionFingerprint,
  setNamespacedSecret,
} from '@/services/isolation/provider-secrets-store.js';
import { AppError } from '@/shared/utils.js';

import { findEntry, readLedgerEntries, updateLedger, withEntry, withoutEntry } from './vendor-key-fanout.ledger.js';

/** The extra credential a key belongs to. */
export type ExtraKeyRef = { id: string; ownerUserId: number; unit: string };

/** The vendor ledger that records Codex key projections (ADR-200 §1). */
const CODEX_LEDGER = 'openai';
const MAX_KEY_LENGTH = 1024;

/** True when nassaj can deliver an extra key of this unit now: Codex needs the ADR-200 ledger. */
export const extraKeyDeliverable = (unit: string): boolean => !extraLivesInOwnHome(unit) || isUnifiedVendorKeysEnabled();

/** The key as stored, or a 400 that never echoes it. */
function readApiKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key === '' || key.length > MAX_KEY_LENGTH || /[\s\p{Cc}\p{Cf}]/u.test(key)) {
    throw new AppError('Enter a valid API key: no spaces, at most 1024 characters.', { code: 'INVALID_API_KEY', statusCode: 400 });
  }
  assertNotClaudeSubscriptionToken(key, 'an extra API key');
  return key;
}

const ledgerPair = (id: string) => ({ harness: 'codex' as const, target: id });

/** Records the key before it is written, so a crash in between leaves an entry, never an unowned key. */
async function storeCodexKey({ id, ownerUserId }: ExtraKeyRef, apiKey: string): Promise<void> {
  const home = provisionCodexCredentialHome(ownerUserId, codexCredentialHome(ownerUserId, id));
  const entry = {
    ...ledgerPair(id), fingerprint: projectionFingerprint(apiKey), keyVersion: PROJECTION_FINGERPRINT_KEY_VERSION,
    state: 'synced' as const, origin: 'fanout' as const, updatedAt: new Date().toISOString(),
  };
  const previous = findEntry(readLedgerEntries(ownerUserId, CODEX_LEDGER), ledgerPair(id));
  updateLedger(ownerUserId, CODEX_LEDGER, (entries) => withEntry(entries, entry));
  try {
    await writeCodexHomeApiKey(home, apiKey);
  } catch (error) {
    updateLedger(ownerUserId, CODEX_LEDGER, (entries) =>
      (previous ? withEntry(entries, previous) : withoutEntry(entries, ledgerPair(id))));
    throw error;
  }
}

/**
 * Removes the key only where its fingerprint matches the ledger entry. A LOST entry proves
 * nothing either way, so the owner may confirm; a key that contradicts its entry stays refused.
 */
async function removeCodexKey({ id, ownerUserId }: ExtraKeyRef, confirmed: boolean): Promise<void> {
  const entry = findEntry(readLedgerEntries(ownerUserId, CODEX_LEDGER), ledgerPair(id));
  const removed = await removeCodexHomeApiKey(codexCredentialHome(ownerUserId, id), (key) =>
    (entry === undefined ? confirmed : projectionFingerprint(key, entry.keyVersion) === entry.fingerprint));
  if (!removed) {
    throw new AppError('This credential holds a key that was changed outside this app; it was left as found.', {
      code: 'CREDENTIAL_KEY_CHANGED_OUTSIDE', statusCode: 409, details: { confirmable: entry === undefined },
    });
  }
  // With unified keys off the ledger is read-only: the entry stays, and its id is never reused.
  if (entry && isUnifiedVendorKeysEnabled()) updateLedger(ownerUserId, CODEX_LEDGER, (entries) => withoutEntry(entries, ledgerPair(id)));
}

/**
 * Stores (or replaces) the key of an extra credential.
 * @throws {AppError} 400 for a malformed key, 409 when the unit's delivery path is off
 */
export async function setExtraCredentialKey(ref: ExtraKeyRef, apiKey: unknown): Promise<void> {
  const key = readApiKey(apiKey);
  if (extraLivesInOwnHome(ref.unit)) await storeCodexKey(ref, key);
  else withProviderSecretsStore(() => setNamespacedSecret(ref.ownerUserId, 'credential', ref.id, key));
}

/**
 * Removes the key of an extra credential.
 * @param confirmed the owner agreed to remove a Codex key whose ledger entry is lost
 * @returns {Promise<boolean>} true when one was stored
 */
export async function removeExtraCredentialKey(ref: ExtraKeyRef, confirmed = false): Promise<boolean> {
  const linked = extraCredentialKey(ref) !== null;
  if (extraLivesInOwnHome(ref.unit)) await removeCodexKey(ref, confirmed);
  else withProviderSecretsStore(() => deleteNamespacedSecret(ref.ownerUserId, 'credential', ref.id));
  return linked;
}

/** At most one attempt per credential may publish, even if an older PTY exits later. */
const pendingLogins = new Map<string, string>();

/**
 * Device login writes to an empty private home. Publish only its auth file,
 * atomically and only after another ownership check, preserving chat history.
 */
export function stageCodexSubscription(ref: ExtraKeyRef, stillOwned: () => boolean) {
  const target = provisionCodexCredentialHome(ref.ownerUserId, checkedCodexLoginHome(ref.ownerUserId, ref.id));
  const home = fs.mkdtempSync(path.join(path.dirname(target), '.device-login-'));
  pendingLogins.set(ref.id, home);
  return {
    home,
    finish(success: boolean): boolean {
      try {
        if (!success || pendingLogins.get(ref.id) !== home || !stillOwned()) return false;
        if (checkedCodexLoginHome(ref.ownerUserId, ref.id) !== target || !fs.lstatSync(home).isDirectory()) return false;
        if (!codexSubscriptionTokens(home)) return false;
        const file = path.join(home, 'auth.json');
        fs.chmodSync(file, 0o600);
        fs.renameSync(file, path.join(target, 'auth.json'));
        return true;
      } finally {
        if (pendingLogins.get(ref.id) === home) pendingLogins.delete(ref.id);
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
  };
}

/** Remove only the selected extra login; leave its session files and the primary alone. */
export function removeCodexSubscription(ref: ExtraKeyRef): boolean {
  try {
    const file = path.join(checkedCodexLoginHome(ref.ownerUserId, ref.id), 'auth.json');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    throw new AppError('Cannot safely remove this login.', { code: 'CREDENTIAL_UNLINK_FAILED', statusCode: 409 });
  }
}
