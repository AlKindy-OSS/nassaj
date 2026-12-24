/** The launch path never loads key writers. Only the supported engine has a writable store. */
import { OPENCODE_GEN2_CREDENTIALS } from './gen2/credentials.js';
import type { OpenCodeAdapter, OpenCodeCredentials } from './opencode-adapter.js';

/** Refuse an unknown adapter before any change to the member's credentials. */
export function openCodeCredentialsFor(adapter: OpenCodeAdapter): OpenCodeCredentials {
  if (adapter.generation !== 2) throw new Error('unsupported OpenCode credential store');
  return OPENCODE_GEN2_CREDENTIALS;
}
