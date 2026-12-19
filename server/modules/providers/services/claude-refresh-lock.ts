/**
 * claude-refresh-lock — the Claude CLI's cross-process OAuth refresh locks,
 * taken by Nassaj the same way the CLI takes them (B-1915, ADR-248 Decision 3;
 * protocol read from the CLI 2.1.325 bundle; since ADR-269 G3 the installed CLI is
 * checked by the capability probe claude-refresh-lock-capability.ts, never by version):
 *
 *   1. `<CLAUDE_CONFIG_DIR>/.oauth_refresh.lock`, then
 *   2. the legacy `<realpath(CLAUDE_CONFIG_DIR)>.lock`.
 *
 * Both are proper-lockfile directories: created with mkdir (atomic), kept alive
 * by touching their mtime every 5 s, and STALE once their mtime is older than
 * 60 s — a stale lock is removed and taken. If the legacy lock is held, the
 * first is given back (the CLI does the same). Nassaj writes no
 * `.oauth_refresh.lock.owner` record, so the CLI never "takes over" a lock
 * Nassaj holds; it waits or gives up, as with any holder it cannot prove dead.
 */

import { mkdir, realpath, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';

export const REFRESH_LOCK_NAME = '.oauth_refresh.lock';
const LOCK_STALE_MS = 60_000;
const LOCK_UPDATE_MS = 5_000;

const errorCode = (error: unknown): string | undefined => (error as { code?: string })?.code;

/** One mkdir attempt; a stale holder is removed first. True when acquired. */
async function tryAcquire(lockPath: string): Promise<boolean> {
  try {
    await mkdir(lockPath);
    return true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
  const held = await stat(lockPath).catch(() => null);
  if (held && Date.now() - held.mtimeMs < LOCK_STALE_MS) return false;
  await rm(lockPath, { recursive: true, force: true });
  try {
    await mkdir(lockPath);
    return true;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    throw error;
  }
}

/** The legacy lock path: `<realpath(configDir)>.lock`, a sibling of the config dir. */
async function legacyLockPath(configDir: string): Promise<string> {
  return `${await realpath(configDir).catch(() => configDir)}.lock`;
}

/**
 * Takes both locks once, in the CLI's order. Returns their paths, or null when
 * either is held by someone else (nothing is left held in that case). A legacy
 * lock that cannot be created for another reason is skipped, as the CLI does.
 */
async function acquirePair(configDir: string): Promise<string[] | null> {
  const current = path.join(configDir, REFRESH_LOCK_NAME);
  if (!(await tryAcquire(current))) return null;
  const legacy = await legacyLockPath(configDir);
  try {
    if (await tryAcquire(legacy)) return [current, legacy];
  } catch {
    return [current];
  }
  await rm(current, { recursive: true, force: true });
  return null;
}

export type HeldRefreshLock = { release: () => Promise<void> };

/**
 * Waits up to `waitMs` for both refresh locks of `configDir`. Returns a handle
 * that keeps them alive and releases them (legacy first, as the CLI does), or
 * null on timeout.
 */
export async function acquireRefreshLock(
  configDir: string,
  options: { waitMs: number; pollMs: number },
): Promise<HeldRefreshLock | null> {
  const deadline = Date.now() + options.waitMs;
  let held = await acquirePair(configDir);
  while (!held && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, options.pollMs));
    held = await acquirePair(configDir);
  }
  if (!held) return null;
  const locks = held;
  const keepAlive = setInterval(() => {
    const now = new Date();
    for (const lock of locks) utimes(lock, now, now).catch(() => {});
  }, LOCK_UPDATE_MS);
  keepAlive.unref();
  return {
    release: async () => {
      clearInterval(keepAlive);
      for (const lock of [...locks].reverse()) await rm(lock, { recursive: true, force: true });
    },
  };
}
