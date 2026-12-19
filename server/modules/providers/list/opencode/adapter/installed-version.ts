/**
 * ADR-268: the installed OpenCode version this process last read (B-2078 version gate), kept
 * apart from the gate so store readers can use it without importing the launch adapters.
 * Holds the parsed version (`1.19.6`, `2.6.4`) per `<binary path>|<on-disk identity>`.
 */

/** Parsed version per `<path>|<identity>`. */
export type InstalledVersionCache = Map<string, string>;

/** The process-wide cache the version gate fills on every spawn. */
export const installedVersionCache: InstalledVersionCache = new Map();

/**
 * ADR-268 §5: the major of the version last read, or null before the first read (no spawn
 * yet). Store readers use it without running the binary; a turn re-reads the version first.
 */
export function installedMajorHint(cache: InstalledVersionCache = installedVersionCache): number | null {
  const version = cache.values().next().value;
  if (version === undefined) return null;
  const major = Number.parseInt(version.split('.')[0], 10);
  return Number.isFinite(major) ? major : null;
}
