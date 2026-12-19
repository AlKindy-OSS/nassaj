/**
 * claude-refresh-lock-capability — does the installed Claude CLI still name the
 * refresh-lock protocol Nassaj mirrors (claude-refresh-lock.ts)? ADR-269 G3
 * replaces the proven-version registry with this probe: it reads the CLI file
 * itself, never its version string, and caches the verdict per file fingerprint
 * (device, inode, size, mtime) until a harness update replaces the file.
 *
 * The markers are string constants that survive both bundle forms measured on
 * this host: readable source (2.1.322, 2.1.325) and the bytecode build (2.1.353),
 * whose code is no longer greppable but whose string table still is. Timings
 * (60 s stale, 5 s update) are not in that table, so they are proven by the
 * live interop probe (scripts/probes/claude-refresh-interop), not here.
 *
 * The verdict never gates a refresh (owner decision 2026-12-19, option a): an
 * unverified CLI is still refreshed under the known locks with re-read and
 * adopt, and the refresher records `refresh_lock_protocol_unverified`.
 */

import fs from 'node:fs';
import { realpath, stat } from 'node:fs/promises';

import { tryResolveHarnessBinary } from '@/shared/harness-binaries.js';

/** Lock names and lock-outcome events of the CLI's refresh protocol. */
export const REFRESH_LOCK_MARKERS = Object.freeze([
  '.oauth_refresh.lock',
  '.oauth_refresh.lock.owner',
  'tengu_oauth_refresh_legacy_lock_contended',
  'tengu_oauth_token_refresh_race_resolved',
  'no_owner_record',
]);

export type RefreshLockProtocol = {
  verified: boolean;
  /** `dev:ino:size:mtimeMs` of the probed file; null when there is no file. */
  fingerprint: string | null;
  missing: string[];
};

const CHUNK_BYTES = 8 * 1024 * 1024;
const OVERLAP = Math.max(...REFRESH_LOCK_MARKERS.map((marker) => marker.length));

const cache = new Map<string, Promise<RefreshLockProtocol>>();

const unverified = (fingerprint: string | null): RefreshLockProtocol => ({
  verified: false, fingerprint, missing: [...REFRESH_LOCK_MARKERS],
});

/** The markers absent from `file`, streamed with an overlap so none is split by a chunk edge. */
async function missingMarkers(file: string): Promise<string[]> {
  const found = new Set<string>();
  let tail = '';
  for await (const chunk of fs.createReadStream(file, { encoding: 'latin1', highWaterMark: CHUNK_BYTES })) {
    const window = tail + (chunk as string);
    for (const marker of REFRESH_LOCK_MARKERS) if (!found.has(marker) && window.includes(marker)) found.add(marker);
    if (found.size === REFRESH_LOCK_MARKERS.length) break;
    tail = window.slice(-OVERLAP);
  }
  return REFRESH_LOCK_MARKERS.filter((marker) => !found.has(marker));
}

/**
 * The lock-protocol verdict for the CLI file at `binaryPath` (symlinks followed).
 * Never throws: no file, or an unreadable one, is unverified.
 */
export async function probeRefreshLockProtocol(binaryPath: string | null): Promise<RefreshLockProtocol> {
  if (!binaryPath) return unverified(null);
  let file: string;
  let fingerprint: string;
  try {
    file = await realpath(binaryPath);
    const info = await stat(file);
    fingerprint = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
  } catch {
    return unverified(null);
  }
  const key = `${file}\n${fingerprint}`;
  let verdict = cache.get(key);
  if (!verdict) {
    verdict = missingMarkers(file).then(
      (missing) => ({ verified: missing.length === 0, fingerprint, missing }),
      () => unverified(fingerprint),
    );
    cache.set(key, verdict);
  }
  return verdict;
}

/** The verdict for the Claude CLI Nassaj spawns (the harness resolver's path). */
export function probeInstalledClaudeLockProtocol(): Promise<RefreshLockProtocol> {
  let binary: string | null = null;
  try {
    binary = tryResolveHarnessBinary('claude');
  } catch {
    binary = null;
  }
  return probeRefreshLockProtocol(binary);
}

/** Test seam: forget every cached verdict. */
export function resetRefreshLockProbeForTests(): void {
  cache.clear();
}
