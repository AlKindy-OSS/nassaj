// eslint-disable-next-line boundaries/dependencies -- the catalog permit is not in the barrel
import { runAuthorizedProviderCatalog } from '@/modules/execution-permissions/runtime-catalog.js';
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { checkedCodexLoginHome } from '@/services/isolation/credential-extras.js';
import { resolveProviderEnv } from '@/services/isolation/resolve-provider-env.js';

import { ownCodexRefreshTarget, runCodexModelsRefreshProcess, type CodexRefreshTarget } from './codex-models-refresh.js';

/** A login that could not be renewed (revoked, offline) is not tried again before this. */
export const CODEX_LOGIN_RENEWAL_BACKOFF_MS = 10 * 60 * 1000;

export type CodexLoginRenewalDeps = {
  /** A named subscription already admitted by the quota reader. */
  credentialId?: string;
  run?: (target: CodexRefreshTarget) => Promise<void>;
  /** Runs the renewal under the requester's permit; throws without calling it when refused. */
  admit?: (renewal: () => Promise<void>) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
};

/** Expiry (ms) of a Codex access token, or null when it does not state one. */
export function codexTokenExpiresAt(accessToken: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown } | null;
    return typeof payload?.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Builds the renewer of an expired Codex login (B-2251). Codex renews its own login the
 * next time it runs, so an idle member's token stays expired. `codex debug models` is the lightest
 * command that makes the CLI do it; the CLI alone writes auth.json, nassaj never touches the token.
 * `loginOwnerId` is the requester, or a member whose live share the caller checked: as in a shared
 * chat (B-2139), the login is renewed in its owner's own home, never copied. A login that Codex
 * cannot renew stays the owner's to sign in again. One run at a time per home, never throws.
 */
export function createCodexLoginRenewer() {
  const inFlight = new Map<string, Promise<void>>();
  const retryAt = new Map<string, number>();

  return async (loginOwnerId: string | number, requesterId: number | null, principal: unknown, deps: CodexLoginRenewalDeps = {}): Promise<void> => {
    const env = resolveProviderEnv(loginOwnerId, 'codex', process.env);
    const { credentialId } = deps;
    const stillAuthorized = () => {
      const choice = resolveCredentialChoice({ user: requesterId, unit: 'codex', requestedCredentialId: credentialId });
      return choice?.credentialId === credentialId && choice?.kind === 'subscription' && choice.ownerId === Number(loginOwnerId);
    };
    if (credentialId) {
      if (!stillAuthorized()) return;
      env.CODEX_HOME = checkedCodexLoginHome(loginOwnerId, credentialId);
    }
    const target = ownCodexRefreshTarget(loginOwnerId, env);
    if (!target) return;
    if (credentialId) target.stillAuthorized = stillAuthorized;
    const home = target.codexHome;
    const pending = inFlight.get(home);
    if (pending) return pending;
    const now = deps.now ?? Date.now;
    if ((retryAt.get(home) ?? 0) > now()) return;
    const run = deps.run ?? runCodexModelsRefreshProcess;
    const admit = deps.admit ?? ((effect) => runAuthorizedProviderCatalog('codex', requesterId, principal, effect));
    const renewal = admit(() => {
      // Only an admitted run counts: one reader's refused permit must not hold back the others.
      // Set before the run, since exit 0 does not prove the login was renewed.
      if (target.stillAuthorized?.() === false) return Promise.resolve();
      retryAt.set(home, now() + CODEX_LOGIN_RENEWAL_BACKOFF_MS);
      return run(target);
    })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : 'unknown error';
        (deps.log ?? console.warn)(`[codex-login] renewal failed user=${String(loginOwnerId)}: ${detail}`);
      })
      .finally(() => { inFlight.delete(home); });
    inFlight.set(home, renewal);
    return renewal;
  };
}

export const renewCodexLogin = createCodexLoginRenewer();
