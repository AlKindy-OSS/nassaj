import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { harnessLinkModeService } from '@/modules/providers/services/harness-link-mode.runtime.js';
import {
  isLinkModeHarness,
  type SwitchLinkModeInput,
} from '@/modules/providers/services/harness-link-mode.service.js';
import { userDb } from '@/modules/database/index.js';
import { isMemberActor } from '@/services/isolation/credential-actor.js';
import { credentialChoiceOf, resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { isGrantableKey } from '@/services/isolation/credential-principal.js';
import { multiCredentialsEnabled } from '@/services/isolation/multi-credentials-flag.js';
import type { LLMProvider, ProviderAuthStatus } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { usesCodexDeviceAuth } from '../../../../shared/harness-capabilities.contract.js';

import { describeCredential, implicitPrimary, isLinked, kindOf } from './named-credentials.view.js';

/** The isolation key of a provider id ('antigravity' is stored as 'agy'). */
const isolationKeyOf = (provider: string): string => (provider === 'antigravity' ? 'agy' : provider);

/**
 * ADR-152 A1 §3.9 (qa condition 10): status describes the caller's principal
 * only. On a grant it names the grantor by USERNAME and drops the account email
 * the grantor's tree carries; with no member it carries no email at all.
 */
export function presentGrantedStatus(
  status: ProviderAuthStatus,
  userId: string | number | null | undefined,
  providerName: string,
): ProviderAuthStatus {
  if (!isMemberActor(userId)) return { ...status, email: null, grantedBy: null };
  const { grantedBy } = credentialChoiceOf(userId, isolationKeyOf(providerName));
  if (grantedBy === null || grantedBy === undefined) return { ...status, grantedBy: null };
  const grantorId = Number(grantedBy);
  const username = userDb.getUserById(grantorId)?.username ?? null;
  return { ...status, email: null, grantedBy: username ? { userId: grantorId, username } : null };
}

/**
 * T-2260: with several accounts per provider, `authenticated` speaks for the account a new chat
 * runs on, so the settings card of the member's own first account needs that account's own state.
 */
function accountFields(providerName: string, userId: string | number | null | undefined): Pick<ProviderAuthStatus, 'credential' | 'ownAccount'> {
  const choice = multiCredentialsEnabled() && isGrantableKey(isolationKeyOf(providerName))
    ? resolveCredentialChoice({ user: userId, unit: isolationKeyOf(providerName) }) : null;
  if (!choice) return {};
  const first = implicitPrimary(choice.actorId, choice.unit);
  const linked = isLinked(first);
  const credential = describeCredential(choice.credentialId, choice.actorId);
  return { ownAccount: { linked, kind: linked ? kindOf(first) : null }, ...(credential ? { credential } : {}) };
}

/** Antigravity is subscription-only and OpenCode key-only: neither has a link mode. */
function assertLinkModeHarness(providerName: string): 'claude' | 'codex' {
  if (isLinkModeHarness(providerName)) return providerName;
  throw new AppError(`Provider "${providerName}" has no link-mode choice.`, {
    code: 'LINK_MODE_UNSUPPORTED', statusCode: 400,
  });
}

export const providerAuthService = {
  /**
   * Resolves a provider and returns its installation/authentication status.
   *
   * `userId` is forwarded to the provider so credential-isolating providers
   * report the status of that user's resolved environment, not the operator's.
   */
  async getProviderAuthStatus(
    providerName: string,
    userId?: string | number | null,
  ): Promise<ProviderAuthStatus> {
    const provider = providerRegistry.resolveProvider(providerName);
    const selected = () => usesCodexDeviceAuth(providerName) ? resolveCredentialChoice({ user: userId, unit: 'codex' }) : null;
    const initial = selected();
    const raw = await provider.auth.getStatus(userId);
    const current = selected();
    if (initial?.credentialId !== current?.credentialId || initial?.grantedBy !== current?.grantedBy) {
      throw new AppError('Account selection changed. Retry.', { code: 'CREDENTIAL_SELECTION_CHANGED', statusCode: 409 });
    }
    const status = presentGrantedStatus(initial?.grantedBy ? { ...raw, email: null } : raw, userId, providerName);
    return { ...status, ...accountFields(providerName, userId) };
  },

  /**
   * ADR-200 S4 / M4: the caller's chosen link mode beside the effective one
   * (what the CLI runs on under its own precedence), with drift warnings.
   * Flag off → `{ provider, enabled: false }`.
   */
  async getLinkModeStatus(providerName: string, userId?: string | number | null) {
    return harnessLinkModeService.getStatus(userId ?? null, assertLinkModeHarness(providerName));
  },

  /** ADR-200 S4: the caller's explicit switch between subscription and API key. */
  async switchLinkMode(providerName: string, userId: string | number | null, input: SwitchLinkModeInput) {
    return harnessLinkModeService.switchMode(userId, assertLinkModeHarness(providerName), input);
  },

  /**
   * Returns whether a provider runtime appears installed.
   * Falls back to true if status lookup itself fails so callers preserve the
   * original runtime error instead of replacing it with a status-check failure.
   */
  async isProviderInstalled(providerName: LLMProvider): Promise<boolean> {
    try {
      const { auth } = providerRegistry.resolveProvider(providerName);
      // Prefer an install-only probe (IProviderAuth.isInstalled) when the provider
      // offers one: it reports runtime presence WITHOUT reading or logging
      // credential state. For claude this is the B-190 fix — a userId-less
      // getStatus() falls back to the operator ~/.claude and logs a misleading
      // "credentials check failed" WARN, even though this caller only needs the
      // install boolean and the isolated user's real spawn env is fine. Providers
      // without the probe keep the historical getStatus().installed path.
      if (typeof auth.isInstalled === 'function') {
        return await auth.isInstalled();
      }
      return (await auth.getStatus()).installed;
    } catch {
      return true;
    }
  },
};
