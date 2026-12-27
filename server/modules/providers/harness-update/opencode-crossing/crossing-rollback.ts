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
import fs from 'node:fs';
import path from 'node:path';

import { isOpenCodeStoreMigrated } from '@/modules/providers/list/opencode/adapter/store-generation.js';

import type { MemberDataRestoreFacts } from '../confirmation.js';
import { snapshotError } from '../snapshot/errors.js';
import type { HarnessSnapshotManifest, StoreBackupRecord, StoreSet } from '../snapshot/manifest.js';
import { enumerateStoreCoverage, OPENCODE_STORE } from '../snapshot/store-backup.js';

import { serverDataHomeOverridden } from './crossing-deps.js';
import { snapshotReadsMigratedStores, storeContract } from './store-contract.js';

/** These checks are synchronous and run per store, so a locked one may not hold the server for long. */
const LOCK_WAIT_MS = 200;

const isMigrated = (file: string): boolean => isOpenCodeStoreMigrated(file, true, LOCK_WAIT_MS);

/**
 * Whether a data restore should replace this live store. A locked or forbidden store tells nothing
 * about its content, so the restore is refused: it may hold a conversation newer than the copy (L1).
 */
const isConvertedOrDamaged = (file: string): boolean => isOpenCodeStoreMigrated(file, (error) => {
  if (/^SQLITE_(NOTADB|CORRUPT)/u.test(String((error as { code?: unknown }).code ?? ''))) return true;
  throw snapshotError('STORE_IN_USE');
}, LOCK_WAIT_MS);

const databaseSets = (m: HarnessSnapshotManifest): StoreSet[] => m.stores?.sets.filter((s) => s.storeId === OPENCODE_STORE.id) ?? [];
const pathOf = (s: StoreSet): string => path.join(s.dir, s.base);

/** Live OpenCode stores (snapshot coverage and every home now) migrated by OpenCode 2; unreadable counts. */
export function migratedStoreCount(m: HarnessSnapshotManifest, home: string): number {
  const live = enumerateStoreCoverage([OPENCODE_STORE], home).sets;
  return [...new Set([...databaseSets(m), ...live].map(pathOf))].filter(isMigrated).length;
}

/**
 * ADR-275 I2: a crossing that failed and still holds what the owner may need: the copy of converted
 * data, or, when he acknowledged a failed rollback, the way back from the program left installed.
 */
export function keepsFailedCrossing(m: HarnessSnapshotManifest, home: string): boolean {
  if (m.kind !== 'crossing') return false;
  return m.state === 'abandoned' || (m.state === 'rolled_back' && mayHoldMigratedStore(m, home));
}

/** True when a failed crossing holds the copy of converted data, returned only on the owner's word. */
export function offersCrossingData(m: HarnessSnapshotManifest, home: string): boolean {
  return keepsFailedCrossing(m, home) && mayHoldMigratedStore(m, home);
}

/** True when a live store is migrated, or when the stores cannot be read to rule it out. */
export function mayHoldMigratedStore(m: HarnessSnapshotManifest, home: string): boolean {
  try {
    return migratedStoreCount(m, home) > 0;
  } catch {
    return true;
  }
}

/** Refuse uncovered server stores for either scope, and migrated stores for binary-only rollback. */
export function assertCrossingRollbackScope(m: HarnessSnapshotManifest, scope: 'binary' | 'binary+data', home: string): void {
  if (serverDataHomeOverridden(process.env, home)) throw snapshotError('CROSSING_UNAVAILABLE', { reason: 'data_home_override' });
  if (scope !== 'binary') return;
  if (migratedStoreCount(m, home) > 0 && !snapshotReadsMigratedStores(m)) throw snapshotError('CROSSING_ROLLBACK_NEEDS_DATA');
  assertReadableAfterRestore(m, home, []);
}

/* A mixed snapshot may leave converted stores live. No permission to replace them, and
 * no downgrade to an unproven reader over them. Check this before asking and under the lease. */
function assertReadableAfterRestore(m: HarnessSnapshotManifest, home: string, changing: StoreSet[]): void {
  const changed = new Set(changing.map(pathOf));
  const remaining = [...databaseSets(m), ...enumerateStoreCoverage([OPENCODE_STORE], home).sets];
  for (const file of new Set(remaining.map(pathOf))) {
    if (changed.has(file) || !fs.existsSync(file)) continue;
    const contract = storeContract(file);
    if (contract === 1 || (contract === 2 && snapshotReadsMigratedStores(m))) continue;
    throw snapshotError('ROLLBACK_GENERATION_CHANGED');
  }
}

/** What a data restore of a crossing does now, judged store by store. */
interface CrossingDataPlan {
  /** Converted (or damaged) stores with a copy OpenCode 1 can open: replaced. */
  replaced: StoreSet[];
  /** Converted (or damaged) stores the snapshot has no copy of: moved aside, since OpenCode 1 would refuse them. */
  created: StoreSet[];
  /** Converted stores whose copy was already converted (an earlier failed crossing): left alone. */
  alreadyMigrated: number;
}

/**
 * A store OpenCode 1 can still open is in neither list: its member may have kept writing (N1).
 * Throws STORE_IN_USE when a live store cannot be judged (L1).
 */
function planCrossingData(m: HarnessSnapshotManifest, dir: string, home: string): CrossingDataPlan {
  const sets = databaseSets(m);
  const converted = sets.filter((set) => isConvertedOrDamaged(pathOf(set)));
  const replaced = converted.filter((set) => {
    const copy = set.members[0].backupRel;
    return copy !== null && storeContract(path.join(dir, copy)) === 1;
  });
  const covered = new Set(sets.map(pathOf));
  const created = enumerateStoreCoverage([OPENCODE_STORE], home).sets.filter((set) => !covered.has(pathOf(set)) && isConvertedOrDamaged(pathOf(set)));
  assertReadableAfterRestore(m, home, [...replaced, ...created]);
  return { replaced, created, alreadyMigrated: converted.length - replaced.length };
}

/** Facts of the member-store restore a `binary+data` crossing rollback of the snapshot in `dir` performs. */
export function memberDataRestoreFacts(m: HarnessSnapshotManifest, dir: string, home: string): MemberDataRestoreFacts {
  const plan = planCrossingData(m, dir, home);
  return {
    storeCount: plan.replaced.length, newStores: plan.created.length, alreadyMigrated: plan.alreadyMigrated, backupAt: m.createdAt,
  };
}

/**
 * The stores a crossing data restore touches: only the folders of replaced and newly created
 * converted stores. auth.json stays live. The manifest keeps the whole record, so a later attempt
 * judges every store again.
 */
export function crossingDataRestoreRecord(m: HarnessSnapshotManifest, dir: string, home: string): StoreBackupRecord | null {
  if (!m.stores) return null;
  const { replaced, created } = planCrossingData(m, dir, home);
  const coverage = [...replaced, ...created].map((set) => ({
    home: homeOf(set.dir), storeId: OPENCODE_STORE.id, dir: set.dir, status: 'present' as const,
  }));
  return { ...m.stores, coverage, sets: replaced };
}

/** The home a store folder belongs to. */
const homeOf = (dir: string): string => dir.slice(0, -(OPENCODE_STORE.relDir.length + 1));
