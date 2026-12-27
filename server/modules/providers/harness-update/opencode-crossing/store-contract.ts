/** ADR-269: update and rollback decisions use the real store layouts and tested binary contracts. */
import fs from 'node:fs';
import path from 'node:path';

import { isWritableLegacyStore, openOpenCodeStoreForMajor } from '@/modules/providers/list/opencode/adapter/store-generation.js';
import { openEverydaySync } from '@/modules/providers/shared/pinned-fd.js';

import { HARNESS_UPDATE_DESCRIPTORS } from '../descriptors.js';
import { hashFile } from '../snapshot/durable-fs.js';
import { listHarnessManifests, type HarnessSnapshotManifest, type StoreSet } from '../snapshot/manifest.js';
import { snapshotRootDir } from '../snapshot/paths.js';
import { sqliteSourceIdentity } from '../snapshot/sqlite-store-backup.js';
import { enumerateStoreCoverage, OPENCODE_STORE } from '../snapshot/store-backup.js';
import type { SnapshotRuntime } from '../snapshot-runtime.js';

import { resolveCrossingDeps } from './crossing-deps.js';

type StoreRuntime = Pick<SnapshotRuntime, 'home' | 'snapshotRoot'>;

/** No version hint: only the schema actually present can identify a store. */
export function storeContract(file: string): 1 | 2 | null {
  try {
    const opened = openOpenCodeStoreForMajor(file, null, 200);
    if (!opened.ok) return null;
    const { db, generation } = opened.store;
    try {
      return generation === 1 && !isWritableLegacyStore(db) ? null : generation;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

// Repeated status reads and turn admission should not re-hash an unchanged backup.
const checked = new Map<string, string>();

/**
 * Older crossings did not record the live identity. Compare every page with the authenticated
 * SQLite backup, except the three 4-byte counters SQLite rewrites on backup: file change,
 * schema cookie, and version-valid-for. A nonempty WAL on either side makes this inconclusive.
 */
function sameDatabasePages(file: string, backup: string): boolean {
  const { fd: left } = openEverydaySync(file);
  let right: number | undefined;
  try {
    right = openEverydaySync(backup).fd;
    const source = Buffer.allocUnsafe(256 * 1024);
    const copy = Buffer.allocUnsafe(source.length);
    let position = 0;
    while (true) {
      const size = fs.readSync(left, source, 0, source.length, position);
      if (fs.readSync(right, copy, 0, copy.length, position) !== size) return false;
      if (!size) return position >= 100;
      if (position === 0 && size >= 100) {
        for (const offset of [24, 40, 92]) copy.copy(source, offset, offset, offset + 4);
      }
      if (!source.subarray(0, size).equals(copy.subarray(0, size))) return false;
      position += size;
    }
  } finally {
    fs.closeSync(left);
    if (right !== undefined) fs.closeSync(right);
  }
}

function hasJournal(file: string): boolean {
  return ['-wal', '-journal'].some((suffix) => {
    const st = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
    return st && (!st.isFile() || st.size > 0);
  });
}

/** SQLite backups fold the WAL into the main file. No second payload may alter their contents. */
function intactCopy(dir: string, set: StoreSet, file: string): boolean {
  if (!/^[a-f0-9]{16}$/u.test(set.id) || set.members.length !== 3) return false;
  const [copy, wal, shm] = set.members;
  if (copy.suffix !== '' || !copy.present || !copy.sha256 || wal.suffix !== '-wal' || shm.suffix !== '-shm') return false;
  if (wal.present || shm.present || copy.backupRel !== path.join('stores', set.id, 'opencode.db')) return false;
  const backup = path.join(dir, copy.backupRel);
  if (fs.realpathSync(backup) !== backup || hasJournal(backup)) return false;
  const source = sqliteSourceIdentity(file);
  if (set.sourceIdentity ? set.sourceIdentity !== source : hasJournal(file)) return false;
  const shmFile = fs.lstatSync(backup + '-shm', { throwIfNoEntry: false });
  if (shmFile && !shmFile.isFile()) return false;
  const original = sqliteSourceIdentity(backup);
  const key = [original, source, set.sourceIdentity ?? 'historical'].join(':');
  if (checked.get(key) === copy.sha256) return true;
  if (hashFile(backup).sha256 !== copy.sha256 || storeContract(backup) !== 1) return false;
  if (!set.sourceIdentity && !sameDatabasePages(file, backup)) return false;
  if (source !== sqliteSourceIdentity(file) || original !== sqliteSourceIdentity(backup)) return false;
  if (checked.size >= 256) checked.clear();
  checked.set(key, copy.sha256);
  return true;
}

/** Lazy migration is covered only by the matching, intact pre-migration copy from a successful crossing. */
export function hasOpenCodeStoreBackup(file: string, snapshotRoot = snapshotRootDir()): boolean {
  try {
    const canonical = fs.realpathSync(file);
    return listHarnessManifests(snapshotRoot, HARNESS_UPDATE_DESCRIPTORS.opencode.id).reverse().some(({ dir, manifest: m }) => {
      if (m?.kind !== 'crossing' || m.harness !== HARNESS_UPDATE_DESCRIPTORS.opencode.id || m.state !== 'succeeded') return false;
      const set = m.stores?.sets.find((s) => s.storeId === OPENCODE_STORE.id && path.join(s.dir, s.base) === canonical);
      return !!set && intactCopy(dir, set, canonical);
    });
  } catch {
    return false;
  }
}

/** Unknown stores and uncovered legacy stores require an individual crossing with full backup. */
export function storesReadyForOrdinaryUpdate(rt: StoreRuntime): boolean {
  try {
    if (resolveCrossingDeps().dataHomeOverridden()) return false;
    return enumerateStoreCoverage([OPENCODE_STORE], rt.home).sets.every(({ dir, base }) => {
      const file = path.join(dir, base);
      const contract = storeContract(file);
      return contract === 2 || (contract === 1 && hasOpenCodeStoreBackup(file, rt.snapshotRoot));
    });
  } catch {
    return false;
  }
}

type InstalledContract = 'session_v2' | 'failed' | 'unknown';

/** A failed observation differs from a probe that could not start or lost the file it tested. */
async function installedContract(binary: string): Promise<InstalledContract> {
  try {
    const result = await resolveCrossingDeps().installedContract(binary);
    if (result.verdict === 'passed') return 'session_v2';
    if (result.verdict === 'not_run' && result.check === 'scratch' && result.storeVerified) return 'session_v2';
    if (result.verdict !== 'failed' || result.storeVerified) return 'unknown';
    return ['start', 'listener', 'hello', 'block', 'background', 'store'].includes(result.check ?? '') ? 'failed' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Require actual V2 store evidence for ordinary updates, even if the loopback model was unavailable. */
export async function installedReadsMigratedStores(binary: string): Promise<boolean> {
  return await installedContract(binary) === 'session_v2';
}

/** A successful source probe belongs to the actual snapshotted executable, never just a release label. */
export function snapshotReadsMigratedStores(m: HarnessSnapshotManifest): boolean {
  if (!m.binary || m.from.openCodeContract !== 'session_v2' || !m.from.binarySha256) return false;
  const name = path.basename(m.binary.origin);
  const rel = m.kind === 'crossing' ? path.join(name, 'bin', 'opencode') : name;
  return m.binary.files.some((f) => f.type === 'file' && f.rel === rel && f.sha256 === m.from.binarySha256);
}

/** The historical rescue binary has no V2 contract. A completed crossing matters before the first write too. */
export async function legacyRestoreSafe(binary: string, rt: StoreRuntime): Promise<boolean> {
  if (await installedContract(binary) !== 'failed') return false;
  try {
    if (resolveCrossingDeps().dataHomeOverridden()) return false;
    const crossed = listHarnessManifests(rt.snapshotRoot, HARNESS_UPDATE_DESCRIPTORS.opencode.id).some(({ manifest }) =>
      manifest?.kind === 'crossing' && manifest.state === 'succeeded');
    return !crossed && enumerateStoreCoverage([OPENCODE_STORE], rt.home).sets.every(({ dir, base }) =>
      storeContract(path.join(dir, base)) === 1);
  } catch {
    return false;
  }
}
