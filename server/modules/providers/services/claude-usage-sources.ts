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
import { resolveCredentialPrincipal } from '@/services/isolation/credential-principal.js';
import { AppError } from '@/shared/utils.js';

export type ClaudeUsageSource =
  | { kind: 'own' }
  | { kind: 'grant'; ownerUserId: number; ownerUsername: string | null };

export type ClaudeUsageSourcePlan = {
  source: ClaudeUsageSource;
  /** True for the credential the caller's next Claude spawn runs on. */
  active: boolean;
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
  const principal = resolveCredentialPrincipal(userId, 'claude') as {
    grantedBy: number | null;
    selectionLost?: { ownerUserId: number; reason: string };
  };
  return {
    selected: principal.grantedBy === null
      ? { kind: 'own' }
      : { kind: 'grant', ownerUserId: Number(principal.grantedBy) },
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
  return { ...state, sources };
}

/**
 * The one option named by a request: `?source=own` or `?grantor=<id>`. A
 * grantor without a live grant to the caller is a 404 — no way to probe whose
 * quota exists. Returns null when neither parameter is given (the active one).
 */
export function pickClaudeUsageSource(
  userId: number,
  query: { grantor?: unknown; source?: unknown },
): ClaudeUsageSourcePlan | null {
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
