/**
 * claude-grant-spawn — `claudeGrantBearerEnv` (ADR-248 Decision 6): the ONLY place a
 * grantor's Claude bearer enters a spawn env.
 *
 * Called by the run profile (resolve-claude-run-profile.js) AFTER the engine verdict
 * says the run is official Anthropic (qa r2, B-1920): a vendor- or local-engine
 * profile never receives it, so the B-1541 guard never sees a grantor credential
 * headed to a vendor. `claudeSpawnEnvFor` never adds it either, so the parity
 * engine, hook runners and probes built from that env stay bearer-free.
 *
 * When no bearer can be obtained (Decision 5) the principal is resolved again: the
 * grantor is now marked unavailable, so m1 decides — the grantee's own credential
 * with `selectionLost: grantor_not_linked`, or the gate's refusal.
 */

// Namespace imports on purpose: several run-profile tests mock the providers barrel
// and the gate with a partial export set; named imports would break them at link time.
import * as providers from '../../modules/providers/index.js';

import { AppError } from '../../shared/utils.js';

import { injectExtraClaudeKey } from './claude-credential-env.js';
import { claudeGrantOwnDirEnabled } from './claude-grant-own-dir.js';
import { resolveCredentialChoice } from './credential-choice.js';
import { isExtraHandle } from './credential-extras.js';
import * as gate from './credential-gate.js';
import { resolveProviderEnv } from './resolve-provider-env.js';

/**
 * @typedef {{ principalId: number, grantedBy: number|null, unit?: string, ownOnly?: boolean,
 *   grantBearer?: { source: string, expiresAt: number|null } }} SpawnCredential
 */

/**
 * Adds the grant bearer to `env` (mutated) for a grant-admitted official run.
 * @param {NodeJS.ProcessEnv} env the official-engine spawn env, own CLAUDE_CONFIG_DIR
 * @param {SpawnCredential} credential the gate's admission
 * @param {{ readmit: () => SpawnCredential, refresh?: boolean|'force', actor?: number }} options `readmit`
 *   re-runs the gate; `refresh: false` is copy-only (never refreshes a grantor);
 *   'force' renews regardless of the token's clock (the relaunch after a 401);
 *   `actor` is the grantee, for the F9 precondition line
 * @returns {Promise<SpawnCredential>} the credential the run finally uses
 */
export async function claudeGrantBearerEnv(env, credential, options) {
  if (!claudeGrantOwnDirEnabled() || credential.grantedBy === null) return credential;
  const bearer = await providers.obtainGrantorBearer(credential.grantedBy, { refresh: options.refresh ?? true });
  if (bearer) {
    Object.assign(env, bearer.env);
    if (bearer.source === 'oauth' && options.actor != null) providers.noteGrantF9Precondition(options.actor, credential.grantedBy);
    return { ...credential, grantBearer: { source: bearer.source, expiresAt: bearer.expiresAt } };
  }
  const again = options.readmit();
  if (again.grantedBy !== null) {
    // The grantor turned unavailable and back within this call: refuse rather than
    // run without the bearer the admission promised.
    throw gate.credentialNotLinkedError('claude', { ...again, selectionLost: null });
  }
  return again;
}

/**
 * Delivers the admitted credential to an official Claude run (ADR-273 §3.4):
 *   own primary              nothing is injected;
 *   shared primary           the ADR-248 path above, unchanged (H-R2-1);
 *   extra key (own, shared)  the key, only into the derived dir of this credential.
 * @param {NodeJS.ProcessEnv} env mutated
 * @param {SpawnCredential} credential the gate's admission
 * @param {Parameters<typeof claudeGrantBearerEnv>[2] & { cwd?: string|null }} options `cwd`:
 *   the child's working directory, whose settings files are checked
 * @returns {Promise<SpawnCredential>} the credential the run finally uses
 */
export async function claudeCredentialEnv(env, credential, options) {
  if (!isExtraHandle(credential)) return claudeGrantBearerEnv(env, credential, options);
  await injectExtraClaudeKey(env, credential, { cwd: options.cwd ?? null });
  return credential;
}

export const CLAUDE_GRANT_BACKGROUND_UNSUPPORTED = 'CLAUDE_GRANT_BACKGROUND_UNSUPPORTED';

/**
 * qa r1 H2: a background workflow task runs `claude -p` in a systemd unit whose
 * environment is readable from the unit's properties, so it cannot carry a grantor's
 * bearer. With the switch on it runs on the member's OWN credential only; a member
 * whose Claude spawn would use a grant is refused before any intent is written and
 * before any grant use is recorded. Switch off: nothing changes (grantor tree).
 * ADR-273 M5: the check is on the credential the task stored (its request), so a
 * stored grant is refused the same way. An extra Anthropic key (own or shared) is always
 * env-delivered (ADR-273 §3.5), so it is refused whatever the ADR-248 switch says.
 * @param {unknown} actor the member launching the task
 * @param {{ requestedCredentialId?: string|null }} [options]
 * @throws {AppError} CLAUDE_GRANT_BACKGROUND_UNSUPPORTED (409)
 */
export function assertNoClaudeGrantForBackgroundTask(actor, { requestedCredentialId = null } = {}) {
  if (!isExtraHandle(resolveCredentialChoice({ user: actor, unit: 'claude', requestedCredentialId }))) {
    if (!claudeGrantOwnDirEnabled()) return;
    const admission = gate.assertCredentialLinked({ actor, provider: 'claude', mode: 'agent', requestedCredentialId, storedRequest: true });
    if (admission.grantedBy === null) return;
  }
  throw new AppError('Background tasks run on your own Claude credential. Choose your own credential or link it.', {
    code: CLAUDE_GRANT_BACKGROUND_UNSUPPORTED,
    statusCode: 409,
    details: {
      code: CLAUDE_GRANT_BACKGROUND_UNSUPPORTED,
      provider: 'claude',
      settingsAnchor: 'agents/claude',
      messageAr: 'المهام الخلفية تعمل على اعتمادك الخاص في Claude لا على اعتماد مشترك. اختر اعتمادك أو اربطه ثم أعد المحاولة.',
    },
  });
}

/**
 * qa r1 H2: the model-run env of an official-Anthropic Claude role that has no engine
 * verdict of its own (the turn-supervisor SDK adapter): the gate, the env of the
 * admitted handle (ADR-273 §3.1), then the grant bearer exactly as on a turn. Never
 * refreshes a grantor without the CLI locks (same obtainer).
 * @param {unknown} actor
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {'chat'|'agent'} [mode]
 * @param {{ sessionId?: string|null, credential?: import('./credential-choice.js').CredentialHandle|null }} [options]
 *   the supervised turn's session (its pin), and the handle its entry point admitted
 * @returns {Promise<NodeJS.ProcessEnv>}
 */
export async function resolveClaudeModelRunEnvWithGrant(actor, baseEnv, mode = 'agent', options = {}) {
  const admit = () => gate.assertCredentialLinked({
    actor, provider: 'claude', mode, sessionId: options.sessionId ?? null, credential: options.credential ?? null,
  });
  const admission = admit();
  const env = resolveProviderEnv(actor, 'claude', baseEnv, mode, { credential: admission });
  await claudeCredentialEnv(env, admission, { readmit: admit, actor: Number(actor) });
  return env;
}
