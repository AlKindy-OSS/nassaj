/**
 * harness version-status service (T-1749 / ADR-159 item 3 & item 7).
 *
 * Reads each harness's INSTALLED version through its single resolver's binary
 * (`<binary> --version`, hard timeout + kill), and — for npm-backed harnesses —
 * probes the LATEST published version from the npm registry with a bounded
 * timeout, a ~6h TTL cache, per-package rate limiting, and stale-on-failure
 * behaviour (a network failure with no fresh cache yields `state:"unknown"`,
 * never a throw or a crash). Assembles the exact `HarnessVersionStatus` wire
 * shape the client renders.
 *
 * Every external effect (spawn, fetch, clock) is injectable so the unit tests
 * exercise failure injection and fail-closed paths without touching the host.
 */

import { spawn } from 'node:child_process';
import os from 'node:os';

import {
  isVendorBinaryPinEnabled,
  PINNED_VENDOR_DIGESTS,
} from '@/services/isolation/vendor-binary-integrity.js';
import { appConfigDb } from '@/modules/database/index.js';
import { changesOpenCodeGeneration, isOpenCodeCrossed } from '@/modules/providers/list/opencode/adapter/install-layout.js';
import { HARNESS_BINARY_SPECS, HarnessBinaryUnresolvedError, toHarnessBinaryId } from '@/shared/harness-binaries.js';
import { ALL_HARNESS_UPDATERS_OFF_ENV } from '@/shared/harness-updater-switches.js';

import type {
  HarnessUpdateJob,
  HarnessVersionDrift,
  HarnessIntegrationUpdate,
  HarnessVersionStatus,
} from '../../../../shared/harness-update.contract.js';


import { readCapped } from './bounded-fetch.js';
import { harnessProofDiagnostics } from './diagnostics/harness-proofs.js';
import { dshIntegrationStatus } from './npm-lock/dsh-pipeline-update.js';
import {
  deriveHarnessNotices,
  getHarnessDescriptor,
  HARNESS_IDS,
  HARNESS_UPDATE_DESCRIPTORS,
  isVersionAdvance, parseVersionOutput, reviewedPinTarget,
  type HarnessDescriptor,
  type HarnessLatestProbe,
} from './descriptors.js';
import { activeHarnessJobId, isHarnessLeased } from './lease.js';
import { openCodeCrossingOffer } from './opencode-crossing/crossing-deps.js';
import { OPENCODE_GEN2_PACKAGE } from './opencode-crossing/gen2-release.js';
import { isHarnessRecoveryBlocked } from './spawn-admission.js';
import { observeInstalledVersion, type DriftAudit, type VersionLedger } from './version-drift.js';

/** Hard cap on a `--version` read; the child is killed past it. */
export const VERSION_READ_TIMEOUT_MS = 10_000;
/** Latest-version cache TTL. */
export const LATEST_TTL_MS = 6 * 60 * 60 * 1000;
/** Minimum spacing between live npm probes for the same package. */
export const LATEST_RATE_LIMIT_MS = 5 * 60 * 1000;
/** Hard cap on a latest-version network probe. */
export const LATEST_PROBE_TIMEOUT_MS = 8_000;
/**
 * In-memory TTL for the INSTALLED-version probe (item 9). Every status read used
 * to spawn `<binary> --version` per harness — with ten harnesses and a 3s client
 * poll that was ~200 spawns/minute per open settings tab. The version on disk
 * only changes through an update job, which invalidates this cache explicitly,
 * so a short TTL is both cheap and correct.
 */
export const INSTALLED_TTL_MS = 60_000;

export interface VersionStatusDeps {
  /** Reads `<cmd> <args>` and resolves its trimmed stdout (or null on failure). */
  runVersion?: (cmd: string, args: string[]) => Promise<string | null>;
  /** Fetches the npm `latest` dist-tag version for `pkg` (or null on failure). */
  fetchNpmLatest?: (pkg: string) => Promise<string | null>;
  /** Reads the `version` of a vendor release manifest (or null on failure). */
  fetchManifestVersion?: (url: string) => Promise<string | null>;
  /** Drift ledger (app_config by default). */
  versionLedger?: VersionLedger;
  /** Drift audit sink (`harness_version_drift` row by default). */
  driftAudit?: DriftAudit;
  now?: () => number;
  isLeased?: (provider: string) => boolean;
  activeJobId?: (provider: string) => string | null;
  /** Reads the in-memory job paired with the lease, when this process owns it. */
  getJob?: (jobId: string) => HarnessUpdateJob | null;
  /** Reads the durable pre-mutation/recovery fence. */
  recoveryBlocked?: (provider: string) => boolean;
  pinEnabled?: () => boolean;
  /** Durable "restore-compatible ran successfully here" flag (T-1871). */
  compatVerified?: (provider: string) => boolean;
  /** Server env the operator overrides are read from (process.env by default). */
  serverEnv?: NodeJS.ProcessEnv;
}

/** Harnesses whose launches skip the managed install-tree check under an override. */
const TREE_CHECKED_HARNESSES: ReadonlySet<string> = new Set(['dsh']);

/** T-2091: the dsh update pipeline's status (installed | checking | held | switched | rolled_back). */
function integrationUpdateFact(provider: string, home: string): Pick<HarnessVersionStatus, 'integrationUpdate'> {
  if (provider !== 'dsh') return {};
  const status = dshIntegrationStatus(home);
  return status ? { integrationUpdate: status as HarnessIntegrationUpdate } : {};
}

/** T-2086: the operator override in force for `provider`, never silent (no path). */
function operatorOverrideFact(provider: string, env: NodeJS.ProcessEnv): Pick<HarnessVersionStatus, 'operatorOverride'> {
  const id = toHarnessBinaryId(provider);
  const overrideEnv = id ? HARNESS_BINARY_SPECS[id].overrideEnv : null;
  if (!overrideEnv || (env[overrideEnv] ?? '').trim() === '') return {};
  return { operatorOverride: { env: overrideEnv, treeCheckSkipped: TREE_CHECKED_HARNESSES.has(provider) } };
}

interface LatestCacheEntry {
  version: string | null;
  fetchedAt: number;
  lastAttemptAt: number;
}

const latestCache = new Map<string, LatestCacheEntry>();

interface InstalledCacheEntry {
  raw: string | null;
  readAt: number;
}

/** harness id → last `--version` read. */
const installedCache = new Map<string, InstalledCacheEntry>();

/**
 * Drops the cached installed version for one harness (or all of them). Called by
 * the update service the moment an update job changes the bytes on disk, so the
 * next status read reports the NEW version instead of a stale cached one.
 */
export function invalidateInstalledVersion(provider?: string): void {
  if (provider) installedCache.delete(provider);
  else installedCache.clear();
}

let testDeps: VersionStatusDeps | null = null;

/**
 * Test hook: default dependencies for every status read (null restores the
 * real probes). Route tests use it so no test ever spawns a real harness
 * `--version` or reaches the npm / GitHub registries.
 */
export function _setVersionStatusTestDeps(next: VersionStatusDeps | null): void {
  testDeps = next;
}

/** Test hook: clear the latest-version AND installed-version caches. */
export function _resetLatestCache(): void {
  latestCache.clear();
  installedCache.clear();
}

/** Reads the installed version through the TTL cache. Never throws. */
async function readInstalledVersion(
  descriptor: HarnessDescriptor,
  runVersion: (cmd: string, args: string[]) => Promise<string | null>,
  now: () => number,
): Promise<string | null> {
  const t = now();
  const cached = installedCache.get(descriptor.id);
  if (cached && t - cached.readAt < INSTALLED_TTL_MS) return cached.raw;
  // An unresolved CLI (HarnessBinaryUnresolvedError) reads as "no version";
  // anything else is a real fault and propagates.
  let binary = '';
  try {
    binary = descriptor.resolveBinary();
  } catch (error) {
    if (!(error instanceof HarnessBinaryUnresolvedError)) throw error;
  }
  const raw = await runVersion(binary, descriptor.versionArgs);
  installedCache.set(descriptor.id, { raw, readAt: t });
  return raw;
}

/**
 * ADR-227 / T-2098: the parsed installed version of one harness through the same
 * TTL cache as the status read (no latest-version probe, no network). Null when
 * the harness is unknown, unresolved or unreadable. Strict post-update health
 * checks bypass the display cache and require a clean CLI exit.
 */
export async function readInstalledHarnessVersion(
  idOrAlias: string, opts: { strict?: boolean } = {},
): Promise<string | null> {
  const descriptor = getHarnessDescriptor(idOrAlias);
  if (!descriptor) return null;
  try {
    if (opts.strict) {
      const run = testDeps?.runVersion ?? ((cmd, args) => defaultRunVersion(cmd, args, true));
      return parseVersionOutput(await run(descriptor.resolveBinary(), descriptor.versionArgs));
    }
    const raw = await readInstalledVersion(descriptor, testDeps?.runVersion ?? defaultRunVersion, testDeps?.now ?? Date.now);
    return parseVersionOutput(raw);
  } catch {
    return null;
  }
}

/** Default installed-version reader: spawn with a hard timeout + kill. */
function defaultRunVersion(cmd: string, args: string[], strict = false): Promise<string | null> {
  return new Promise((resolve) => {
    if (!cmd) {
      resolve(null);
      return;
    }
    let settled = false;
    let out = '';
    let child: ReturnType<typeof spawn> | null = null;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child?.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      done(null);
    }, VERSION_READ_TIMEOUT_MS);
    try {
      child = spawn(cmd, args, {
        stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...ALL_HARNESS_UPDATERS_OFF_ENV },
      });
    } catch {
      done(null);
      return;
    }
    child.stdout?.on('data', (b) => {
      out += b.toString();
    });
    // Some CLIs print the banner to stderr; capture both.
    child.stderr?.on('data', (b) => {
      out += b.toString();
    });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 || (!strict && out.trim() !== '') ? out : null));
  });
}

/** Cap of a published version document (measured: npm 3.5 KB, agy 0.3 KB). */
const PUBLISHED_VERSION_MAX_BYTES = 64 * 1024;

/** The `version` of a published JSON document: bounded in time and size, never from another address. */
export async function fetchPublishedVersion(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LATEST_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'error', headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const bytes = await readCapped(res, PUBLISHED_VERSION_MAX_BYTES, controller.signal);
    const body = JSON.parse(Buffer.from(bytes).toString('utf8')) as { version?: unknown };
    return typeof body.version === 'string' ? body.version : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort(); // drops the unread rest of a refused answer
  }
}

/** Default latest probe: npm registry `latest` dist-tag. */
const defaultFetchNpmLatest = (pkg: string) => fetchPublishedVersion(
  `https://registry.npmjs.org/${encodeURIComponent(pkg).replace('%40', '@')}/latest`,
);

/**
 * Returns the latest version for `source` (a package or a manifest address) honouring cache TTL, rate limit and
 * stale-on-failure. `{ version, stale }` — `version` is null only when there is
 * neither a fresh nor a stale value (→ caller marks state `unknown`).
 */
async function resolveLatest(
  source: string,
  fetchLatest: (source: string) => Promise<string | null>,
  now: () => number,
): Promise<{ version: string | null; stale: boolean }> {
  const t = now();
  const cached = latestCache.get(source);
  if (cached && cached.version !== null && t - cached.fetchedAt < LATEST_TTL_MS) {
    return { version: cached.version, stale: false };
  }
  // Rate limit: do not hammer the vendor. Within the window, reuse whatever we have.
  if (cached && t - cached.lastAttemptAt < LATEST_RATE_LIMIT_MS) {
    return { version: cached.version, stale: cached.version !== null };
  }
  const fresh = await fetchLatest(source);
  if (fresh !== null && /^\d+\.\d+\.\d+$/u.test(fresh)) {
    latestCache.set(source, { version: fresh, fetchedAt: t, lastAttemptAt: t });
    return { version: fresh, stale: false };
  }
  // No answer, or not a plain x.y.z: keep any prior value as stale; record the attempt.
  latestCache.set(source, {
    version: cached?.version ?? null,
    fetchedAt: cached?.fetchedAt ?? 0,
    lastAttemptAt: t,
  });
  return { version: cached?.version ?? null, stale: cached?.version != null };
}

/** The probe of the line `installed` is on: OpenCode 2 is published apart from OpenCode 1 (ADR-275 S4). */
function latestProbeOf(descriptor: HarnessDescriptor, installed: string | null): HarnessLatestProbe {
  const crossed = descriptor.majorCrossing === 'opencode-2' && isOpenCodeCrossed(installed);
  return crossed ? { kind: 'npm', pkg: OPENCODE_GEN2_PACKAGE } : descriptor.latestProbe;
}

/**
 * Runs the latest probe of the installed line through the shared cache; null = no probe. A latest
 * of another OpenCode generation is no update of this one: no version, `newGeneration` set.
 */
async function probeLatest(
  descriptor: HarnessDescriptor,
  deps: VersionStatusDeps,
  now: () => number,
  installed: string | null = null,
): Promise<{ version: string | null; stale: boolean; newGeneration?: boolean } | null> {
  const probe = latestProbeOf(descriptor, installed);
  if (!probe) return null;
  if (probe.kind === 'reviewed-pin') return { version: reviewedPinTarget(), stale: false };
  if (probe.kind === 'release-manifest') {
    return resolveLatest(probe.url, deps.fetchManifestVersion ?? fetchPublishedVersion, now);
  }
  const latest = await resolveLatest(probe.pkg, deps.fetchNpmLatest ?? defaultFetchNpmLatest, now);
  const otherLine = descriptor.majorCrossing !== null && changesOpenCodeGeneration(installed, latest.version);
  return otherLine ? { version: null, stale: false, newGeneration: true } : latest;
}

/**
 * Latest published version of `descriptor` through the shared probe cache
 * (null when the harness has no probe or the probe has no answer). Used by the
 * update service to name the target of a pinBreak ack (armed pin only).
 */
export async function probeLatestVersion(descriptor: HarnessDescriptor): Promise<string | null> {
  const installed = descriptor.majorCrossing === null ? null : await readInstalledHarnessVersion(descriptor.id);
  const latest = await probeLatest(descriptor, testDeps ?? {}, Date.now, installed);
  return latest?.version ?? null;
}

/** Drift verdict; a failing ledger omits the field instead of failing the read. */
function driftOf(
  descriptor: HarnessDescriptor,
  installedVersion: string,
  deps: VersionStatusDeps,
  now: () => number,
): HarnessVersionDrift | undefined {
  try {
    return observeInstalledVersion(descriptor.id, installedVersion, {
      ledger: deps.versionLedger,
      audit: deps.driftAudit,
      nowIso: () => new Date(now()).toISOString(),
    });
  } catch {
    return undefined;
  }
}

/**
 * True when the pin is armed AND this harness is in the frozen pin table AND
 * the harness has no snapshot rollback. A snapshot-backed harness is never
 * refused outright: leaving the pin needs a server-built `pinBreak`
 * acknowledgement instead (T-1871 §9), and the pin itself never changes.
 */
export function isHarnessPinRefused(
  descriptor: HarnessDescriptor,
  pinEnabled: () => boolean,
): boolean {
  return (
    descriptor.snapshot === null
    && descriptor.pinKey !== null
    && descriptor.pinKey in PINNED_VENDOR_DIGESTS
    && pinEnabled()
  );
}

/** T-1871 descriptor facts every status row carries (all optional on the wire). */
function updateFacts(
  descriptor: HarnessDescriptor,
  compatVerified: (provider: string) => boolean,
): Pick<HarnessVersionStatus, 'manualOnly' | 'notices' | 'restoreCompatible'> {
  const restore = descriptor.restoreCompatible;
  const notices = deriveHarnessNotices(descriptor);
  return {
    ...(descriptor.manualOnly ? { manualOnly: true } : {}),
    ...(notices ? { notices } : {}),
    ...(restore ? { restoreCompatible: { version: restore.version, verified: safeFlag(compatVerified, descriptor.id) } } : {}),
  };
}

/** B-2083: on OpenCode 2 the gen-1 asset is not offered; the way back is the crossing rollback. */
function withoutRestoreCompatible<T extends { restoreCompatible?: unknown }>(row: T): Omit<T, 'restoreCompatible'> {
  const copy: Partial<T> = { ...row };
  delete copy.restoreCompatible;
  return copy as Omit<T, 'restoreCompatible'>;
}

function safeFlag(read: (provider: string) => boolean, provider: string): boolean {
  try {
    return read(provider);
  } catch {
    return false;
  }
}

/** Spreads `drift` only when the ledger answered (the field stays optional). */
function withDrift(drift: HarnessVersionDrift | undefined): { drift?: HarnessVersionDrift } {
  return drift === undefined ? {} : { drift };
}

const COMPAT_VERIFIED_PREFIX = 'harness_restore_compatible_verified:';

/** Durable flag: a real restore-compatible run of `provider` succeeded on this host. */
export function isRestoreCompatibleVerified(provider: string): boolean {
  return appConfigDb.get(`${COMPAT_VERIFIED_PREFIX}${provider}`) === '1';
}

/** Sets the flag above; only a verified restore-compatible run calls it. */
export function markRestoreCompatibleVerified(provider: string): void {
  appConfigDb.set(`${COMPAT_VERIFIED_PREFIX}${provider}`, '1');
}

/** Computes the full status for one harness. Never throws. */
export async function getHarnessVersionStatus(
  idOrAlias: string,
  callDeps: VersionStatusDeps = {},
): Promise<HarnessVersionStatus | null> {
  const deps: VersionStatusDeps = { ...(testDeps ?? {}), ...callDeps };
  const descriptor = getHarnessDescriptor(idOrAlias);
  if (!descriptor) return null;

  const runVersion = deps.runVersion ?? defaultRunVersion;
  const now = deps.now ?? Date.now;
  const leased = (deps.isLeased ?? isHarnessLeased)(descriptor.id);
  const activeJobId = (deps.activeJobId ?? activeHarnessJobId)(descriptor.id);
  const activeJob = activeJobId === null ? null : deps.getJob?.(activeJobId) ?? null;
  const pinEnabled = deps.pinEnabled ?? (() => isVendorBinaryPinEnabled());
  const checkedAt = new Date(now()).toISOString();

  let recoveryBlocked = false;
  if (descriptor.updatable) {
    try {
      recoveryBlocked = (deps.recoveryBlocked ?? isHarnessRecoveryBlocked)(descriptor.id);
    } catch {
      recoveryBlocked = true;
    }
  }

  const activeIntent = leased
    && activeJobId !== null
    && (activeJob?.status === 'queued' || activeJob?.status === 'running');
  const failedRecovery = activeJob?.status === 'failed'
    && activeJob.error?.code === 'recovery_failed';

  const base = {
    provider: descriptor.id,
    checkedAt,
    updating: activeIntent,
    activeJobId: activeIntent ? activeJobId : null,
    ...updateFacts(descriptor, deps.compatVerified ?? isRestoreCompatibleVerified),
    ...operatorOverrideFact(descriptor.id, deps.serverEnv ?? process.env),
    ...integrationUpdateFact(descriptor.id, os.homedir()),
  };

  // The same durable marker is written before the first installation mutation
  // and retained after an unverified recovery. A coherent live job+lease means
  // the mutation is still legitimately running. Every other marked state is a
  // restart-safe recovery failure. Neither case may probe the changing binary.
  if (recoveryBlocked && activeIntent) {
    return {
      ...base,
      state: 'unknown',
      installedVersion: null,
      latestVersion: null,
      upToDate: null,
      updatable: false,
      reason: null,
    };
  }
  if (recoveryBlocked || failedRecovery) {
    return {
      ...base,
      updating: false,
      activeJobId: null,
      state: 'unknown',
      installedVersion: null,
      latestVersion: null,
      upToDate: null,
      updatable: false,
      reason: 'recovery_failed',
    };
  }

  // Hosted, no local CLI.
  if (descriptor.state === 'no-cli') {
    return {
      ...base,
      state: 'no-cli',
      installedVersion: null,
      latestVersion: null,
      upToDate: null,
      updatable: false,
      reason: descriptor.reason,
    };
  }

  // Read the installed version through the single resolver (TTL-cached).
  const rawVersion = await readInstalledVersion(descriptor, runVersion, now);
  const installedVersion = parseVersionOutput(rawVersion);

  // Managed-external with an unreadable version: unchanged pre-T-1871 shape.
  if (installedVersion === null && descriptor.state === 'managed-external') {
    return {
      ...base,
      state: 'managed-external',
      installedVersion: null,
      latestVersion: null,
      upToDate: null,
      updatable: false,
      reason: descriptor.reason ?? 'managed-external',
    };
  }

  // Binary not installed / unreadable → treat as no local CLI (never a crash).
  if (installedVersion === null) {
    return {
      ...base,
      state: 'no-cli',
      installedVersion: null,
      latestVersion: null,
      upToDate: null,
      updatable: false,
      reason: 'not-installed',
    };
  }

  const pinArmed = pinEnabled();
  const proofs = harnessProofDiagnostics(descriptor.id, installedVersion);
  const crossingLatest = descriptor.majorCrossing === 'opencode-2' && !isOpenCodeCrossed(installedVersion)
    ? await resolveLatest(OPENCODE_GEN2_PACKAGE, deps.fetchNpmLatest ?? defaultFetchNpmLatest, now).catch(() => null)
    : null;
  const crossing = descriptor.majorCrossing === 'opencode-2'
    ? openCodeCrossingOffer(installedVersion, crossingLatest?.stale ? null : crossingLatest?.version ?? null)
    : null;
  const annotated = {
    ...(descriptor.majorCrossing === 'opencode-2' ? withoutRestoreCompatible(base) : base),
    ...withDrift(driftOf(descriptor, installedVersion, deps, now)),
    ...(proofs.length > 0 ? { proofs } : {}),
    ...(crossing ? { crossing } : {}),
  };

  // Managed-external: installed but nassaj cannot update in place. A latest probe
  // (when the descriptor has one) is informational only; updatable stays false.
  if (descriptor.state === 'managed-external') {
    const latest = await probeLatest(descriptor, deps, now);
    const latestVersion = latest?.version ?? null;
    return {
      ...annotated,
      state: 'managed-external',
      installedVersion,
      latestVersion,
      upToDate: latestVersion === null ? null : installedVersion === latestVersion,
      updatable: false,
      reason: descriptor.reason ?? 'managed-external',
    };
  }

  // Digest-pin refusal (item 5): armed pin + pinned harness → not updatable.
  if (isHarnessPinRefused(descriptor, () => pinArmed)) {
    return {
      ...annotated,
      state: 'updatable',
      installedVersion,
      latestVersion: null,
      upToDate: null,
      updatable: false,
      reason: 'pinned',
    };
  }

  // Only the individual migration takes a snapshot of each member's store.
  // A legacy patch would leave the installed binary unable to start a chat.
  if (descriptor.majorCrossing === 'opencode-2' && !isOpenCodeCrossed(installedVersion)) {
    return {
      ...annotated, state: crossing ? 'updatable' : 'unknown', installedVersion,
      latestVersion: crossing?.toVersion ?? null, upToDate: crossing ? false : null,
      updatable: false, reason: crossing ? 'new-generation' : 'probe-failed',
    };
  }

  const latest = await probeLatest(descriptor, deps, now, installedVersion);
  if (latest) {
    const { version: latestVersion, stale } = latest;
    if (latest.newGeneration) {
      return {
        ...annotated,
        state: 'updatable',
        installedVersion,
        latestVersion: null,
        upToDate: null,
        updatable: false,
        reason: 'new-generation',
      };
    }
    if (latestVersion === null) {
      // Probe failed with no cache: the newest release is unknown, but the
      // updater is idempotent, so the button stays offered (never guess a version).
      return {
        ...annotated,
        state: 'updatable',
        installedVersion,
        latestVersion: null,
        upToDate: null,
        updatable: descriptor.updatable,
        reason: 'probe-failed',
      };
    }
    // A cached latest may be older than what is installed. dsh's is a reviewed reference, not the newest.
    const upToDate = descriptor.batchTargetsLatest
      ? !isVersionAdvance(installedVersion, latestVersion) : installedVersion === latestVersion;
    return {
      ...annotated,
      state: 'updatable',
      installedVersion,
      latestVersion,
      upToDate,
      updatable: descriptor.updatable,
      reason: stale ? 'latest-stale' : upToDate ? null : 'update-available',
    };
  }

  // No cheap latest probe (native self-updaters): show installed, no comparison.
  // The updater is idempotent, so the button is still safe to press.
  return {
    ...annotated,
    state: 'updatable',
    installedVersion,
    latestVersion: null,
    upToDate: null,
    updatable: descriptor.updatable,
    reason: 'no-latest-probe',
  };
}

/** Computes statuses for ALL harnesses (stable order). Never throws. */
export async function getAllHarnessVersionStatuses(
  deps: VersionStatusDeps = {},
): Promise<HarnessVersionStatus[]> {
  const out: HarnessVersionStatus[] = [];
  for (const id of HARNESS_IDS) {
    const status = await getHarnessVersionStatus(id, deps);
    if (status) out.push(status);
  }
  return out;
}

export { HARNESS_UPDATE_DESCRIPTORS };
