/**
 * codex-core-guard-status (T-2128, fleet lag): which nassaj Codex guards this server cannot
 * install because its nassaj-core lags (nodes sync nassaj-core on their own schedule). The
 * session badge and the run-start audit read it; the launch itself is not refused for lag.
 */
import fs from 'node:fs';

import { NASSAJ_CODEX_HOOK_MATCHERS, readCoreDist } from './codex-hook-trust.js';
import { resolveCoreRoot } from './codex-shared-skills.js';

/**
 * Pinned guards the server's core does not ship, or ships on an older matcher. Every guard when
 * the core cannot be located; none when the dist is tampered (the launch refuses with its own
 * reason, so the badge does not guess).
 * @param {string|null} [coreRoot] defaults to resolveCoreRoot()
 * @returns {string[]}
 */
export function codexCoreGuardsMissing(coreRoot = resolveCoreRoot()) {
  let core = null;
  try { core = coreRoot ? fs.realpathSync(coreRoot) : null; } catch { core = null; }
  if (!core) return Object.keys(NASSAJ_CODEX_HOOK_MATCHERS);
  try {
    const dist = readCoreDist(core);
    return [...dist.missing, ...dist.partial];
  } catch {
    return [];
  }
}
