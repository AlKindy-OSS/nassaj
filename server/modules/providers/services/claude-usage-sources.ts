/**
 * claude-usage-sources — WHICH Claude credentials a member may read the quota
 * of (T-2159), and which one their turns run on.
 *
 *   • own: always an option (it may be unlinked — the read then says unknown);
 *   • grant: one per member who currently grants Claude to the caller and is an
 *     active account. A declined grant is still an option (the caller declined
 *     it only by choosing another); a revoked one, or one from a disabled or
 *     deleted owner, is not.
 *
 * `active` is the credential the caller's next spawn uses, from the same seam
 * as every spawn (resolveCredentialPrincipal). Only the active OWN credential
 * may be refreshed from here; every other option, and every grantor's
 * credential, is read-only for quota and usage reads (claude-usage.service.ts).
 *
 * ONE exception (ADR-248 Decision 4): the spawn-path grant bearer
 * (claude-grant-bearer.service.ts) may refresh a grantor's `/login` file, only
 * through the lock-holding refresher, when the grantee's spawn needs a token with
 * more life than the grantor's current one. Quota reads never do.
 */

// Namespace import on purpose: claude-usage.service is on the claude-sdk import
// graph, whose tests mock the database barrel with a partial export set.
import * as database from '@/modules/database/index.js';
import { credentialChoiceOf, primaryCredentialId, treeGrantorOf } from '@/services/isolation/credential-choice.js';
import { extraServes } from '@/services/isolation/credential-extras.js';
import { multiCredentialsEnabled } from '@/services/isolation/multi-credentials-flag.js';
import { AppError } from '@/shared/utils.js';

export type ClaudeUsageSource =
  | { kind: 'own' }
  | { kind: 'grant'; ownerUserId: number; ownerUsername: string | null }
  /** ADR-273: an extra Anthropic key; it has no subscription window to read. `ownerUserId` null: the caller's. */
  | { kind: 'api_key'; ownerUserId: number | null; ownerUsername: string | null };

export type ClaudeUsageSourcePlan = {
  source: ClaudeUsageSource;
  /** True for the credential the caller's next Claude spawn runs on. */
  active: boolean;
  /** ADR-273 §3.8 (feature on only): the credential this option is. */
  credentialId?: string;
};

export type ClaudeSelectionState = {
  selected: { kind: 'own' } | { kind: 'grant'; ownerUserId: number };
  selectionLost: { ownerUserId: number; reason: string } | null;
};

const usernameOf = (userId: number): string | null => {
  try {
    return database.userDb?.getUserById?.(userId)?.username ?? null;
  } catch {
    return null;
  }
};

/** Owners currently granting Claude to `userId` whose account is active. */
function liveGrantors(userId: number): number[] {
  const rows = database.credentialGrantsDb?.listByGrantee?.(userId) ?? [];
  return rows
    .filter((row) => row.provider === 'claude' && usernameOf(row.ownerUserId) !== null)
    .map((row) => row.ownerUserId);
}

/** The caller's effective Claude choice, and the lost one if it fell back to own. */
export function claudeSelectionState(userId: number): ClaudeSelectionState {
  // An extra key (own or shared) has no subscription window; it is never read as its grantor's.
  const grantor = treeGrantorOf(userId, 'claude');
  const principal = credentialChoiceOf(userId, 'claude') as {
    selectionLost?: { ownerUserId: number; reason: string };
  };
  return {
    selected: grantor === null ? { kind: 'own' } : { kind: 'grant', ownerUserId: Number(grantor) },
    selectionLost: principal.selectionLost ?? null,
  };
}

/** Every option the caller may read, own first, then grantors by grant age. */
export function listClaudeUsageSources(userId: number): ClaudeSelectionState & { sources: ClaudeUsageSourcePlan[] } {
  const state = claudeSelectionState(userId);
  const activeOwner = state.selected.kind === 'grant' ? state.selected.ownerUserId : null;
  const sources: ClaudeUsageSourcePlan[] = [{ source: { kind: 'own' }, active: activeOwner === null }];
  for (const ownerUserId of liveGrantors(userId)) {
    sources.push({
      source: { kind: 'grant', ownerUserId, ownerUsername: usernameOf(ownerUserId) },
      active: ownerUserId === activeOwner,
    });
  }
  return { ...state, sources: multiCredentialsEnabled() ? withCredentialIds(userId, sources) : sources };
}

/** The extra Anthropic keys the caller may use, own first. */
function extraKeySources(userId: number): Array<{ source: ClaudeUsageSource; credentialId: string }> {
  const serves = (row: { id: string; kind: string | null; unit: string; isPrimary: boolean }) => extraServes(row, 'claude');
  const own = database.credentialExtrasDb.listOwned(userId).filter(serves)
    .map((row) => ({ source: { kind: 'api_key' as const, ownerUserId: null, ownerUsername: null }, credentialId: row.id }));
  const shared = database.credentialExtrasDb.listShared(userId).filter((row) => serves(row) && row.declinedAt === null)
    .map((row) => ({ source: { kind: 'api_key' as const, ownerUserId: row.ownerUserId, ownerUsername: usernameOf(row.ownerUserId) }, credentialId: row.id }));
  return [...own, ...shared];
}

/** ADR-273 §3.8: every option by credential id; exactly the one a new chat runs on is active. */
function withCredentialIds(userId: number, sources: ClaudeUsageSourcePlan[]): ClaudeUsageSourcePlan[] {
  const primaries = sources.map(({ source }) => ({
    source, credentialId: primaryCredentialId(source.kind === 'own' ? userId : source.ownerUserId, 'claude'),
  }));
  const choice = credentialChoiceOf(userId, 'claude') as { credentialId?: string };
  return [...primaries, ...extraKeySources(userId)].map((plan) => ({ ...plan, active: plan.credentialId === choice.credentialId }));
}

/** True when the caller's next Claude spawn runs on an extra Anthropic key. */
export function activeClaudeCredentialIsApiKey(userId: number): boolean {
  return multiCredentialsEnabled() && listClaudeUsageSources(userId).sources.some(({ active, source }) => active && source.kind === 'api_key');
}

/** The option of one credential id, or the same 404 for a foreign and an unknown one. */
function usageSourceOf(userId: number, credentialId: unknown): ClaudeUsageSourcePlan {
  const match = listClaudeUsageSources(userId).sources.find((plan) => plan.credentialId === credentialId);
  if (!match) throw new AppError('No such credential.', { code: 'CREDENTIAL_NOT_FOUND', statusCode: 404 });
  return match;
}

/**
 * The one option named by a request: `?source=own` or `?grantor=<id>`, or, with ADR-273 on,
 * `?credential=<id>`. A
 * grantor without a live grant to the caller is a 404 — no way to probe whose
 * quota exists. Returns null when neither parameter is given (the active one).
 */
export function pickClaudeUsageSource(
  userId: number,
  query: { grantor?: unknown; source?: unknown; credential?: unknown },
): ClaudeUsageSourcePlan | null {
  if (query.credential !== undefined && multiCredentialsEnabled()) return usageSourceOf(userId, query.credential);
  const hasGrantor = query.grantor !== undefined;
  const hasSource = query.source !== undefined;
  if (!hasGrantor && !hasSource) return null;
  if ((hasGrantor && hasSource) || (hasSource && query.source !== 'own')) {
    throw new AppError('Name one usage option: source=own or grantor=<id>.', {
      code: 'CLAUDE_USAGE_OPTION_INVALID',
      statusCode: 400,
    });
  }
  const { sources } = listClaudeUsageSources(userId);
  if (hasSource) return sources[0];
  const grantor = Number(query.grantor);
  if (!Number.isInteger(grantor) || grantor <= 0) {
    throw new AppError('Invalid grantor id.', { code: 'CLAUDE_USAGE_OPTION_INVALID', statusCode: 400 });
  }
  const match = sources.find((plan) => plan.source.kind === 'grant' && plan.source.ownerUserId === grantor);
  if (!match) {
    throw new AppError('No credential grant from that member exists for this provider.', {
      code: 'CREDENTIAL_GRANT_NOT_FOUND',
      statusCode: 404,
    });
  }
  return match;
}
