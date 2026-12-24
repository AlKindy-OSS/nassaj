/**
 * claude-grant-bearer.service — obtains the bearer a Claude grant hands the
 * grantee's spawn (ADR-248 Decision 2, Decision 3, Decision 4).
 *
 * The grantee keeps their own CLAUDE_CONFIG_DIR; this returns the ONE env value
 * that carries the grantor's credential (a settings value as stored, or the
 * `/login` access token as CLAUDE_CODE_OAUTH_TOKEN). The refresh token never
 * leaves the grantor's file.
 *
 * A `/login` token with less than the margin (GRANT_TOKEN_MIN_REMAINING, 5 h) left
 * is refreshed first — only through the lock-holding refresher
 * (claude-credential-refresher.ts, the same one the own-credential path uses):
 * any CLI version (ADR-269 G3), both CLI locks, re-read inside them, persist by refresh-token
 * comparison, never drop a rotated token. This is the one exception to the
 * read-only rule for grantor credentials (claude-usage-sources.ts header).
 *
 * Fallback (lock timeout, failed exchange): the current token is
 * copied when it has at least 30 minutes left; otherwise there is no bearer, the
 * grantor is marked unavailable for a short cooldown, and the caller re-resolves
 * the principal (m1: own credential with `selectionLost: grantor_not_linked`).
 */

// Namespace import: tests mock the database barrel with a partial export set.
import * as database from '@/modules/database/index.js';
import {
  refreshClaudeCredential,
  resetRefreshLockReportsForTests,
  type ClaudeTokens,
  type ExchangedTokens,
} from '@/modules/providers/services/claude-credential-refresher.js';
import { exchangeClaudeRefreshToken } from '@/modules/providers/services/claude-oauth-exchange.js';
import {
  probeInstalledClaudeLockProtocol,
  resetRefreshLockProbeForTests,
  type RefreshLockProtocol,
} from '@/modules/providers/services/claude-refresh-lock-capability.js';
import { CLAUDE_OAUTH_TOKEN_ENV } from '@/services/isolation/claude-credential-keys.js';
import {
  bearerRemainingMs,
  granteeHasValidOwnLogin,
  grantorBearerObtainable,
  readGrantorClaudeBearer,
  resetGrantorBearerMarksForTests,
  setGrantorBearerUnavailable,
} from '@/services/isolation/claude-grant-bearer.js';
import {
  GRANT_COPY_FLOOR_MS,
  claudeGrantOwnDirEnabled,
  effectiveGrantMarginMs,
  grantTokenMinRemainingMs,
  noteObservedTokenLifetime,
} from '@/services/isolation/claude-grant-own-dir.js';
import { treeGrantorOf, type CredentialHandle } from '@/services/isolation/credential-choice.js';
import { isExtraHandle } from '@/services/isolation/credential-extras.js';

export type GrantBearer = {
  env: Record<string, string>;
  /** Access-token expiry (ms epoch), null for a settings value. */
  expiresAt: number | null;
  source: 'settings' | 'oauth';
};

type BearerDeps = {
  lockProtocol: () => Promise<RefreshLockProtocol>;
  exchange: (refreshToken: string) => Promise<ExchangedTokens>;
  lockWaitMs: number;
  pollMs: number;
};

const DEFAULT_DEPS: BearerDeps = {
  lockProtocol: probeInstalledClaudeLockProtocol,
  exchange: exchangeClaudeRefreshToken,
  lockWaitMs: 30_000,
  pollMs: 250,
};

let deps: BearerDeps = { ...DEFAULT_DEPS };

type OAuthBearer = { accessToken: string; refreshToken: string | null; expiresAt: number | null; credPath: string };
type RefreshVerdict = { kind: 'tokens'; tokens: ClaudeTokens } | { kind: 'cleared' } | { kind: 'fallback'; reason: string };

/**
 * Warms the lock-protocol probe of the installed CLI at boot, so the first grant
 * refresh does not wait for the CLI file to be read. Never gates anything.
 */
export async function primeGrantBearerLockProbe(): Promise<void> {
  await deps.lockProtocol().catch(() => null);
}

/** Former name, still called by the boot sequence in server/index.js. */
export const primeGrantBearerCliVersion = primeGrantBearerLockProbe;

/** Records a fresh token's lifetime; logs once when it undercuts the margin (B-1920). */
function noteLifetime(tokens: ClaudeTokens): void {
  if (tokens.expiresAt === null) return;
  const lifetime = tokens.expiresAt - Date.now();
  if (noteObservedTokenLifetime(lifetime)) {
    logGrant('claude_grant_lifetime_below_margin', null, { lifetimeMs: lifetime, marginMs: grantTokenMinRemainingMs() });
  }
}

/** Structured, token-free log line. */
function logGrant(code: string, ownerId: number | null, extra: Record<string, unknown> = {}): void {
  console.warn(JSON.stringify({ level: 'warn', scope: 'claude-grant', code, ownerUserId: ownerId, ...extra }));
}

/** Decision 3 steps 1–7 for one grantor, through the shared refresher. */
async function refreshGrantor(ownerId: number, bearer: OAuthBearer): Promise<RefreshVerdict> {
  if (!bearer.refreshToken) return { kind: 'fallback', reason: 'no_refresh_token' };
  try {
    const result = await refreshClaudeCredential(bearer.credPath, bearer, {
      lockProtocol: deps.lockProtocol,
      exchange: deps.exchange,
      auditUserId: ownerId,
      lockWaitMs: deps.lockWaitMs,
      pollMs: deps.pollMs,
    });
    if (result.outcome === 'cleared') return { kind: 'cleared' };
    if (!('credential' in result)) return { kind: 'fallback', reason: result.outcome };
    if (result.outcome === 'refreshed') noteLifetime(result.credential);
    return { kind: 'tokens', tokens: result.credential };
  } catch {
    return { kind: 'fallback', reason: 'exchange_failed' };
  }
}

/** Whether to renew a `/login` token before copying it. */
function wantsRefresh(mode: boolean | 'force', bearer: { expiresAt: number | null }): boolean {
  return mode === 'force' || (mode === true && bearerRemainingMs(bearer) < effectiveGrantMarginMs());
}

/**
 * The bearer env for a grant from `ownerId`, or null when none can be obtained
 * now. `refresh: false` is copy-only (catalog probes never refresh); 'force'
 * renews whatever the clock says (the one relaunch after a 401, Decision 7).
 */
export async function obtainGrantorBearer(
  ownerId: number,
  options: { refresh: boolean | 'force' },
): Promise<GrantBearer | null> {
  const bearer = readGrantorClaudeBearer(ownerId);
  if (!bearer || bearer.source === 'api_key_helper') return null;
  if (bearer.source === 'settings') return { env: { [bearer.name]: bearer.value }, expiresAt: null, source: 'settings' };
  let chosen: { accessToken: string; expiresAt: number | null } = bearer;
  if (wantsRefresh(options.refresh, bearer)) {
    const verdict = await refreshGrantor(ownerId, bearer);
    if (verdict.kind === 'cleared') return unavailable(ownerId, 'grantor_logged_out');
    if (verdict.kind === 'tokens') chosen = verdict.tokens;
    else logGrant('claude_grant_refresh_fallback', ownerId, { reason: verdict.reason });
  }
  if (!chosen.accessToken || bearerRemainingMs(chosen) < GRANT_COPY_FLOOR_MS) {
    // qa r1 M3: a copy-only probe (catalog, model picker) never marks the grantor: the
    // next turn may still refresh the token, and only its own failure decides.
    return options.refresh === false ? null : unavailable(ownerId, 'token_too_short');
  }
  setGrantorBearerUnavailable(ownerId, false);
  return { env: { [CLAUDE_OAUTH_TOKEN_ENV]: chosen.accessToken }, expiresAt: chosen.expiresAt, source: 'oauth' };
}

/** The grantor a member's Claude spawn runs on now (or on `credential`), or null (own, or switch off). */
function activeGrantor(userId: number | string, credential: CredentialHandle | null = null): number | null {
  if (!claudeGrantOwnDirEnabled()) return null;
  if (credential) return isExtraHandle(credential) ? null : credential.grantedBy;
  // A shared extra key is not a grant of the owner's login (ADR-273 §3.4): no bearer, no grantor.
  return treeGrantorOf(userId, 'claude');
}

/**
 * Copy-only bearer env for a member's active Claude grant ({} when none, or the
 * switch is off). For probes that must see the credential a turn would use (the
 * model catalog) but must never refresh a grantor (Decision 6 table). `credential`: the one
 * the picker asks about, instead of the active one (ADR-273 §4).
 */
export async function copyActiveGrantBearerEnv(
  userId: number | string, credential: CredentialHandle | null = null,
): Promise<Record<string, string>> {
  const owner = activeGrantor(userId, credential);
  if (owner === null) return {};
  return (await obtainGrantorBearer(owner, { refresh: false }))?.env ?? {};
}

export type ActiveClaudeGrantStatus = { ownerUserId: number; ownerUsername: string | null; linked: boolean };

/**
 * The member's active Claude grant for the agent settings status (Decision 6:
 * "linked through <owner>"), or null. `linked` is the bearer predicate. Read-only.
 */
export function activeClaudeGrantStatus(userId: number | string): ActiveClaudeGrantStatus | null {
  const owner = activeGrantor(userId);
  if (owner === null) return null;
  let ownerUsername: string | null = null;
  try {
    ownerUsername = database.userDb?.getUserById?.(owner)?.username ?? null;
  } catch {
    ownerUsername = null;
  }
  return { ownerUserId: owner, ownerUsername, linked: grantorBearerObtainable(owner) };
}

/**
 * Decision 9 (F9, accepted by the owner, ADR-245): on a 401 the CLI may switch to the
 * grantee's own unexpired `/login` silently, and Nassaj cannot see it in-band. So the
 * precondition is logged at spawn, ids only. No grantor file is read or written here.
 */
export function noteGrantF9Precondition(granteeId: number, ownerId: number): void {
  if (!granteeHasValidOwnLogin(granteeId)) return;
  console.warn(JSON.stringify({
    level: 'warn', scope: 'claude-grant', code: 'grant_bearer_f9_possible',
    granteeUserId: Number(granteeId), ownerUserId: Number(ownerId),
  }));
}

function unavailable(ownerId: number, reason: string): null {
  setGrantorBearerUnavailable(ownerId, true);
  logGrant('claude_grant_bearer_unavailable', ownerId, { reason });
  return null;
}

/** Test seam: override the lock-protocol probe, the exchange and the lock wait. */
export function setGrantBearerDepsForTests(overrides: Partial<BearerDeps>): void {
  deps = { ...deps, ...overrides };
}

/** Test seam: defaults, no marks, no observed lifetime. */
export function resetGrantBearerStateForTests(): void {
  deps = { ...DEFAULT_DEPS };
  resetGrantorBearerMarksForTests();
  resetRefreshLockProbeForTests();
  resetRefreshLockReportsForTests();
}
