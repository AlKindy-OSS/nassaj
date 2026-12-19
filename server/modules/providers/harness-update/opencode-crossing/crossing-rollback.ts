/**
 * ADR-268 "Rollback" rules for the crossing snapshot (shared by the manual rollback route).
 *
 * - No member store has `session_v2`: the install root alone goes back; nothing else changed.
 * - Some member store has `session_v2`: the binary alone may not go back (gen 1 refuses a
 *   migrated store); the rollback restores the install root with every member's store, or does
 *   nothing.
 * - Restoring member stores changes user data: the `memberDataRestore` acknowledgement is asked
 *   on every such rollback (a single-use token), never carried over.
 *
 * B-2083: the stores are read LIVE at rollback time across every coverage home, so a member who
 * first used OpenCode after the crossing (no store, or no home, in the snapshot) counts too; the
 * data restore covers those homes and moves a store gen 1 cannot open aside. `auth.json` is not
 * restored: the gen-2 writer keeps it current (ADR §4), so the live file already holds the
 * member's keys, and the snapshot copy would bring back a key the member removed since.
 */
import path from 'node:path';

import { isOpenCodeStoreMigrated } from '@/modules/providers/list/opencode/adapter/store-generation.js';

import type { MemberDataRestoreFacts } from '../confirmation.js';
import { snapshotError } from '../snapshot/errors.js';
import type { HarnessSnapshotManifest, StoreCoverageEntry } from '../snapshot/manifest.js';
import { enumerateStoreCoverage, OPENCODE_STORE } from '../snapshot/store-backup.js';

/** Every OpenCode database path to judge: the snapshot's sets plus every live store now. */
function storePaths(m: HarnessSnapshotManifest, home: string): string[] {
  const snapshot = m.stores?.sets.filter((s) => s.storeId === OPENCODE_STORE.id) ?? [];
  const live = enumerateStoreCoverage([OPENCODE_STORE], home).sets;
  return [...new Set([...snapshot, ...live].map((s) => path.join(s.dir, s.base)))];
}

/** Live OpenCode stores (snapshot coverage and every home now) migrated by OpenCode 2; unreadable counts. */
export function migratedStoreCount(m: HarnessSnapshotManifest, home: string): number {
  return storePaths(m, home).filter((file) => isOpenCodeStoreMigrated(file, true)).length;
}

/** Throws CROSSING_ROLLBACK_NEEDS_DATA for a binary-only rollback over a migrated store. */
export function assertCrossingRollbackScope(m: HarnessSnapshotManifest, scope: 'binary' | 'binary+data', home: string): void {
  if (scope === 'binary' && migratedStoreCount(m, home) > 0) throw snapshotError('CROSSING_ROLLBACK_NEEDS_DATA');
}

/** Facts of the member-store restore a `binary+data` crossing rollback performs. */
export function memberDataRestoreFacts(m: HarnessSnapshotManifest, home: string): MemberDataRestoreFacts {
  const storeCount = m.stores?.sets.filter((s) => s.storeId === OPENCODE_STORE.id).length ?? 0;
  return { storeCount, migratedStores: migratedStoreCount(m, home), backupAt: m.createdAt };
}

/**
 * The manifest a crossing data restore runs on: the snapshot's database sets only (auth.json
 * stays live), and the database coverage of the snapshot joined with every home that exists now,
 * so a store created after the crossing is moved aside (gen 1 would refuse it).
 */
export function crossingDataRestoreManifest(m: HarnessSnapshotManifest, home: string): HarnessSnapshotManifest {
  if (!m.stores) return m;
  const coverage = new Map<string, StoreCoverageEntry>();
  const live = enumerateStoreCoverage([OPENCODE_STORE], home).coverage;
  for (const entry of [...m.stores.coverage, ...live]) {
    if (entry.storeId === OPENCODE_STORE.id && !coverage.has(entry.dir)) coverage.set(entry.dir, entry);
  }
  const sets = m.stores.sets.filter((s) => s.storeId === OPENCODE_STORE.id);
  return { ...m, stores: { ...m.stores, coverage: [...coverage.values()], sets } };
}
