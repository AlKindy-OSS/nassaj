/**
 * harness-link-mode.scope — ADR-200 S4 / B-1546: the light, read-only half of
 * the link-mode production wiring — the flag, the record and inventory readers
 * and the tree-scope resolution. Shared by the full service wiring
 * (harness-link-mode.runtime) and the run gate, so the scope rules exist once
 * and the run gate never pulls the provider registry into a spawn path.
 */

import {
  isUnifiedVendorKeysEnabled,
  readLinkModeRecordState,
} from '@/services/isolation/provider-secrets-store.js';
import { credentialOwnerId, resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { extraHandleLinked, isExtraHandle } from '@/services/isolation/credential-extras.js';

import { readHarnessCredentialInventory, type LinkHarness } from './harness-credential-inventory.js';
import { normalizeLinkModeRecord } from './harness-link-mode.policy.js';
import {
  assertLinkModeRunAllowed as assertRunAllowedWith,
  isLinkModeHarness,
  linkModeKeyMissingError,
  type LinkModeRecordState,
  type LinkModeRunDeps,
  type LinkModeRunOptions,
} from './harness-link-mode.service.js';

type CredentialHandle = NonNullable<ReturnType<typeof resolveCredentialChoice>>;

/**
 * G1 H-1: the tree a member's writer lands in, which owns the link mode, its lock
 * and its grantee count. Every harness is isolated (ADR-152 A1), so it is the
 * caller's own tree; only an anonymous caller maps to the operator tree.
 */
function treeOwner(userId: string | number | null | undefined): string | number | null {
  if (userId === null || userId === undefined || userId === '') return null;
  return userId;
}

/** A run honours credential grants (T-1675): a grantee runs on the grantor's tree. */
function runPrincipal(userId: string | number | null | undefined, harness: LinkHarness): string | number | null | undefined {
  return credentialOwnerId(userId, harness);
}

/**
 * B-1547: the stored record with its read state. A decrypted payload that is
 * not a valid record is `unreadable` too, never "absent".
 */
function readRecordState(userId: string | number | null | undefined, harness: LinkHarness): LinkModeRecordState {
  const read = readLinkModeRecordState(userId, harness);
  if (read.state === 'absent') return { state: 'absent' };
  if (read.state === 'unreadable') return read.store === true ? { state: 'unreadable', store: true } : { state: 'unreadable' };
  const record = normalizeLinkModeRecord(read.record);
  return record ? { state: 'ok', record } : { state: 'unreadable' };
}

/** The read-only link-mode dependencies, production-bound. */
export const linkModeScopeDeps: LinkModeRunDeps = {
  isEnabled: () => isUnifiedVendorKeysEnabled(),
  readInventory: readHarnessCredentialInventory,
  readRecordState,
  treeOwner,
  runPrincipal,
};

/**
 * B-1546: refuses a Claude/Codex spawn whose tree is in `api_key` mode with no
 * key behind it (409 `LINK_MODE_KEY_MISSING`) or whose record is unreadable
 * (409 `LINK_MODE_RECORD_UNREADABLE`, B-1547). Any other provider, and the flag
 * off, pass through untouched. Synchronous and read-only. Pass
 * `honorGrants: false` only for a spawn whose env was built with grants off.
 *
 * ADR-273 M1: the gate reads the SELECTED credential's kind. An extra uses its own key or
 * subscription, so only its own login counts and the owner's link mode says nothing about it. A
 * primary is judged by its owner's link mode, as before. `credential` is the admitted
 * handle; without one the member's current choice is read.
 */
export function assertLinkModeRunAllowed(
  userId: string | number | null | undefined,
  provider: string,
  options: LinkModeRunOptions & { credential?: CredentialHandle | null } = {},
): void {
  if (!isLinkModeHarness(provider)) return;
  const { credential, ...rest } = options;
  const handle = rest.honorGrants === false ? null : credential ?? resolveCredentialChoice({ user: userId, unit: provider });
  if (handle && isExtraHandle(handle)) {
    if (!extraHandleLinked(handle)) throw linkModeKeyMissingError(provider);
    return;
  }
  assertRunAllowedWith(linkModeScopeDeps, userId, provider, credential && handle ? { ...rest, treeOwnerId: handle.ownerId } : rest);
}
