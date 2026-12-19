/**
 * claude-credential-refresher — Nassaj's refresh of a member's OWN Claude
 * `/login` credential (B-1915, ADR-248 Decision 3). It replaces the B-579
 * refresher, whose in-process single-flight ignored the CLI and whose mtime
 * guard discarded a refresh token the server had already rotated (logout).
 *
 *   1. Probe the installed CLI file for the lock protocol Nassaj mirrors
 *      (claude-refresh-lock-capability.ts, cached per file fingerprint). The
 *      verdict never stops a refresh (ADR-269 G3, owner choice a): a CLI that
 *      no longer names the locks is still refreshed under the known locks, and
 *      `refresh_lock_protocol_unverified` is recorded once per CLI file.
 *   2. Take the CLI's two refresh locks (claude-refresh-lock.ts); give up after
 *      `lockWaitMs` (default 30 s) without refreshing.
 *   3. Re-read the file inside the lock. A token another writer already
 *      rotated is adopted, never re-spent.
 *   4. Exchange the refresh token. On failure, re-read: a newer token written
 *      meanwhile is adopted; otherwise the failure is reported. Nassaj never
 *      clears a credential.
 *   5. Persist by refresh-token comparison, never by mtime. Two branches only:
 *        - disk RT still the one exchanged → write the new tokens (atomic);
 *        - anything else — a different RT, or the file cleared or deleted by a
 *          writer that took no lock (/logout, unlink) — the disk is left as it
 *          is and ours goes to the sidecar `.credentials.nassaj-rotated.json`
 *          (0600) with a critical audit. A rotated token is never dropped, and a
 *          logout is never undone. A main write that fails (ENOSPC, EACCES)
 *          falls back to the sidecar too.
 *   A file found cleared or missing is a logout and is respected: before the
 *   exchange nothing is exchanged; after it the fresh token is only set aside.
 *   Either way the outcome is `cleared` (the member is not linked).
 *
 * THE SIDECAR is evidence and a manual recovery copy; nothing restores it
 * automatically (never into a cleared file). It records a sha256 of the main
 * file's RT at the moment it was written (never the token itself), and is
 * deleted by this refresher when the main RT no longer matches that record
 * (the member signed in again, or the CLI rotated), when a later refresh
 * succeeds, or after 30 days at most. The CLI never reads it.
 */

import { createHash } from 'node:crypto';
import { readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Namespace import: this module is on the claude-usage import graph, whose
// tests mock the database barrel with a partial export set.
import * as database from '@/modules/database/index.js';

import { probeInstalledClaudeLockProtocol, type RefreshLockProtocol } from './claude-refresh-lock-capability.js';
import { acquireRefreshLock } from './claude-refresh-lock.js';

export { REFRESH_LOCK_NAME } from './claude-refresh-lock.js';
export const ROTATED_SIDECAR_NAME = '.credentials.nassaj-rotated.json';

const SIDECAR_MAX_AGE_MS = 30 * 24 * 3_600_000;

export type ClaudeTokens = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  refreshTokenExpiresAt?: number | null;
};

export type ExchangedTokens = ClaudeTokens & { refreshToken: string };

export type RefresherDeps = {
  /** The installed CLI's lock-protocol verdict; defaults to probing the resolved Claude binary. */
  lockProtocol?: () => Promise<RefreshLockProtocol>;
  /** One refresh-token exchange with Anthropic; throws on failure. Never persists. */
  exchange: (refreshToken: string) => Promise<ExchangedTokens>;
  /** Member the credential belongs to, for the audit row; null when unknown. */
  auditUserId?: number | null;
  lockWaitMs?: number;
  pollMs?: number;
};

export type RefreshResult =
  | { outcome: 'lock_timeout' | 'cleared' }
  | { outcome: 'refreshed' | 'adopted' | 'preserved_in_sidecar'; credential: ClaudeTokens };

type PreserveReason = 'disk_refresh_token_changed' | 'disk_cleared' | 'main_write_failed';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

type CredentialFile = { root: Record<string, unknown>; oauth: Record<string, unknown> };

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The parsed file (root + claudeAiOauth), or null when missing or unreadable. */
async function readCredentialFile(file: string): Promise<CredentialFile | null> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const root = parsed as Record<string, unknown>;
    const oauth = root.claudeAiOauth;
    return { root, oauth: oauth && typeof oauth === 'object' ? oauth as Record<string, unknown> : {} };
  } catch {
    return null;
  }
}

const tokensOf = (file: CredentialFile): ClaudeTokens => ({
  accessToken: text(file.oauth.accessToken),
  refreshToken: text(file.oauth.refreshToken) || null,
  expiresAt: typeof file.oauth.expiresAt === 'number' ? file.oauth.expiresAt : null,
});

/** Atomic write in the same directory (tmp + rename), 0600; no temp file left behind. */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.nassaj-${process.pid}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

/** Writes tokens into the main file, keeping every other field already there. */
async function writeMain(credPath: string, base: CredentialFile | null, tokens: ClaudeTokens): Promise<void> {
  const root = base?.root ?? {};
  await writeJsonAtomic(credPath, {
    ...root,
    claudeAiOauth: {
      ...(base?.oauth ?? {}),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      ...(tokens.expiresAt !== null ? { expiresAt: tokens.expiresAt } : {}),
      ...(tokens.refreshTokenExpiresAt != null ? { refreshTokenExpiresAt: tokens.refreshTokenExpiresAt } : {}),
    },
  });
}

/**
 * Refreshes the credential at `credPath` whose tokens the caller holds
 * (`held`, the ones Anthropic just refused or that are expiring).
 */
export async function refreshClaudeCredential(
  credPath: string,
  held: ClaudeTokens,
  deps: RefresherDeps,
): Promise<RefreshResult> {
  await noteLockProtocol(deps);
  const lock = await acquireRefreshLock(path.dirname(credPath), {
    waitMs: deps.lockWaitMs ?? 30_000,
    pollMs: deps.pollMs ?? 250,
  });
  if (!lock) return { outcome: 'lock_timeout' };
  try {
    return await refreshUnderLock(credPath, held, deps);
  } finally {
    await lock.release();
  }
}

/** CLI files already reported as unverified in this process (one row per file, not per refresh). */
const reportedUnverified = new Set<string>();

/** Step 1: probe, and record an unverified protocol once. Never blocks the refresh. */
async function noteLockProtocol(deps: RefresherDeps): Promise<void> {
  const verdict = await (deps.lockProtocol ?? probeInstalledClaudeLockProtocol)().catch(() => null);
  if (verdict?.verified) return;
  const key = verdict?.fingerprint ?? 'unresolved';
  if (reportedUnverified.has(key)) return;
  reportedUnverified.add(key);
  const missing = verdict?.missing ?? [];
  const userId = deps.auditUserId ?? null;
  console.warn(JSON.stringify({
    level: 'warn', scope: 'claude-refresh', code: 'refresh_lock_protocol_unverified', missing, userId,
    message: 'The installed Claude CLI no longer names the refresh locks Nassaj mirrors; refreshing under the known locks.',
  }));
  database.auditLogDb?.record?.('refresh_lock_protocol_unverified', {
    userId,
    metadata: { missing, cliFile: verdict?.fingerprint ? 'present' : 'unresolved' },
  });
}

/** Test seam: forget which CLI files were reported. */
export function resetRefreshLockReportsForTests(): void {
  reportedUnverified.clear();
}

/** Steps 3–5, with both locks held. */
async function refreshUnderLock(credPath: string, held: ClaudeTokens, deps: RefresherDeps): Promise<RefreshResult> {
  const sidecar = path.join(path.dirname(credPath), ROTATED_SIDECAR_NAME);
  const disk = await readCredentialFile(credPath);
  await pruneSidecar(sidecar, disk);
  const onDisk = disk ? tokensOf(disk) : null;
  if (!onDisk?.refreshToken) return { outcome: 'cleared' };
  if (onDisk.accessToken !== held.accessToken || onDisk.refreshToken !== held.refreshToken) {
    return { outcome: 'adopted', credential: onDisk };
  }
  let fresh: ExchangedTokens;
  try {
    fresh = await deps.exchange(onDisk.refreshToken);
  } catch (error) {
    const after = await readCredentialFile(credPath);
    const afterTokens = after ? tokensOf(after) : null;
    if (afterTokens?.accessToken && afterTokens.accessToken !== held.accessToken) {
      return { outcome: 'adopted', credential: afterTokens };
    }
    throw error;
  }
  return persistRotated(credPath, sidecar, onDisk.refreshToken, fresh, deps);
}

/** Step 5: two branches only (ADR-248 Decision 3); never drop the rotated token. */
async function persistRotated(
  credPath: string,
  sidecar: string,
  exchanged: string,
  fresh: ExchangedTokens,
  deps: RefresherDeps,
): Promise<RefreshResult> {
  const now = await readCredentialFile(credPath);
  const diskRt = now ? text(now.oauth.refreshToken) : '';
  if (diskRt !== exchanged) {
    await preserveInSidecar(sidecar, fresh, diskRt, diskRt === '' ? 'disk_cleared' : 'disk_refresh_token_changed', deps);
    // A cleared file is a logout: it stands, and the fresh token is not used either.
    return diskRt === '' ? { outcome: 'cleared' } : { outcome: 'preserved_in_sidecar', credential: tokensOf(now as CredentialFile) };
  }
  try {
    await writeMain(credPath, now, fresh);
  } catch {
    await preserveInSidecar(sidecar, fresh, diskRt, 'main_write_failed', deps);
    return { outcome: 'preserved_in_sidecar', credential: fresh };
  }
  await rm(sidecar, { force: true });
  return { outcome: 'refreshed', credential: fresh };
}

/** Writes the rotated tokens aside (0600) with the main RT's fingerprint, and reports it. */
async function preserveInSidecar(
  sidecar: string,
  fresh: ExchangedTokens,
  mainRefreshToken: string,
  reason: PreserveReason,
  deps: RefresherDeps,
): Promise<void> {
  try {
    await writeJsonAtomic(sidecar, { writtenAt: Date.now(), mainRefreshTokenSha256: sha256(mainRefreshToken), claudeAiOauth: fresh });
  } catch {
    reportPreserved(deps.auditUserId ?? null, reason, false);
    return;
  }
  reportPreserved(deps.auditUserId ?? null, reason, true);
}

/** Critical, token-free record that a rotated refresh token was kept aside (or could not be). */
function reportPreserved(userId: number | null, reason: PreserveReason, written: boolean): void {
  console.error(JSON.stringify({
    level: 'critical', scope: 'claude-refresh', code: 'claude_refresh_token_preserved', reason, sidecarWritten: written,
    message: written
      ? 'A rotated refresh token could not go to the credential file; it was kept in the sidecar.'
      : 'A rotated refresh token could not go to the credential file nor to the sidecar.',
    userId,
  }));
  database.auditLogDb?.record?.('claude_refresh_token_preserved', {
    userId,
    metadata: { reason, sidecar: ROTATED_SIDECAR_NAME, sidecarWritten: written },
  });
}

const numberOrNull = (value: unknown): number | null => (typeof value === 'number' ? value : null);

/** Deletes a sidecar whose recorded main RT no longer matches the file, or that is too old. */
async function pruneSidecar(sidecar: string, disk: CredentialFile | null): Promise<void> {
  const saved = await readCredentialFile(sidecar);
  if (!saved) return;
  const recorded = typeof saved.root.mainRefreshTokenSha256 === 'string' ? saved.root.mainRefreshTokenSha256 : null;
  const mainChanged = recorded === null || recorded !== sha256(disk ? text(disk.oauth.refreshToken) : '');
  const writtenAt = numberOrNull(saved.root.writtenAt) ?? 0;
  const rtExpiry = numberOrNull(saved.oauth.refreshTokenExpiresAt);
  const expired = Date.now() - writtenAt > SIDECAR_MAX_AGE_MS || (rtExpiry !== null && rtExpiry <= Date.now());
  if (mainChanged || expired) await rm(sidecar, { force: true });
}
