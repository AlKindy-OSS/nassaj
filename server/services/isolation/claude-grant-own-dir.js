/**
 * claude-grant-own-dir — the ADR-248 switch and its timing policy.
 *
 * `NASSAJ_CLAUDE_GRANT_OWN_DIR` (Decision 12): when ON, a Claude grant changes only
 * the injected bearer; the grantee's run keeps their OWN `CLAUDE_CONFIG_DIR`. OFF
 * (the default until every stage and AT11 pass) restores the historical behavior:
 * the grantee runs in the grantor's tree.
 *
 * Timing (Decision 3, Decision 7, qa r2 follow-up B-1920):
 *   - GRANT_TOKEN_MIN_REMAINING (default 5 h): a grantor `/login` token with less
 *     life left is refreshed before it is copied;
 *   - GRANT_COPY_FLOOR (30 min): the least life a copied token may have when no
 *     refresh is possible;
 *   - the margin must stay below the measured access-token lifetime minus 1 h.
 *     Otherwise every spawn would refresh (each fresh token already sits below
 *     the margin) and rotate the grantor's refresh token on every turn. The boot
 *     check refuses that configuration: the switch then reads OFF and a critical
 *     line is logged. The lifetime is the project measurement (8 h, re-measured
 *     by AT11) unless `NASSAJ_CLAUDE_TOKEN_LIFETIME_MS` records a newer one.
 */

const HOUR_MS = 3_600_000;
const DEFAULT_MIN_REMAINING_MS = 5 * HOUR_MS;
const DEFAULT_TOKEN_LIFETIME_MS = 8 * HOUR_MS;

/** Least life a copied grantor token may have (Decision 3 fallback). */
export const GRANT_COPY_FLOOR_MS = 30 * 60_000;

/** Lead time before expiry at which an idle warm grant process is ended (Decision 7). */
export const GRANT_EXPIRY_LEAD_MS = 10 * 60_000;

/** The required gap between the margin and the measured token lifetime. */
export const MARGIN_LIFETIME_GAP_MS = HOUR_MS;

const ON_VALUES = new Set(['1', 'true', 'on', 'yes']);

/** Set by the boot check when the timing policy is unsafe. */
let marginGuardTripped = false;

/** Shortest access-token lifetime a refresh returned in this process (null: none seen). */
let observedLifetimeMs = null;

/** A positive integer from `env[name]`, else `fallback`. */
function positiveMs(env, name, fallback) {
  const value = Number(env?.[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * True when Claude grants run in the grantee's own config dir (ADR-248).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function claudeGrantOwnDirEnabled(env = process.env) {
  if (marginGuardTripped) return false;
  const raw = env?.NASSAJ_CLAUDE_GRANT_OWN_DIR;
  return typeof raw === 'string' && ON_VALUES.has(raw.trim().toLowerCase());
}

/**
 * The refresh margin (GRANT_TOKEN_MIN_REMAINING).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export function grantTokenMinRemainingMs(env = process.env) {
  return positiveMs(env, 'NASSAJ_CLAUDE_GRANT_MIN_REMAINING_MS', DEFAULT_MIN_REMAINING_MS);
}

/**
 * The margin every check uses: the configured one, never above the shortest observed
 * token lifetime minus the gap (a short token would otherwise refresh on every spawn).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export function effectiveGrantMarginMs(env = process.env) {
  const margin = grantTokenMinRemainingMs(env);
  return observedLifetimeMs === null ? margin : Math.min(margin, observedLifetimeMs - MARGIN_LIFETIME_GAP_MS);
}

/**
 * Records a fresh token's lifetime; true when it is the shortest seen and undercuts
 * the configured margin (the caller logs it once).
 * @param {number} lifetimeMs
 * @returns {boolean}
 */
export function noteObservedTokenLifetime(lifetimeMs) {
  if (!Number.isFinite(lifetimeMs) || lifetimeMs - MARGIN_LIFETIME_GAP_MS > grantTokenMinRemainingMs()) return false;
  if (observedLifetimeMs !== null && lifetimeMs >= observedLifetimeMs) return false;
  observedLifetimeMs = lifetimeMs;
  return true;
}

/**
 * The measured access-token lifetime the margin is checked against.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export function measuredTokenLifetimeMs(env = process.env) {
  return positiveMs(env, 'NASSAJ_CLAUDE_TOKEN_LIFETIME_MS', DEFAULT_TOKEN_LIFETIME_MS);
}

/**
 * Boot check: margin < measured lifetime − 1 h, else the switch reads OFF. Never
 * throws; the server keeps running on the historical path.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ ok: boolean, marginMs: number, lifetimeMs: number }}
 */
export function enforceGrantMarginAtBoot(env = process.env) {
  const marginMs = grantTokenMinRemainingMs(env);
  const lifetimeMs = measuredTokenLifetimeMs(env);
  const ok = marginMs < lifetimeMs - MARGIN_LIFETIME_GAP_MS;
  marginGuardTripped = !ok;
  if (!ok) {
    console.error(JSON.stringify({
      level: 'critical', scope: 'claude-grant', code: 'claude_grant_margin_unsafe', marginMs, lifetimeMs,
      message: 'The grant refresh margin is not below the token lifetime minus one hour; '
        + 'Claude grants stay on the historical path (NASSAJ_CLAUDE_GRANT_OWN_DIR reads off).',
    }));
  }
  return { ok, marginMs, lifetimeMs };
}

/** Test seam: forget a tripped boot check and any observed lifetime. */
export function resetGrantMarginGuardForTests() {
  marginGuardTripped = false;
  observedLifetimeMs = null;
}
