/** Binds batch orchestration to the ordinary manual update path and real CLI health probes. */
import { userDb } from '@/modules/database/index.js';

import { BATCH_HARNESS_IDS } from '../../../../shared/harness-update-batch.js';

import { HarnessBatches } from './update-batches.js';
import { getHarnessUpdateJob, waitForHarnessUpdateJob } from './update-jobs.js';
import { startHarnessUpdate } from './update.service.js';
import {
  getHarnessVersionStatus, invalidateInstalledVersion, readInstalledHarnessVersion,
} from './version-status.service.js';

/**
 * NASSAJ_HARNESS_BATCH_PARALLEL: rows run at once, capped at the row count (ADR-267).
 * Unset means all rows; an invalid value falls back to one at a time and warns (value not logged).
 */
export function batchParallelism(
  raw = process.env.NASSAJ_HARNESS_BATCH_PARALLEL,
  warn: (tag: string, detail: object) => void = console.warn,
): number {
  const rows = BATCH_HARNESS_IDS.length;
  if (raw === undefined || raw.trim() === '') return rows;
  const wanted = Number(raw);
  if (Number.isInteger(wanted) && wanted >= 1) return Math.min(wanted, rows);
  warn('[harness-batch-parallel-invalid]', { variable: 'NASSAJ_HARNESS_BATCH_PARALLEL', fallback: 1 });
  return 1;
}

/** Re-read the active actor's role before each admission, including after a demotion. */
export function canManageHarnessBatch(userId: number): boolean {
  const role = userDb.getUserById(userId)?.role;
  return role === 'owner' || role === 'admin';
}

export const harnessBatches = new HarnessBatches({
  owner: canManageHarnessBatch,
  inspect: id => {
    invalidateInstalledVersion(id);
    return getHarnessVersionStatus(id, { getJob: getHarnessUpdateJob });
  },
  launch: (id, userId) => startHarnessUpdate(id, { userId, trigger: 'manual', installedOnly: true }),
  settle: waitForHarnessUpdateJob,
  readJob: getHarnessUpdateJob,
  installed: id => {
    invalidateInstalledVersion(id);
    return readInstalledHarnessVersion(id, { strict: true });
  },
  parallel: () => batchParallelism(),
});
