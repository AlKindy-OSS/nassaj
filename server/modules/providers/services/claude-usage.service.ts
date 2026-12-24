import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  activeClaudeCredentialIsApiKey,
  claudeSelectionState,
  listClaudeUsageSources,
  type ClaudeSelectionState,
  type ClaudeUsageSource,
  type ClaudeUsageSourcePlan,
} from '@/modules/providers/services/claude-usage-sources.js';
import { refreshClaudeCredential } from '@/modules/providers/services/claude-credential-refresher.js';
import { exchangeClaudeRefreshToken } from '@/modules/providers/services/claude-oauth-exchange.js';
import { probeInstalledClaudeLockProtocol, type RefreshLockProtocol } from '@/modules/providers/services/claude-refresh-lock-capability.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';
import { resolveProviderEnv } from '@/services/isolation/resolve-provider-env.js';
import { resolvedKnob } from '@/services/isolation/resolved-knob.js';
import { resolveHarnessBinary } from '@/shared/harness-binaries.js';
import type {
  ClaudeExtraUsage,
  ClaudeUsageSummary,
  ClaudeUsageWindow,
} from '@/shared/types.js';
import {
  AppError,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

/**
 * Upstream Anthropic usage endpoint. Called from the backend ONLY so the OAuth
 * access token is never exposed to the browser.
 */
const ANTHROPIC_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

const ANTHROPIC_BETA_HEADER = 'oauth-2025-04-20';

/**
 * Aggressive upstream rate limiting forces us to cache. 180s is the documented
 * floor. The cache is keyed per resolved credentials path so an isolated user
 * sees THEIR subscription usage while users sharing the operator credential
 * still share one cache slot (and one upstream call).
 */
const CACHE_TTL_MS = 180_000;

/**
 * Network timeout for the upstream call. Short enough to fail fast and serve a
 * stale copy rather than hang the request.
 */
const UPSTREAM_TIMEOUT_MS = 12_000;

/** Fallback CLI version when `claude --version` cannot be read. */
const FALLBACK_CLI_VERSION = '2.1.150';

const CLAUDE_USAGE_UNAVAILABLE = 'CLAUDE_USAGE_UNAVAILABLE';
// HTTP status for "this member's Claude credential is missing/expired/refused".
// NEVER 401 (B-1043 / T-1699): the client treats a 401 carrying a nassaj JWT as
// a nassaj session rejection and signs the member out. A provider credential
// state is a dependency failure of the usage read, not an identity failure —
// 424 Failed Dependency keeps the member signed in and lets the usage UI show
// its "link Claude" state from the `code` field.
const PROVIDER_CREDENTIAL_STATUS = 424;

/**
 * How long a live link verdict is trusted. Keyed by a fingerprint of the access
 * token, so a re-login (new token) is re-checked at once, never served stale.
 */
const LINK_VERDICT_TTL_MS = 60_000;

/**
 * Whether Anthropic still accepts the stored subscription login:
 *   - 'valid'    the usage call succeeded (after at most one refresh);
 *   - 'rejected' the token was refused and the refresh token was refused too;
 *   - 'unknown'  no credential to test, or a transient failure (rate limit,
 *                network) — callers keep their on-disk verdict.
 */
export type ClaudeLinkVerdict = 'valid' | 'rejected' | 'unknown';

type LinkVerdictEntry = {
  fingerprint: string;
  verdict: ClaudeLinkVerdict;
  expiresAt: number;
};

type CacheEntry = {
  summary: ClaudeUsageSummary;
  expiresAt: number;
  /** sha256 of the access token the summary was read with (read-only path). */
  fingerprint?: string;
};

/** fresh: read now or within the cache TTL; stale: an older cached read; unknown: none. */
export type ClaudeUsageAvailability = 'fresh' | 'stale' | 'unknown';

/**
 * Why an option has no fresh read (T-2159). CLAUDE_NOT_LINKED: no credential;
 * CLAUDE_TOKEN_EXPIRED: a read-only token past its expiry (never refreshed for
 * a grantor or an inactive option); CLAUDE_TOKEN_REJECTED: Anthropic refused
 * it; CLAUDE_USAGE_UNAVAILABLE: transient (rate limit, network, upstream);
 * CLAUDE_API_KEY_NO_USAGE: an API key, which has no subscription window (ADR-273).
 */
export type ClaudeUsageOptionCode =
  | 'CLAUDE_NOT_LINKED'
  | 'CLAUDE_TOKEN_EXPIRED'
  | 'CLAUDE_TOKEN_REJECTED'
  | 'CLAUDE_USAGE_UNAVAILABLE'
  | 'CLAUDE_API_KEY_NO_USAGE';

/** One credential's quota as the multi-grantor UI renders it (T-2159). */
export type ClaudeUsageOption = {
  source: ClaudeUsageSource;
  active: boolean;
  availability: ClaudeUsageAvailability;
  usage: ClaudeUsageSummary | null;
  code: ClaudeUsageOptionCode | null;
  /** ADR-273 §3.8 (feature on only). */
  credentialId?: string;
};

type OptionRead = Pick<ClaudeUsageOption, 'availability' | 'usage' | 'code'>;

type RunEffect = <T>(effect: () => Promise<T>) => Promise<T>;

/** What the own-credential refresher needs from its surroundings (test seam). */
type RefreshDeps = { lockProtocol: () => Promise<RefreshLockProtocol>; lockWaitMs: number };

const fingerprintOf = (token: string): string => createHash('sha256').update(token).digest('hex');

type OAuthCredential = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  subscriptionType: string | null;
  rateLimitTier: string | null;
};

/**
 * Resolves a Claude usage summary from Anthropic with an in-memory cache keyed
 * per resolved credentials path, fresh-on-every-request credential reads, and
 * transparent OAuth refresh on 401.
 *
 * Credential isolation (ADR-014): the credentials path is resolved through
 * resolveProviderEnv for the REQUESTING user, so an isolated user's usage is
 * fetched with their own OAuth token (their subscription), never the
 * operator's. When claude is policy-shared, every user resolves to the same
 * operator path and shares one cache slot — identical to the old behavior.
 */
class ClaudeUsageService {
  private cache = new Map<string, CacheEntry>();

  private cliVersionPromise: Promise<string> | null = null;

  /** In-flight fetch dedupe (per credentials path) so concurrent requests share one upstream call. */
  private inFlight = new Map<string, Promise<ClaudeUsageSummary>>();

  private linkVerdicts = new Map<string, LinkVerdictEntry>();

  /** Read-only in-flight reads (grantor or inactive option), per credentials path. */
  private readOnlyInFlight = new Map<string, Promise<OptionRead>>();

  /** Read-only failures, cached like successes so a refused token is not re-sent for 180s. */
  private readOnlyMisses = new Map<string, { fingerprint: string; code: ClaudeUsageOptionCode; expiresAt: number }>();

  /** Test seam: forget every cached read, miss and verdict. */
  resetForTests(): void {
    this.cache.clear();
    this.inFlight.clear();
    this.readOnlyInFlight.clear();
    this.readOnlyMisses.clear();
    this.linkVerdicts.clear();
  }

  /**
   * Asks Anthropic whether the user's stored subscription login still works.
   *
   * The credentials file can look like a full link — access + refresh token,
   * future timestamps, profile scope — while Anthropic refuses it (revoked,
   * rotated by another client, or overwritten by a fixture). The file-shape
   * check alone then reports "connected" while every turn fails with
   * "Not logged in". This probe settles it on the wire, reusing the usage
   * call (and its single refresh on 401) so it adds no new upstream contract.
   */
  async verifyLink(userId: string | number | null = null): Promise<ClaudeLinkVerdict> {
    const { credPath, readOnly } = this.activeCredentials(userId);
    let credential: OAuthCredential;
    try {
      credential = await this.readCredential(credPath);
    } catch {
      return 'unknown';
    }

    // qa M3: an expired grantor token is never sent (read-only: nothing may refresh it).
    if (readOnly && credential.expiresAt !== null && credential.expiresAt <= Date.now()) return 'unknown';

    const fingerprint = createHash('sha256').update(credential.accessToken).digest('hex');
    const known = this.linkVerdicts.get(credPath);
    if (known && known.fingerprint === fingerprint && known.expiresAt > Date.now()) {
      return known.verdict;
    }

    const verdict = await this.probeLink(credPath, credential, readOnly);
    if (verdict !== 'unknown') {
      this.linkVerdicts.set(credPath, { fingerprint, verdict, expiresAt: Date.now() + LINK_VERDICT_TTL_MS });
    }
    return verdict;
  }

  /** One live usage call; a success also refreshes the usage cache. */
  private async probeLink(credPath: string, credential: OAuthCredential, readOnly = false): Promise<ClaudeLinkVerdict> {
    try {
      // A grantor's credential is never refreshed from here (T-2159): read-only.
      const raw = await this.fetchUsage(credPath, credential, !readOnly);
      const summary = this.normalize(raw, credential, false);
      this.cache.set(credPath, { summary, expiresAt: Date.now() + CACHE_TTL_MS });
      return 'valid';
    } catch (error) {
      return error instanceof AppError && error.statusCode === PROVIDER_CREDENTIAL_STATUS
        ? 'rejected'
        : 'unknown';
    }
  }

  /**
   * Returns the Claude usage summary for the given user, serving a fresh cache
   * hit when available and falling back to a stale copy on transient upstream
   * failures.
   *
   * Throws an AppError with code CLAUDE_USAGE_UNAVAILABLE when no data can be
   * produced (missing/expired credential that cannot be refreshed, and no cache).
   *
   * T-2159: this is the ACTIVE credential's quota (the one the member's next
   * spawn runs on), tagged with `source`. A grantor's credential is read
   * read-only; only the member's own is ever refreshed.
   */
  async getUsage(
    userId: string | number | null = null,
    runEffect?: RunEffect,
  ): Promise<ClaudeUsageSummary & { source: ClaudeUsageSource }> {
    if (userId !== null && activeClaudeCredentialIsApiKey(Number(userId))) {
      throw new AppError('An API key has no subscription usage window.', { code: 'CLAUDE_API_KEY_NO_USAGE', statusCode: 404 });
    }
    const selected = userId === null ? { kind: 'own' } as const : claudeSelectionState(Number(userId)).selected;
    const usage = selected.kind === 'own'
      ? await this.getOwnUsage(this.ownCredentialsPath(userId), runEffect)
      : (await this.readOnlyUsage(this.grantorCredentialsPath(selected.ownerUserId), runEffect)).usage;

    // The member may have switched accounts or lost a grant during the read.
    // Only return the reading if its original owner is still the active source.
    if (selected.kind === 'own') {
      if (usage && (userId === null || claudeSelectionState(Number(userId)).selected.kind === 'own')) {
        return { ...usage, source: selected };
      }
    } else {
      const active = listClaudeUsageSources(Number(userId)).sources.find(option => option.active)?.source;
      if (usage && active?.kind === 'grant' && active.ownerUserId === selected.ownerUserId) {
        return { ...usage, source: active };
      }
    }
    throw new AppError('Claude usage of the active credential is currently unknown.', {
      code: CLAUDE_USAGE_UNAVAILABLE,
      statusCode: PROVIDER_CREDENTIAL_STATUS,
    });
  }

  /**
   * T-2159: every Claude credential the member may read — own and each live
   * grantor — with the active one marked. One upstream call per credential
   * source at most every 180s; concurrent callers share it.
   */
  async getOptions(userId: number, runEffect?: RunEffect): Promise<ClaudeSelectionState & { options: ClaudeUsageOption[] }> {
    const { sources } = listClaudeUsageSources(userId);
    const options = await Promise.all(sources.map((plan) => this.getOption(userId, plan, runEffect)));
    // A grant may be withdrawn while another source is still being read.
    const { sources: live, ...state } = listClaudeUsageSources(userId);
    const keyOf = ({ source, credentialId }: Pick<ClaudeUsageSourcePlan, 'source' | 'credentialId'>) =>
      credentialId ?? (source.kind === 'own' ? null : source.ownerUserId);
    const active = new Map(live.map((plan) => [keyOf(plan), plan.active]));
    return { ...state, options: options.flatMap(option => {
      const selected = active.get(keyOf(option));
      return selected === undefined ? [] : [{ ...option, active: selected }];
    }) };
  }

  /**
   * One option's quota. Only the ACTIVE OWN credential may be refreshed (it is
   * the caller's own tree); a grantor's credential or an inactive option is
   * read strictly read-only — never refreshed, never written.
   */
  async getOption(userId: number, plan: ClaudeUsageSourcePlan, runEffect?: RunEffect): Promise<ClaudeUsageOption> {
    const { source, active } = plan;
    if (source.kind === 'api_key') {
      return { ...plan, availability: 'unknown', usage: null, code: 'CLAUDE_API_KEY_NO_USAGE' };
    }
    if (source.kind === 'grant') {
      return { ...plan, ...(await this.readOnlyUsage(this.grantorCredentialsPath(source.ownerUserId), runEffect)) };
    }
    const credPath = this.ownCredentialsPath(userId);
    if (!active) return { ...plan, ...(await this.readOnlyUsage(credPath, runEffect)) };
    return { ...plan, ...(await this.ownOptionRead(credPath, runEffect)) };
  }

  /** The active own credential, through the refreshing path, as an option read. */
  private async ownOptionRead(credPath: string, runEffect?: RunEffect): Promise<OptionRead> {
    try {
      await this.readCredential(credPath);
    } catch {
      return { availability: 'unknown', usage: null, code: 'CLAUDE_NOT_LINKED' };
    }
    try {
      const usage = await this.getOwnUsage(credPath, runEffect);
      return { availability: usage.stale ? 'stale' : 'fresh', usage, code: null };
    } catch (error) {
      const rejected = error instanceof AppError && error.statusCode === PROVIDER_CREDENTIAL_STATUS;
      return { availability: 'unknown', usage: null, code: rejected ? 'CLAUDE_TOKEN_REJECTED' : CLAUDE_USAGE_UNAVAILABLE };
    }
  }

  /**
   * Read-only quota read (T-2159): reads the credentials file, never refreshes
   * the token and never writes anywhere on disk. An expired token is not sent;
   * a failure answers the last cached read marked stale, else unknown. Results
   * and failures are cached 180s per credentials path (keyed by the token, so a
   * re-login is read at once) and concurrent reads share one upstream call.
   */
  private async readOnlyUsage(credPath: string, runEffect?: RunEffect): Promise<OptionRead> {
    let credential: OAuthCredential;
    try {
      credential = await this.readCredential(credPath);
    } catch {
      return this.staleOrUnknown(credPath, 'CLAUDE_NOT_LINKED');
    }
    const fingerprint = fingerprintOf(credential.accessToken);
    const cached = this.cache.get(credPath);
    if (cached && cached.expiresAt > Date.now() && (!cached.fingerprint || cached.fingerprint === fingerprint)) {
      return { availability: cached.summary.stale ? 'stale' : 'fresh', usage: cached.summary, code: null };
    }
    const miss = this.readOnlyMisses.get(credPath);
    if (miss && miss.fingerprint === fingerprint && miss.expiresAt > Date.now()) {
      return this.staleOrUnknown(credPath, miss.code);
    }
    if (credential.expiresAt !== null && credential.expiresAt <= Date.now()) {
      return this.readOnlyMiss(credPath, fingerprint, 'CLAUDE_TOKEN_EXPIRED');
    }
    const pending = this.readOnlyInFlight.get(credPath);
    if (pending) return pending;
    const live = () => this.fetchReadOnly(credPath, credential, fingerprint);
    const run = (runEffect ? runEffect(live) : live()).finally(() => { this.readOnlyInFlight.delete(credPath); });
    this.readOnlyInFlight.set(credPath, run);
    return run;
  }

  /** The upstream half of readOnlyUsage: one call, no refresh on 401. */
  private async fetchReadOnly(credPath: string, credential: OAuthCredential, fingerprint: string): Promise<OptionRead> {
    try {
      const raw = await this.fetchUsage(credPath, credential, false);
      const usage = this.normalize(raw, credential, false);
      this.cache.set(credPath, { summary: usage, expiresAt: Date.now() + CACHE_TTL_MS, fingerprint });
      this.readOnlyMisses.delete(credPath);
      return { availability: 'fresh', usage, code: null };
    } catch (error) {
      const rejected = error instanceof AppError && error.statusCode === PROVIDER_CREDENTIAL_STATUS;
      return this.readOnlyMiss(credPath, fingerprint, rejected ? 'CLAUDE_TOKEN_REJECTED' : CLAUDE_USAGE_UNAVAILABLE);
    }
  }

  private readOnlyMiss(credPath: string, fingerprint: string, code: ClaudeUsageOptionCode): OptionRead {
    this.readOnlyMisses.set(credPath, { fingerprint, code, expiresAt: Date.now() + CACHE_TTL_MS });
    return this.staleOrUnknown(credPath, code);
  }

  /** The last cached read marked stale, or unknown — never an error. */
  private staleOrUnknown(credPath: string, code: ClaudeUsageOptionCode): OptionRead {
    const cached = this.cache.get(credPath);
    if (!cached) return { availability: 'unknown', usage: null, code };
    return { availability: 'stale', usage: { ...cached.summary, stale: true }, code };
  }

  /** The member's OWN credentials, refreshable (the original single-credential path). */
  private async getOwnUsage(credPath: string, runEffect?: RunEffect): Promise<ClaudeUsageSummary> {
    const cached = this.cache.get(credPath);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.summary;
    }

    const inFlight = this.inFlight.get(credPath);
    if (inFlight) {
      return inFlight;
    }

    const liveRefresh = () => this.refresh(credPath);
    const refresh = (runEffect ? runEffect(liveRefresh) : liveRefresh()).finally(() => {
      this.inFlight.delete(credPath);
    });
    this.inFlight.set(credPath, refresh);

    return refresh;
  }

  /**
   * Performs the credential read + upstream fetch, updates the cache on success,
   * and returns a stale cached copy (flagged `stale: true`) on transient errors.
   */
  private async refresh(credPath: string): Promise<ClaudeUsageSummary> {
    let credential: OAuthCredential;
    try {
      credential = await this.readCredential(credPath);
    } catch (error) {
      // A missing/unreadable credential is terminal only when we have no cache
      // to fall back on. Otherwise surface the stale copy.
      return this.serveStaleOrThrow(credPath, error);
    }

    try {
      const raw = await this.fetchUsage(credPath, credential);
      const summary = this.normalize(raw, credential, false);
      this.cache.set(credPath, { summary, expiresAt: Date.now() + CACHE_TTL_MS });
      return summary;
    } catch (error) {
      return this.serveStaleOrThrow(credPath, error);
    }
  }

  /**
   * Returns the cached summary marked stale when present; otherwise rethrows a
   * normalized AppError so the route never emits a silent 500.
   */
  private serveStaleOrThrow(credPath: string, error: unknown): ClaudeUsageSummary {
    const cached = this.cache.get(credPath);
    if (cached) {
      return { ...cached.summary, stale: true, fetchedAt: cached.summary.fetchedAt };
    }

    if (error instanceof AppError) {
      throw error;
    }

    throw new AppError('Claude usage is currently unavailable.', {
      code: CLAUDE_USAGE_UNAVAILABLE,
      statusCode: 502,
    });
  }

  /**
   * Calls the Anthropic usage endpoint with the mandatory headers. On a 401 it
   * attempts a single OAuth refresh and retries once.
   */
  private async fetchUsage(
    credPath: string,
    credential: OAuthCredential,
    allowRefresh = true,
  ): Promise<Record<string, unknown>> {
    const userAgent = `claude-code/${await this.resolveCliVersion()}`;

    const response = await this.requestUsage(credential.accessToken, userAgent);

    if (response.status === 401 && allowRefresh) {
      const refreshed = await this.refreshAccessToken(credPath, credential);
      return this.fetchUsage(credPath, refreshed, false);
    }

    if (response.status === 401) {
      // No refresh allowed here (a grantor's or an inactive credential, or the
      // retry after a refresh): a refused token is a credential state, not a
      // transient failure (qa T1).
      throw new AppError('Claude OAuth token was refused.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: PROVIDER_CREDENTIAL_STATUS,
      });
    }

    if (response.status === 429) {
      throw new AppError('Claude usage endpoint is rate limited.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: 429,
      });
    }

    if (!response.ok) {
      throw new AppError('Claude usage request failed.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: 502,
      });
    }

    const body = (await response.json()) as unknown;
    const record = readObjectRecord(body);
    if (!record) {
      throw new AppError('Claude usage response was malformed.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: 502,
      });
    }

    return record;
  }

  /**
   * Issues the raw HTTP GET with an abort-based timeout. Separated so the
   * header contract (User-Agent is critical — absence triggers an instant 429)
   * lives in exactly one place.
   */
  private async requestUsage(accessToken: string, userAgent: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      return await fetch(ANTHROPIC_USAGE_URL, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'anthropic-beta': ANTHROPIC_BETA_HEADER,
          'User-Agent': userAgent,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
      });
    } catch {
      throw new AppError('Claude usage endpoint is unreachable.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: 502,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * B-1915 (ADR-248 Decision 3): refreshes the member's OWN credential through
   * the lock-holding refresher (claude-credential-refresher.ts): the CLI's two
   * refresh locks, a re-read inside them, persist by refresh-token comparison,
   * never dropping a rotated token. The B-579 in-process single flight stays in
   * front so concurrent usage reads share one refresh. Any CLI version is
   * refreshed (ADR-269 G3). A lock held past the wait is transient (502), never a
   * refused login: the caller serves its cached copy and the CLI refreshes itself. A grantor's
   * credential never reaches this path (T-2159: read-only).
   */
  private async refreshAccessToken(credPath: string, credential: OAuthCredential): Promise<OAuthCredential> {
    const inFlight = this.refreshInFlight.get(credPath);
    if (inFlight) return inFlight;

    const run = this.runLockedRefresh(credPath, credential)
      .finally(() => { this.refreshInFlight.delete(credPath); });
    this.refreshInFlight.set(credPath, run);
    return run;
  }

  /** One refresh in flight per credentials file in this process (B-579). */
  private readonly refreshInFlight = new Map<string, Promise<OAuthCredential>>();

  /** Owner of each own-credentials path, for the refresher's audit row. */
  private readonly pathOwners = new Map<string, number>();

  private refreshDeps: RefreshDeps = {
    lockProtocol: probeInstalledClaudeLockProtocol,
    lockWaitMs: 30_000,
  };

  /** Test seam: the lock-protocol verdict the refresher sees and how long it waits for the lock. */
  setRefreshDepsForTests(deps: Partial<RefreshDeps>): void {
    this.refreshDeps = { ...this.refreshDeps, ...deps };
  }

  private async runLockedRefresh(credPath: string, credential: OAuthCredential): Promise<OAuthCredential> {
    if (!credential.refreshToken) {
      throw new AppError('Claude OAuth token expired and cannot be refreshed.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: PROVIDER_CREDENTIAL_STATUS,
      });
    }
    const result = await refreshClaudeCredential(credPath, credential, {
      lockProtocol: this.refreshDeps.lockProtocol,
      exchange: (refreshToken) => exchangeClaudeRefreshToken(refreshToken),
      auditUserId: this.pathOwners.get(credPath) ?? null,
      lockWaitMs: this.refreshDeps.lockWaitMs,
    });
    if (result.outcome === 'cleared') {
      // The credential file was cleared or removed (logout): not linked, not transient.
      throw new AppError('Claude is not authenticated.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: PROVIDER_CREDENTIAL_STATUS,
      });
    }
    if (!('credential' in result)) {
      throw new AppError('Claude OAuth refresh is left to the Claude CLI.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: 502,
      });
    }
    const { accessToken, refreshToken, expiresAt } = result.credential;
    return { ...credential, accessToken, refreshToken, expiresAt: expiresAt ?? credential.expiresAt };
  }

  /**
   * Reads the Claude credentials file fresh on every call. Claude Code rotates
   * the token in this file out-of-band, so caching the token in memory would
   * risk using a stale one.
   */
  private async readCredential(credPath: string): Promise<OAuthCredential> {
    let oauth: ReturnType<typeof readObjectRecord>;
    try {
      const content = await readFile(credPath, 'utf8');
      const root = readObjectRecord(JSON.parse(content)) ?? {};
      oauth = readObjectRecord(root.claudeAiOauth);
    } catch {
      throw new AppError('Claude credentials are not available.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: PROVIDER_CREDENTIAL_STATUS,
      });
    }

    const accessToken = readOptionalString(oauth?.accessToken);
    if (!accessToken) {
      throw new AppError('Claude is not authenticated.', {
        code: CLAUDE_USAGE_UNAVAILABLE,
        statusCode: PROVIDER_CREDENTIAL_STATUS,
      });
    }

    return {
      accessToken,
      refreshToken: readOptionalString(oauth?.refreshToken) ?? null,
      expiresAt: typeof oauth?.expiresAt === 'number' ? oauth.expiresAt : null,
      subscriptionType: readOptionalString(oauth?.subscriptionType) ?? null,
      rateLimitTier: readOptionalString(oauth?.rateLimitTier) ?? null,
    };
  }

  /**
   * The member's OWN credentials file, through the central isolation seam
   * (resolveProviderEnv, grants off). A caller with no member is refused
   * (ADR-152 A1 §3.4), never given the operator's ~/.claude.
   */
  private ownCredentialsPath(userId: string | number | null): string {
    const env = resolveProviderEnv(userId, 'claude', process.env);
    const credPath = path.join(resolvedKnob(env, 'CLAUDE_CONFIG_DIR'), '.credentials.json');
    if (Number.isInteger(Number(userId)) && Number(userId) > 0) this.pathOwners.set(credPath, Number(userId));
    return credPath;
  }

  /**
   * A grantor's credentials file, computed WITHOUT resolveProviderEnv: that
   * seam provisions the tree and seeds operator policy into it, and reading a
   * grantor's quota must leave the grantor's tree byte-identical (T-2159).
   */
  private grantorCredentialsPath(ownerUserId: number): string {
    return path.join(userConfigDir(ownerUserId, '.claude'), '.credentials.json');
  }

  /** The credential the member's next spawn runs on; a grantor's is read-only. */
  private activeCredentials(userId: string | number | null): { credPath: string; readOnly: boolean } {
    const state = userId === null ? null : claudeSelectionState(Number(userId));
    if (state?.selected.kind === 'grant') {
      return { credPath: this.grantorCredentialsPath(state.selected.ownerUserId), readOnly: true };
    }
    return { credPath: this.ownCredentialsPath(userId), readOnly: false };
  }

  /**
   * Resolves the real CLI version for the User-Agent (memoized). Anthropic
   * returns an instant 429 without a `claude-code/<version>` User-Agent, so a
   * sane fallback version is used when the CLI cannot be invoked.
   */
  private async resolveCliVersion(): Promise<string> {
    if (!this.cliVersionPromise) {
      this.cliVersionPromise = this.readCliVersion();
    }
    return this.cliVersionPromise;
  }

  private async readCliVersion(): Promise<string> {
    try {
      const { stdout } = await execFileAsync(resolveHarnessBinary('claude'), ['--version'], { timeout: 5000 });
      const match = stdout.match(/(\d+\.\d+\.\d+)/);
      return match?.[1] ?? FALLBACK_CLI_VERSION;
    } catch {
      return FALLBACK_CLI_VERSION;
    }
  }

  /**
   * Maps the raw Anthropic payload onto the stable frontend contract, deriving a
   * human-readable plan name from the rate-limit tier / subscription type.
   */
  private normalize(
    raw: Record<string, unknown>,
    credential: OAuthCredential,
    stale: boolean,
  ): ClaudeUsageSummary {
    return {
      plan: this.derivePlanName(credential),
      session: this.toWindow(raw.five_hour),
      weeklyAllModels: this.toWindow(raw.seven_day),
      weeklySonnet: this.toWindow(raw.seven_day_sonnet),
      // Opus surfaces null like every other window when upstream omits it
      // (current Max plans report seven_day_opus: null — opus burn rolls into
      // seven_day/five_hour). The UI hides null windows; if Anthropic later
      // populates seven_day_opus, the row appears automatically.
      weeklyOpus: this.toWindow(raw.seven_day_opus),
      extraUsage: normalizeClaudeExtraUsage(raw.extra_usage),
      fetchedAt: new Date().toISOString(),
      stale,
    };
  }

  private toWindow(value: unknown): ClaudeUsageWindow | null {
    const record = readObjectRecord(value);
    if (!record) {
      return null;
    }
    const utilization = typeof record.utilization === 'number' ? record.utilization : 0;
    return {
      utilization,
      resetsAt: readOptionalString(record.resets_at) ?? null,
    };
  }

  /**
   * Derives the display plan name (e.g. "Max 20x") from rateLimitTier first,
   * then subscriptionType. The upstream API does not return a plan name.
   */
  private derivePlanName(credential: OAuthCredential): string | null {
    const tier = credential.rateLimitTier?.toLowerCase() ?? '';
    if (tier.includes('max_20x') || tier.includes('max20x')) {
      return 'Max 20x';
    }
    if (tier.includes('max_5x') || tier.includes('max5x')) {
      return 'Max 5x';
    }
    if (tier.includes('pro')) {
      return 'Pro';
    }

    const subscription = credential.subscriptionType?.toLowerCase() ?? '';
    if (subscription === 'max') {
      return 'Max';
    }
    if (subscription === 'pro') {
      return 'Pro';
    }
    if (subscription) {
      return subscription.charAt(0).toUpperCase() + subscription.slice(1);
    }

    return null;
  }
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Normalizes Anthropic's `extra_usage` block onto the shared credit-display rule.
 *
 * `is_enabled` is the upstream flag that says the account has an extra-usage
 * pool at all. Anything other than `is_enabled: true` (absent block, `false`,
 * malformed) returns `null` = "hide": the plan has no extra-usage concept, so no
 * zero may be derived from it. When enabled, numeric fields that are missing or
 * invalid stay `null` — never zero-filled — and the UI hides what it cannot show.
 */
export function normalizeClaudeExtraUsage(value: unknown): ClaudeExtraUsage | null {
  const record = readObjectRecord(value);
  if (!record || record.is_enabled !== true) {
    return null;
  }
  return {
    enabled: true,
    monthlyLimit: finiteNonNegative(record.monthly_limit),
    usedCredits: finiteNonNegative(record.used_credits),
    utilization: finiteNonNegative(record.utilization),
    currency: readOptionalString(record.currency) ?? null,
  };
}

export const claudeUsageService = new ClaudeUsageService();
