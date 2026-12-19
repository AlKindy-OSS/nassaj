/** Owner-only, manual updates. These ids come from runtime eligibility, never from user input. */
import { BODY_AXIS_IDS } from './bodyEngineMatrix.js';
import { isProviderGloballyDisabled } from './disabledProviders.js';
import type { HarnessVersionStatus } from './harness-update.contract.js';
import { sortByHarnessOrder } from './harnessOrder.js';
import { RETIRED_PROVIDER_IDS } from './retiredProviders.js';

/** Admission order follows the one display order (owner 2026-12-19). */
export const BATCH_HARNESS_IDS = Object.freeze(sortByHarnessOrder(BODY_AXIS_IDS.filter(
  id => !isProviderGloballyDisabled(id) && !RETIRED_PROVIDER_IDS.has(id),
)));

export type HarnessBatchRow = {
  provider: string;
  status: 'queued' | 'checking' | 'running' | 'updated' | 'unchanged' | 'skipped' | 'confirmation_required' | 'failed';
  reason: string | null;
  retryable: boolean;
  fromVersion: string | null;
  toVersion: string | null;
  /** The version advertised as available when the row was checked; null = no comparable target. */
  targetVersion: string | null;
  jobId: string | null;
  phase: string | null;
  percent: number | null;
};

export type HarnessUpdateBatch = {
  batchId: string;
  requestId: string;
  status: 'running' | 'finished';
  rows: HarnessBatchRow[];
};

/** Null means eligible for a fresh manual preflight. Individual actions may require additional approval. */
export function batchSkipReason(status: HarnessVersionStatus): string | null {
  if (!BATCH_HARNESS_IDS.some(id => id === status.provider)) return 'not_updatable';
  if (status.reason === 'recovery_failed') return 'recovery_failed';
  if (status.updating || status.activeJobId || status.integrationUpdate?.state === 'checking') return 'busy';
  if (status.operatorOverride) return 'operator_override';
  if (['held', 'rolled_back'].includes(status.integrationUpdate?.state ?? '')) return 'held';
  if (status.reason === 'pinned') return 'pinned';
  if (status.state === 'unknown') return 'probe_failed';
  if (!status.installedVersion) return 'missing';
  if (!status.updatable || status.state !== 'updatable') return 'not_updatable';
  if (status.reason === 'latest-stale' || status.reason === 'probe-failed') return 'probe_failed';
  // DSH compares with the bundled pin. Only its verified native pipeline can check its channel.
  if (status.provider === 'dsh') return null;
  if (status.upToDate) return 'up_to_date';
  if (status.provider === 'antigravity' && status.reason === 'no-latest-probe') return null;
  return status.latestVersion && status.upToDate === false ? null : 'probe_failed';
}
