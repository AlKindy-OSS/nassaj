/**
 * ADR-219 delivery reachability (T-2188) — can the claude binary a resume turn
 * would run be launched at all. It runs `--version` (argv only, no shell) and
 * succeeds on a clean exit, whatever the output says: the harness version is
 * never a gate (owner 2026-12-12: reaching the harness is enough). A success is
 * cached briefly so a delivery does not probe every tick.
 */

import { execFile } from 'node:child_process';

// eslint-disable-next-line boundaries/no-unknown -- the root command service owns the canonical secret-stripping environment.
import { cleanSpawnEnv } from '@/services/command-board-custom.js';

const TTL_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 5000;

type Exec = (binary: string, args: string[]) => Promise<string>;

/**
 * Runs the binary without a shell under cleanSpawnEnv (B-1713): PATH and HOME
 * stay (the CLI shebang is `#!/usr/bin/env node`), server secrets never reach it.
 */
export const defaultExec: Exec = (binary, args) => new Promise((resolve, reject) => {
  const env = cleanSpawnEnv() as NodeJS.ProcessEnv;
  execFile(binary, args, { timeout: TIMEOUT_MS, env }, (error, stdout) => {
    if (error) reject(error);
    else resolve(String(stdout));
  });
});

/**
 * A cached probe. `resolveBinary` is called on every miss (the harness registry
 * may move the binary); a failed launch is not cached.
 */
export function createHarnessReachabilityProbe(resolveBinary: () => string, exec: Exec = defaultExec, now = Date.now) {
  let reachedAt: number | null = null;
  return async (): Promise<boolean> => {
    if (reachedAt !== null && now() - reachedAt < TTL_MS) return true;
    try {
      await exec(resolveBinary(), ['--version']);
      reachedAt = now();
      return true;
    } catch {
      return false;
    }
  };
}
