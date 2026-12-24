/**
 * credential-ref — how a frame, a refusal or a notice names one credential to a member (T-2260):
 * its label, its kind and, when someone else shares it, that member's username. Never a key, and
 * never the account email of someone else's credential (owner answer Q2).
 *
 * The description itself lives with the settings view (named-credentials.view.ts), which registers
 * it here: the spawn path can name a credential without loading the provider modules. With
 * NASSAJ_MULTI_CREDENTIALS off nothing is described.
 *
 * @typedef {Readonly<{ id: string, label: string, kind: 'subscription'|'api_key'|null, ownerUsername: string|null, formerShare?: true }>} CredentialRef
 *   `formerShare`: no longer shared with this member, so `label` is the provider's name only.
 */
import { multiCredentialsEnabled } from './multi-credentials-flag.js';

/** @type {((credentialId: string, viewerId: number) => CredentialRef|null)|null} */
let describe = null;

/** @param {(credentialId: string, viewerId: number) => CredentialRef|null} describer */
export function registerCredentialDescriber(describer) {
  describe = describer;
}

/**
 * The reference of a credential `viewerId` has something to do with, or null. A deleted one keeps
 * its last name. Never throws: a notice without a name is still a notice.
 * @param {string|null|undefined} credentialId
 * @param {number} viewerId
 * @returns {CredentialRef|null}
 */
export function credentialRef(credentialId, viewerId) {
  if (!credentialId || !describe || !multiCredentialsEnabled()) return null;
  try {
    return describe(credentialId, viewerId);
  } catch (error) {
    console.warn('[credential-ref] credential not described', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** `{ [field]: ref }`, or nothing when there is no reference to give. */
export function credentialRefField(field, credentialId, viewerId) {
  const ref = credentialRef(credentialId, viewerId);
  return ref ? { [field]: ref } : {};
}
