/**
 * Retention runner for harness snapshots (T-1871 spec §11): one call used at
 * preflight, at boot and by the daily scheduler tick. Deletions are audited
 * with harness, jobId, counts and bytes only; a pruned run is also dropped
 * from the spawn ledger (its data-restore facts can no longer be asked for).
 */

import path from 'node:path';

import { keepsFailedCrossing } from './opencode-crossing/crossing-rollback.js';
import { pruneSnapshots, type PruneReport } from './snapshot/retention.js';
import { CODEX_STORE, listCoverageHomes, OPENCODE_STORE } from './snapshot/store-backup.js';
import type { SnapshotRuntime } from './snapshot-runtime.js';

/**
 * Every folder a restore may have moved files aside in. Fixed (ADR-275 I4): ordinary updates
 * declare no store, yet asides of older versions and of the crossing still have to expire. Only the
 * folders are listed: judging the stores in them would let one member's link stop every update.
 */
function asideSweepDirs(rt: SnapshotRuntime): string[] {
  return listCoverageHomes(rt.home).flatMap((home) => [CODEX_STORE, OPENCODE_STORE].map((store) => path.join(home, store.relDir)));
}

/** One audited retention pass (all harnesses, or just `harness`). */
export function pruneHarnessSnapshots(rt: SnapshotRuntime, harness?: string): PruneReport {
  return pruneSnapshots({
    root: rt.snapshotRoot,
    harness,
    now: rt.now(),
    asideSweepDirs: asideSweepDirs(rt),
    keepPayload: (m) => keepsFailedCrossing(m, rt.home),
    audit: (event) => {
      rt.audit(event.action, { provider: event.harness, jobId: event.jobId, count: event.count, bytes: event.bytes }, null);
      if (event.action !== 'harness_snapshot_pruned' || !event.harness || !event.jobId) return;
      try {
        rt.ledger.forgetRun(event.harness, event.jobId);
      } catch {
        /* a stale ledger entry only makes a later fact read unknown-free; harmless */
      }
    },
  });
}
