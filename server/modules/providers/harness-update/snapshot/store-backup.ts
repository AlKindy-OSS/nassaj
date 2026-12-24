/**
 * SQLite store coverage and journaled restore (T-1871 stage 3,
 * spec §5, C-B).
 *
 * Coverage = host home + every `~/.nassaj-users/*` home, per store kind; an
 * absent store dir is recorded `absent`. Only the OpenCode 2 crossing copies
 * stores (sqlite-store-backup.ts; ADR-275: an ordinary update copies none), but
 * snapshots of older versions may carry `-wal`/`-shm` sets that still restore
 * here. Restore is all-or-nothing and journaled in the manifest BEFORE each
 * phase:
 *   staging   verify backup digests, copy to `<file>.nassaj-restore-<jobId>`
 *   asiding   move every current store file aside — including a stale WAL and
 *             stores that appeared where coverage said `absent`
 *   swapping  rename staged files in, fsync dirs
 *   committed
 * An error before `swapping` reverts the asides. A crash during `swapping` is
 * rolled forward (`resumeStoreRestore`), except the automatic restore of an
 * ordinary update by an older version, which is undone (ADR-275). No step
 * overwrites a store it did not expect: that file is moved aside first.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { copyFileHashed, fsyncPath, hashFile, lstatOrNull, sha256Text } from './durable-fs.js';
import { snapshotError } from './errors.js';
import {
  persistRestore,
  type HarnessSnapshotManifest,
  type RestoreFileOp,
  type RestorePhase,
  type StoreBackupRecord,
  type StoreCoverageEntry,
  type StoreSet,
  type StoreSuffix,
} from './manifest.js';
import { assertNoStoreHolders } from './open-handles.js';
import { ASIDE_INFIX, asidePath, isPathInside, PRIVATE_DIR_MODE, RESTORE_TEMP_INFIX, restoreTempPath } from './paths.js';

/** A kind of harness SQLite store, located relative to each home. */
export interface StoreSpec {
  id: string;
  relDir: string;
  /** True for a database base name (never for a -wal/-shm sidecar). */
  matchBase: (name: string) => boolean;
}

/** codex: every `*.sqlite` at depth 1 of `.codex`. */
export const CODEX_STORE: StoreSpec = { id: 'codex', relDir: '.codex', matchBase: (n) => n.endsWith('.sqlite') };
/** opencode: `opencode.db` in `.local/share/opencode`. */
export const OPENCODE_STORE: StoreSpec = {
  id: 'opencode',
  relDir: path.join('.local', 'share', 'opencode'),
  matchBase: (n) => n === 'opencode.db',
};
/**
 * opencode keys: `auth.json` beside the store (ADR-268 §6). Gen 2 imports it once into the
 * store, so the crossing snapshot keeps it with the database it belongs to.
 */
export const OPENCODE_AUTH_STORE: StoreSpec = {
  id: 'opencode-auth',
  relDir: OPENCODE_STORE.relDir,
  matchBase: (n) => n === 'auth.json',
};
const STORE_SPECS: Record<string, StoreSpec> = {
  codex: CODEX_STORE, opencode: OPENCODE_STORE, [OPENCODE_AUTH_STORE.id]: OPENCODE_AUTH_STORE,
};

type StageOp = Extract<RestoreFileOp, { op: 'stage' }>;

const SUFFIXES: StoreSuffix[] = ['', '-wal', '-shm'];

/** Live coverage: where each store kind lives and which sets exist now. */
export interface StoreCoverage {
  coverage: StoreCoverageEntry[];
  sets: StoreSet[];
}

/** Told how many files, created since an interrupted restore, were moved aside (never which). */
export type SetAsideListener = (count: number) => void;

/** Restore options (fault-injection hook and the holder check are injectable). */
export interface StoreRestoreOptions {
  now?: number;
  dataLossAck?: boolean;
  assertNoHolders?: (paths: string[]) => void;
  /** The stores to restore; the manifest's own record when absent (a crossing restores part of it). */
  record?: StoreBackupRecord;
  onSetAside?: SetAsideListener;
  /** Called before every file operation; throwing simulates a failure there. */
  beforeStep?: (phase: RestorePhase, index: number) => void;
}

/** Host home plus every real directory under `<home>/.nassaj-users`. */
export function listCoverageHomes(home: string = os.homedir()): string[] {
  const usersDir = path.join(home, '.nassaj-users');
  const members = lstatOrNull(usersDir)?.isDirectory()
    ? fs.readdirSync(usersDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(usersDir, d.name))
    : [];
  return [home, ...members.sort()];
}

function isOwnArtifact(name: string): boolean {
  return name.includes(RESTORE_TEMP_INFIX) || name.includes(ASIDE_INFIX);
}

function setIdOf(dir: string, base: string): string {
  return sha256Text(`${dir}\0${base}`).slice(0, 16);
}

/** Sets currently present in `dir` for `spec`; a symlinked member is refused. */
function enumerateSets(dir: string, spec: StoreSpec): StoreSet[] {
  const bases = fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => !isOwnArtifact(d.name) && spec.matchBase(d.name) && !d.isDirectory())
    .map((d) => d.name)
    .sort();
  return bases.map((base) => ({
    id: setIdOf(dir, base),
    storeId: spec.id,
    dir,
    base,
    members: SUFFIXES.map((suffix) => {
      const st = lstatOrNull(path.join(dir, base + suffix));
      if (st && !st.isFile()) throw snapshotError('SNAPSHOT_UNSAFE_ENTRY');
      return { suffix, present: Boolean(st), size: st?.size ?? 0, sha256: null, backupRel: null };
    }),
  }));
}

/** The store kinds a snapshot covers, read from its own record (older snapshots carry stores). */
export function storeSpecsOf(rec: StoreBackupRecord): StoreSpec[] {
  return [...new Set(rec.coverage.map((c) => c.storeId))].map((id) => STORE_SPECS[id]);
}

/** Enumerates store coverage of `specs` across the host and every member home. */
export function enumerateStoreCoverage(specs: StoreSpec[], home: string = os.homedir()): StoreCoverage {
  const coverage: StoreCoverageEntry[] = [];
  const sets: StoreSet[] = [];
  for (const h of listCoverageHomes(home)) {
    for (const spec of specs) {
      const dir = path.join(h, spec.relDir);
      const present = Boolean(lstatOrNull(dir)?.isDirectory());
      coverage.push({ home: h, storeId: spec.id, dir, status: present ? 'present' : 'absent' });
      if (present) sets.push(...enumerateSets(dir, spec));
    }
  }
  return { coverage, sets };
}

/**
 * Every file a holder check must cover: the recorded sets, and what the covered dirs hold now (a
 * store that appeared since is moved aside by a restore too).
 */
export function storeCheckPaths(cov: StoreCoverage): string[] {
  const live = cov.coverage.filter((c) => lstatOrNull(c.dir)?.isDirectory())
    .flatMap((c) => enumerateSets(c.dir, STORE_SPECS[c.storeId]));
  const files = [...cov.sets, ...live].flatMap((s) => SUFFIXES.map((suffix) => path.join(s.dir, s.base + suffix)));
  return [...new Set(files)];
}

/** Bytes a backup of `cov` will copy (always copies). */
export function estimateStoreBackupBytes(cov: StoreCoverage): number {
  return cov.sets.reduce((sum, s) => sum + s.members.reduce((n, m) => n + m.size, 0), 0);
}

/** Digest over store files only: an absent dir and an empty dir are equivalent. */
function fingerprintOf(files: { path: string; sha: string }[]): string {
  return sha256Text(files.map((f) => `${f.path}\0${f.sha}`).sort().join('\n'));
}

/**
 * Digest of the live content of every covered store dir: the sha256 of every
 * set member now present (sets that appeared since the backup included).
 */
export function storesFingerprint(coverage: StoreCoverageEntry[]): string {
  const files: { path: string; sha: string }[] = [];
  for (const c of coverage) {
    if (!lstatOrNull(c.dir)?.isDirectory()) continue;
    for (const set of enumerateSets(c.dir, STORE_SPECS[c.storeId])) {
      for (const m of set.members.filter((x) => x.present)) {
        const p = path.join(set.dir, set.base + m.suffix);
        files.push({ path: p, sha: hashFile(p).sha256 });
      }
    }
  }
  return fingerprintOf(files);
}

// ------------------------------------------------------------------ restore

function planStaging(dir: string, rec: StoreBackupRecord, jobId: string): { op: RestoreFileOp; backup: string }[] {
  return rec.sets.flatMap((set) => set.members.filter((m) => m.present).map((m) => {
    const backup = path.join(dir, m.backupRel as string);
    if (!isPathInside(backup, dir) || !m.sha256) throw snapshotError('SNAPSHOT_TAMPERED');
    const target = path.join(set.dir, set.base + m.suffix);
    return { op: { op: 'stage', target, temp: restoreTempPath(target, jobId), sha256: m.sha256 }, backup };
  }));
}

/**
 * Every current store file in covered dirs (backed-up names, stale sidecars, new stores). Two
 * store kinds may share a dir (opencode db and auth.json): each file is moved aside once.
 */
function planAsides(rec: StoreBackupRecord, jobId: string): RestoreFileOp[] {
  const ops = new Map<string, RestoreFileOp>();
  for (const c of rec.coverage) {
    if (!lstatOrNull(c.dir)?.isDirectory()) continue;
    const knownBases = new Set(rec.sets.filter((s) => s.dir === c.dir).map((s) => s.base));
    for (const d of fs.readdirSync(c.dir, { withFileTypes: true })) {
      if (d.isDirectory() || isOwnArtifact(d.name)) continue;
      const base = d.name.replace(/-(wal|shm)$/, '');
      if (!knownBases.has(base) && !STORE_SPECS[c.storeId].matchBase(base)) continue;
      const target = path.join(c.dir, d.name);
      ops.set(target, { op: 'aside', target, aside: freeAsidePath(target, jobId) });
    }
  }
  return [...ops.values()].sort((a, b) => (a.target < b.target ? -1 : 1));
}

/** Where a live file is moved aside; the aside of an earlier attempt is never overwritten. */
function freeAsidePath(target: string, jobId: string): string {
  const first = asidePath(target, jobId);
  return lstatOrNull(first) ? strayPath(target, jobId) : first;
}

/** A unique aside name, swept with the orphan asides once it is old enough. */
const strayPath = (target: string, jobId: string): string => asidePath(target, `${jobId}-${randomUUID().slice(0, 8)}`);

const databaseOf = (file: string): string => file.replace(/-(wal|shm)$/, '');

/** Moves aside what now stands where `targets` go, sidecars included (a foreign WAL would corrupt), except `keep`. */
function moveStraysAside(targets: string[], keep: ReadonlySet<string>, jobId: string): number {
  let count = 0;
  for (const base of new Set(targets.map(databaseOf))) {
    for (const file of SUFFIXES.map((suffix) => base + suffix)) {
      if (keep.has(file) || !lstatOrNull(file)) continue;
      fs.renameSync(file, strayPath(file, jobId));
      count += 1;
    }
  }
  return count;
}

function fsyncParents(ops: RestoreFileOp[]): void {
  for (const dir of new Set(ops.map((o) => path.dirname(o.target)))) {
    if (lstatOrNull(dir)) fsyncPath(dir);
  }
}

function runStaging(staging: { op: RestoreFileOp; backup: string }[], hook: StoreRestoreOptions['beforeStep']): void {
  staging.forEach(({ op, backup }, i) => {
    if (op.op !== 'stage') return;
    hook?.('staging', i);
    fs.mkdirSync(path.dirname(op.target), { recursive: true, mode: PRIVATE_DIR_MODE });
    fs.rmSync(op.temp, { force: true });
    if (copyFileHashed(backup, op.temp).sha256 !== op.sha256) throw snapshotError('SNAPSHOT_TAMPERED');
  });
}

function runAsides(ops: RestoreFileOp[], hook: StoreRestoreOptions['beforeStep']): void {
  ops.forEach((op, i) => {
    if (op.op !== 'aside') return;
    hook?.('asiding', i);
    fs.renameSync(op.target, op.aside);
  });
  fsyncParents(ops);
}

/** Databases swapped in earlier and used since (changed, or with a sidecar of their own). */
function usedSinceSwap(done: StageOp[]): Set<string> {
  const swapped = new Set(done.map((op) => op.target));
  const ownSidecar = (file: string): boolean => lstatOrNull(file) !== null && !swapped.has(file);
  return new Set(done.filter((op) => op.target === databaseOf(op.target))
    .filter((op) => ownSidecar(`${op.target}-wal`) || !isInPlace(op)).map((op) => op.target));
}

/**
 * Puts the staged files in place. A staged file that is gone while its target exists was swapped in
 * before the crash. The staged sidecars of a database used since go aside: they would corrupt it.
 */
function swapIn(ops: RestoreFileOp[], jobId: string, opts: StoreRestoreOptions): void {
  const staged = ops.filter((op) => op.op === 'stage');
  const done = staged.filter((op) => !lstatOrNull(op.temp));
  if (!done.every((op) => lstatOrNull(op.target))) throw snapshotError('SNAPSHOT_TAMPERED');
  const pending = staged.filter((op) => !done.includes(op));
  const used = pending.length > 0 ? usedSinceSwap(done) : new Set<string>();
  const late = pending.filter((op) => used.has(databaseOf(op.target)));
  const next = pending.filter((op) => !late.includes(op));
  for (const op of late) fs.renameSync(op.temp, strayPath(op.target, jobId));
  const setAside = moveStraysAside(next.map((op) => op.target), new Set(done.map((op) => op.target)), jobId);
  if (setAside > 0) opts.onSetAside?.(setAside);
  next.forEach((op, i) => {
    opts.beforeStep?.('swapping', i);
    fs.renameSync(op.temp, op.target);
  });
  fsyncParents(ops);
}

const isInPlace = (op: StageOp): boolean => Boolean(lstatOrNull(op.target)) && hashFile(op.target).sha256 === op.sha256;

function withPhase(dir: string, m: HarnessSnapshotManifest, phase: RestorePhase, files?: RestoreFileOp[]): HarnessSnapshotManifest {
  const restore = m.restore as NonNullable<HarnessSnapshotManifest['restore']>;
  return persistRestore(dir, m, { ...restore, phase, files: files ?? restore.files });
}

/**
 * Journaled all-or-nothing restore of the stores backed up in `dir`. Returns
 * the committed manifest. Before `swapping` any error reverts (live data
 * unchanged, phase `reverted`) and rethrows; an error during `swapping` is
 * rethrown with the journal left at `swapping` for roll-forward.
 */
export function restoreStores(
  dir: string,
  manifest: HarnessSnapshotManifest,
  kind: 'auto' | 'manual',
  opts: StoreRestoreOptions = {},
): HarnessSnapshotManifest {
  const rec = opts.record ?? manifest.stores;
  if (!rec) throw snapshotError('MANIFEST_INVALID');
  (opts.assertNoHolders ?? assertNoStoreHolders)(storeCheckPaths(rec));
  const staging = planStaging(dir, rec, manifest.jobId);
  const stageOps = staging.map((s) => s.op);
  let m = persistRestore(dir, manifest, {
    kind, scope: 'binary+data', startedAt: opts.now ?? Date.now(), phase: 'staging',
    files: stageOps, dataLossAck: opts.dataLossAck ?? false,
  });
  try {
    runStaging(staging, opts.beforeStep);
    const asideOps = planAsides(rec, manifest.jobId);
    m = withPhase(dir, m, 'asiding', [...stageOps, ...asideOps]);
    runAsides(asideOps, opts.beforeStep);
  } catch (error) {
    revertStoreRestore(dir, m);
    throw error;
  }
  m = withPhase(dir, m, 'swapping');
  swapIn(m.restore!.files, m.jobId, opts);
  return withPhase(dir, m, 'committed');
}

/** Backups swapped in where the journal moved nothing aside, and unchanged since: undoing takes them out again. */
function swappedIntoEmpty(ops: RestoreFileOp[]): string[] {
  const occupied = new Set(ops.filter((op) => op.op === 'aside').map((op) => databaseOf(op.target)));
  const staged = ops.filter((op) => op.op === 'stage' && !occupied.has(databaseOf(op.target))) as StageOp[];
  const targets = new Set(staged.filter(isInPlace).map((op) => op.target));
  const untouched = (target: string): boolean => SUFFIXES.map((suffix) => databaseOf(target) + suffix)
    .every((file) => targets.has(file) || !lstatOrNull(file));
  return [...targets].filter(untouched);
}

/** Undo of an interrupted restore: asides back, temps removed. A store created since is kept aside. */
export function revertStoreRestore(dir: string, m: HarnessSnapshotManifest, onSetAside?: SetAsideListener): HarnessSnapshotManifest {
  if (!m.restore) return m;
  const ops = m.restore.files;
  const moved = ops.filter((op) => op.op === 'aside');
  const pending = moved.filter((op) => lstatOrNull(op.aside));
  // An aside op with no aside file is an original still, or again, in its place.
  const originals = new Set(moved.filter((op) => !pending.includes(op)).map((op) => op.target));
  const swapping = m.restore.phase === 'swapping';
  const swappedIn = swapping ? ops.filter((op) => op.op === 'stage' && isInPlace(op)).length : 0;
  const strays = swapping ? swappedIntoEmpty(ops) : [];
  const setAside = moveStraysAside([...pending.map((op) => op.target), ...strays], originals, m.jobId);
  // The backups this restore had swapped in go aside too; only what is not one of them is news.
  if (setAside > swappedIn) onSetAside?.(setAside - swappedIn);
  for (const op of pending.reverse()) fs.renameSync(op.aside, op.target);
  for (const op of ops) if (op.op === 'stage') fs.rmSync(op.temp, { force: true });
  fsyncParents(ops);
  return withPhase(dir, m, 'reverted');
}

/** Completes a restore interrupted during `swapping`. */
export function rollForwardStoreRestore(dir: string, m: HarnessSnapshotManifest, onSetAside?: SetAsideListener): HarnessSnapshotManifest {
  swapIn(m.restore?.files ?? [], m.jobId, { onSetAside });
  return withPhase(dir, m, 'committed');
}

/**
 * Settles an interrupted journal: undone before `swapping`; from it the restore is completed, except
 * the automatic one of an ordinary update, which is undone so newer conversations stay live (ADR-275).
 */
export function resumeStoreRestore(dir: string, m: HarnessSnapshotManifest, onSetAside?: SetAsideListener): HarnessSnapshotManifest {
  const phase = m.restore?.phase;
  if (phase === 'staging' || phase === 'asiding') return revertStoreRestore(dir, m, onSetAside);
  if (phase !== 'swapping') return m;
  const ordinaryAuto = m.restore?.kind === 'auto' && m.kind !== 'crossing';
  return ordinaryAuto ? revertStoreRestore(dir, m, onSetAside) : rollForwardStoreRestore(dir, m, onSetAside);
}

/**
 * Older versions could lose the journal of a failed restore and leave a store only as this job's
 * aside. Every covered store that is missing while its aside exists is put back.
 */
export function returnLostAsides(m: HarnessSnapshotManifest): void {
  if (!m.stores || m.restore?.phase === 'committed' || (m.restore?.files.length ?? 0) > 0) return;
  for (const dir of new Set(m.stores.coverage.map((c) => c.dir))) {
    if (!lstatOrNull(dir)?.isDirectory()) continue;
    const files = fs.readdirSync(dir).map((name) => path.join(dir, name));
    const targetsOf = (artifact: string): string[] => files.filter((f) => f.endsWith(artifact)).map((f) => f.slice(0, -artifact.length));
    const lost = targetsOf(`${ASIDE_INFIX}${m.jobId}`).filter((target) => !lstatOrNull(databaseOf(target)));
    moveStraysAside(lost, new Set(), m.jobId);
    for (const target of lost) fs.renameSync(asidePath(target, m.jobId), target);
    for (const target of targetsOf(`${RESTORE_TEMP_INFIX}${m.jobId}`)) fs.rmSync(restoreTempPath(target, m.jobId), { force: true });
    fsyncPath(dir);
  }
}
