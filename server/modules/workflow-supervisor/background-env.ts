/**
 * The model-run env of a background workflow task (ADR-152 A1 §3.5, ADR-273 M5).
 * Fail closed: a non-member id or a member with no usable credential throws, and
 * the guard maps the throw to DENY. B-1546: api_key link mode with no key is
 * refused. ADR-248 (qa r1 H2): the unit env cannot carry a grant bearer, so a
 * Claude task on a grant is refused while the own-dir switch is on.
 */
// eslint-disable-next-line boundaries/dependencies -- the read-only run gate leaf, not the providers barrel.
import { assertLinkModeRunAllowed } from '@/modules/providers/services/harness-link-mode.scope.js';
import { assertNoClaudeGrantForBackgroundTask } from '@/services/isolation/claude-grant-spawn.js';
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { resolveModelRunEnv } from '@/services/isolation/credential-gate.js';
import { storedCredentialRequest } from '@/services/isolation/multi-credentials-flag.js';

/** What a task stored at creation (ADR-273 M5); a legacy task stored nothing. */
export type StoredTaskCredential = { credentialId?: string | null };

/**
 * Builds the task's env on the credential it stored at creation while the
 * multi-credential flag is on; otherwise (flag off, or a legacy task) on the
 * member's current default, exactly as before M5.
 */
export function resolveBackgroundTaskEnv(
  userId: number,
  provider: 'claude',
  baseEnv: NodeJS.ProcessEnv,
  stored?: StoredTaskCredential,
): NodeJS.ProcessEnv {
  const requestedCredentialId = storedCredentialRequest(stored?.credentialId ?? null);
  // The gate judges the credential the task runs on; with nothing stored that is the default.
  const credential = requestedCredentialId === null
    ? null
    : resolveCredentialChoice({ user: userId, unit: provider, requestedCredentialId });
  assertLinkModeRunAllowed(userId, provider, { credential });
  assertNoClaudeGrantForBackgroundTask(userId, { requestedCredentialId });
  return resolveModelRunEnv(userId, provider, baseEnv, 'agent', { requestedCredentialId, storedRequest: true });
}
