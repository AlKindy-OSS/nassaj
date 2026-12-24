/**
 * credential-quota.service — the quota of each credential a member may use (ADR-273 §3.8).
 *
 * Every reading is read-only, and a credential the member neither owns nor has a live share of is
 * the same 404 as one that does not exist. With NASSAJ_MULTI_CREDENTIALS off nothing here answers.
 */
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { multiCredentialsEnabled } from '@/services/isolation/multi-credentials-flag.js';
import type { ProviderQuotaWindows } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { assertSelectable, selectableRows } from './credential-picker.view.js';
import { providerQuotaService, quotaUnitOf, type ProviderQuotaDeps } from './usage/provider-quota.service.js';

export type CredentialQuotaOption = {
  credentialId: string;
  isOwn: boolean;
  owner: { userId: number; username: string } | null;
  /** The one a new chat runs on. */
  active: boolean;
  quota: ProviderQuotaWindows | null;
  /** Why there is no reading, when there is a known reason. */
  code: string | null;
};

/** The credential id a quota request names, checked; null when it names none or the feature is off. */
export function requestedQuotaCredential(userId: number | null, provider: string, model: string | null, requested: unknown): string | null {
  if (requested === undefined || userId === null || !multiCredentialsEnabled()) return null;
  const unit = quotaUnitOf(provider, model);
  if (typeof requested !== 'string' || unit === null) {
    throw new AppError('No such credential.', { code: 'CREDENTIAL_NOT_FOUND', statusCode: 404 });
  }
  assertSelectable(userId, unit, false, requested);
  return requested;
}

/** Every credential of the provider's unit the member may use, each with its own reading; null when there is nothing to list. */
export async function listCredentialQuotas(
  userId: number, provider: string, read: NonNullable<ProviderQuotaDeps['read']>,
  readAgy?: ProviderQuotaDeps['readAgy'],
): Promise<CredentialQuotaOption[] | null> {
  const unit = multiCredentialsEnabled() ? quotaUnitOf(provider) : null;
  if (unit === null) return null;
  const activeId = resolveCredentialChoice({ user: userId, unit })?.credentialId;
  return Promise.all(selectableRows(userId, unit, false).map(async (row) => ({
    credentialId: row.id, isOwn: row.sharedBy === null, owner: row.sharedBy, active: row.id === activeId,
    ...(await readOne(userId, provider, row.id, read, readAgy)),
  })));
}

async function readOne(
  userId: number, provider: string, credentialId: string, read: NonNullable<ProviderQuotaDeps['read']>,
  readAgy?: ProviderQuotaDeps['readAgy'],
): Promise<Pick<CredentialQuotaOption, 'quota' | 'code'>> {
  try {
    const quota = await providerQuotaService.getWindows(provider, userId, { read, readAgy }, null, credentialId);
    return { quota, code: quota ? null : 'PROVIDER_QUOTA_UNAVAILABLE' };
  } catch (error) {
    // Only the typed "a key has no window here" is an answer; a permission refusal reaches the route.
    if (error instanceof AppError) return { quota: null, code: error.code };
    throw error;
  }
}
