/**
 * claude-refresh-lock-proof — which Claude CLI versions Nassaj may refresh a
 * `/login` credential alongside (B-1915, ADR-248 Decision 3).
 *
 * Nassaj's refresher takes the CLI's OWN cross-process refresh locks. That lock
 * protocol is undocumented, so a version is admitted only once its protocol was
 * checked (claude-refresh-lock.bundle.test.ts reads the installed bundle for the
 * lock names and timings). On any other version Nassaj does not refresh at all:
 * the usage read serves its cached copy and the CLI refreshes itself.
 *
 * Remove a version from claude-refresh-lock-proven-versions.json to switch the
 * refresher off for it.
 */

// Imported (not read from disk) so the server build carries it into dist-server.
import registry from './claude-refresh-lock-proven-versions.json' with { type: 'json' };

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * Proven versions and their evidence (well-formed keys only).
 * @returns {Record<string, unknown>}
 */
export function readRefreshLockProvenVersions() {
  const versions = /** @type {{versions?: unknown}} */ (registry)?.versions;
  if (!versions || typeof versions !== 'object' || Array.isArray(versions)) return {};
  return Object.fromEntries(Object.entries(versions).filter(([version]) => VERSION_PATTERN.test(version)));
}

/**
 * True when Nassaj may refresh next to this installed Claude CLI version.
 * @param {string|null|undefined} version e.g. `2.1.325`; null when unreadable
 * @returns {boolean}
 */
export function isRefreshLockVersionProven(version) {
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) return false;
  return Object.hasOwn(readRefreshLockProvenVersions(), version);
}
