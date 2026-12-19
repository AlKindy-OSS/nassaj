/**
 * ADR-268 §4: the credential store of an installed generation (gen 1: auth.json; gen 2: the
 * vendor CLI, with auth.json as the rollback copy). A sibling of the adapter object so the
 * launch path never loads the key writers.
 */
import { OPENCODE_GEN1_CREDENTIALS } from './gen1/credentials.js';
import { OPENCODE_GEN2_CREDENTIALS } from './gen2/credentials.js';
import type { OpenCodeAdapter, OpenCodeCredentials } from './opencode-adapter.js';

const BY_GENERATION: Readonly<Record<number, OpenCodeCredentials>> = Object.freeze({
  1: OPENCODE_GEN1_CREDENTIALS,
  2: OPENCODE_GEN2_CREDENTIALS,
});

/** The credential store of `adapter`'s generation. */
export function openCodeCredentialsFor(adapter: OpenCodeAdapter): OpenCodeCredentials {
  return BY_GENERATION[adapter.generation] ?? OPENCODE_GEN1_CREDENTIALS;
}
