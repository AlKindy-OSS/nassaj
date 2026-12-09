/**
 * claude-oauth-exchange — the one refresh-token exchange with Anthropic and the
 * installed Claude CLI version, shared by the own-credential refresher
 * (claude-usage.service.ts, B-1915) and the grant bearer (ADR-248 Decision 3).
 * Neither function persists anything: the lock-holding refresher
 * (claude-credential-refresher.ts) owns every write.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { ExchangedTokens } from '@/modules/providers/services/claude-credential-refresher.js';
import { resolveHarnessBinary } from '@/shared/harness-binaries.js';
import { AppError, readObjectRecord, readOptionalString } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

/**
 * OAuth token-refresh endpoint and public client id used by Claude Code. These are
 * the fixed, non-secret values the official CLI uses.
 */
const ANTHROPIC_OAUTH_TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
const CLAUDE_CODE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

const UPSTREAM_TIMEOUT_MS = 12_000;
const CLAUDE_USAGE_UNAVAILABLE = 'CLAUDE_USAGE_UNAVAILABLE';
/** Never 401 (B-1043): a provider credential state is a dependency failure. */
const PROVIDER_CREDENTIAL_STATUS = 424;
const VERSION_TTL_MS = 600_000;

/** A transient upstream fault (502): the member stays linked; no token or body in the message. */
const upstreamFault = (message: string) => new AppError(message, { code: CLAUDE_USAGE_UNAVAILABLE, statusCode: 502 });

/**
 * One refresh-token exchange. Unreachable, a redirect or a malformed body is
 * transient (502); a refusal is a credential state (424). B-1926: a redirect is
 * never followed, so the refresh token only ever reaches the fixed endpoint.
 * The tokens are never logged.
 */
export async function exchangeClaudeRefreshToken(refreshToken: string): Promise<ExchangedTokens> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(ANTHROPIC_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLAUDE_CODE_OAUTH_CLIENT_ID }),
      signal: controller.signal,
      redirect: 'manual',
    });
  } catch {
    throw upstreamFault('Claude OAuth refresh request failed.');
  } finally {
    clearTimeout(timer);
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw upstreamFault('Claude OAuth refresh endpoint redirected; not followed.');
  }
  if (!response.ok) {
    throw new AppError('Claude OAuth refresh was rejected.', {
      code: CLAUDE_USAGE_UNAVAILABLE,
      statusCode: PROVIDER_CREDENTIAL_STATUS,
    });
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw upstreamFault('Claude OAuth refresh returned a malformed response.');
  }
  return parseExchangedTokens(readObjectRecord(body), refreshToken);
}

/**
 * The tokens an exchange returned. B-578: the refresh token's own expiry is
 * recomputed from the response when sent (as the CLI does), else left as is.
 */
export function parseExchangedTokens(record: Record<string, unknown> | null, sentRefreshToken: string): ExchangedTokens {
  const accessToken = readOptionalString(record?.access_token);
  if (!accessToken) {
    throw new AppError('Claude OAuth refresh returned no access token.', {
      code: CLAUDE_USAGE_UNAVAILABLE,
      statusCode: PROVIDER_CREDENTIAL_STATUS,
    });
  }
  const seconds = (value: unknown) => (typeof value === 'number' && value > 0 ? value : null);
  const expiresIn = seconds(record?.expires_in);
  const refreshExpiresIn = seconds(record?.refresh_token_expires_in);
  return {
    accessToken,
    refreshToken: readOptionalString(record?.refresh_token) ?? sentRefreshToken,
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : null,
    refreshTokenExpiresAt: refreshExpiresIn ? Date.now() + refreshExpiresIn * 1000 : null,
  };
}

let installed: { value: Promise<string | null>; readAt: number } | null = null;

/**
 * The installed Claude CLI version for the refresh-lock proof (B-1915), or null
 * when it cannot be read — never a fallback that would pass for a real version.
 * Re-read every 10 minutes so a harness update is noticed.
 */
export function installedClaudeCliVersion(): Promise<string | null> {
  if (!installed || Date.now() - installed.readAt > VERSION_TTL_MS) {
    const value = execFileAsync(resolveHarnessBinary('claude'), ['--version'], { timeout: 5000 })
      .then(({ stdout }) => stdout.match(/(\d+\.\d+\.\d+)/)?.[1] ?? null, () => null);
    installed = { value, readAt: Date.now() };
  }
  return installed.value;
}
