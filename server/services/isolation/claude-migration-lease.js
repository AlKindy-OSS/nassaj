/**
 * claude-migration-lease — the launch lease of an ADR-248 M1 migration (qa r1 M5).
 *
 * The migration runs out of process (scripts/claude-grant-migration.mjs), so it
 * cannot hold the server's in-memory launch reservations. Instead it creates a lease
 * directory in every Claude config dir it touches, BEFORE its live-process check, and
 * keeps it for the whole run: `resolveProviderEnv` refuses any Claude spawn on a tree
 * that holds one (CLAUDE_TREE_MIGRATING), so no process can start between the check
 * and the last move. An interrupted run keeps its leases (fail closed) until its
 * resume or rollback releases them. The lease holds the run id, nothing else.
 */

import fs from 'node:fs';
import path from 'node:path';

import { AppError } from '../../shared/utils.js';

export const MIGRATION_LEASE_NAME = '.nassaj-migration.lease';
export const CLAUDE_TREE_MIGRATING = 'CLAUDE_TREE_MIGRATING';

const ownerFile = (lease) => path.join(lease, 'run-id');

/** The run id holding the lease of `configDir`, 'unknown' when unreadable, or null when none. */
function leaseHolder(configDir) {
  const lease = path.join(configDir, MIGRATION_LEASE_NAME);
  if (!fs.existsSync(lease)) return null;
  try {
    return fs.readFileSync(ownerFile(lease), 'utf8').trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Takes the lease of every dir for `runId` (atomic mkdir). A lease already held by
 * the same run is kept (resume, rollback); one held by another run refuses and
 * releases what this call took.
 * @param {string[]} configDirs
 * @param {string} runId
 */
export function acquireMigrationLeases(configDirs, runId) {
  const taken = [];
  for (const dir of configDirs) {
    const lease = path.join(dir, MIGRATION_LEASE_NAME);
    try {
      fs.mkdirSync(lease, { mode: 0o700 });
      fs.writeFileSync(ownerFile(lease), runId, { mode: 0o600 });
      taken.push(dir);
    } catch (error) {
      if (/** @type {{ code?: string }} */ (error).code === 'EEXIST' && leaseHolder(dir) === runId) continue;
      releaseMigrationLeases(taken, runId);
      throw Object.assign(new Error('Another migration holds a lease on a tree this run touches.'), { code: 'migration_lease_held' });
    }
  }
}

/**
 * Releases the leases `runId` holds on these dirs; others are left alone.
 * @param {string[]} configDirs
 * @param {string} runId
 */
export function releaseMigrationLeases(configDirs, runId) {
  for (const dir of configDirs) {
    if (leaseHolder(dir) === runId) fs.rmSync(path.join(dir, MIGRATION_LEASE_NAME), { recursive: true, force: true });
  }
}

/**
 * Refuses a Claude spawn on a tree a migration is moving (503, retryable).
 * @param {string} configDir
 * @throws {AppError} CLAUDE_TREE_MIGRATING
 */
export function assertClaudeTreeNotMigrating(configDir) {
  if (!fs.existsSync(path.join(configDir, MIGRATION_LEASE_NAME))) return;
  throw new AppError('Your Claude conversations are being moved; try again in a few minutes.', {
    code: CLAUDE_TREE_MIGRATING,
    statusCode: 503,
    details: { code: CLAUDE_TREE_MIGRATING, messageAr: 'تُنقل محادثات Claude الخاصة بك الآن؛ أعد المحاولة بعد دقائق.' },
  });
}
