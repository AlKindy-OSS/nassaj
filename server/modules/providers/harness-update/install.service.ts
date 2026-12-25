/**
 * Owner CLI install of a missing harness (T-2062; architect design + qa
 * C1–C9). `POST /api/providers/:id/install` starts a job in the shared harness
 * job store (polled at `GET /update-jobs/:jobId`, `kind: 'install'`).
 *
 * Refused before any download or child process when: platform mode (C2), an
 * operator override env is set, the CLI already resolves, or something that
 * is not "not installed" sits in its place (C3), or the harness lease is held
 * (C8). opencode installs the latest, digest-verified asset at the measured
 * path (C1); codex downloads the vendor install.sh into a private 0700 dir,
 * audits its sha256 and runs `sh <file>` under a scrubbed env (C5) with a
 * 5-minute process-group timeout. Success is proven only by the SAME
 * resolvers every launch uses (C4).
 *
 * ADR-215 stage A adds antigravity (agy) on the same script path, an
 * allow-list installer env for every script (ش7/ش8), one global install slot,
 * a HOME free-space precheck and the owned-path cleanup of install-cleanup.ts
 * (ش4/ش5). The full script sha256 is logged with an "unreviewed" warning when
 * it is not in the descriptor's reviewed list (owner decision Q1 = option A).
 *
 * ADR-276 D10: Windows runs the same job with its own sources, variables, work
 * folder and proof of origin (install-windows.ts, os-signature.ts). In the
 * desktop edition a running install also counts as work, so nothing closes the
 * application in the middle of it.
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { OPENCODE2_SELF_TEST_DIR_PREFIX } from '@/modules/providers/list/opencode/adapter/gen2/self-test.js';
import { HarnessBinaryUnresolvedError, HARNESS_BINARY_SPECS, resolveHarnessBinary } from '@/shared/harness-binaries.js';
import { resolveCodexMachineRuntime } from '@/shared/codex-executable.js';
import { ALL_HARNESS_UPDATERS_OFF_ENV } from '@/shared/harness-updater-switches.js';
import { AppError, resolveOpenCodeBinaryPath } from '@/shared/utils.js';
import { acquireApplicationWriterLease, runOutsideWriterContext } from '@/services/update-writer-lease.js';

import type { HarnessUpdateJob } from '../../../../shared/harness-update.contract.js';
import {
  isInstallableHarness,
  type HarnessInstallJobErrorCode,
  type InstallableHarnessId,
} from '../../../../shared/harness-install.contract.js';
import { desktopProfileActive } from '../../../platform/desktop-profile.js';
import { ownerUid } from '../../../platform/owner-only.js';
import { isProgramFile } from '../../../platform/windows-programs.js';

import { parseVersionOutput } from './descriptors.js';
import { assertInstallOffered } from './install-offer.js';
import {
  HARNESS_INSTALL_SOURCES,
  type HarnessInstallSource,
  type OwnedPath,
  type ScriptInstallSource,
  WINDOWS_INSTALL_SOURCES,
} from './install-sources.js';
import { InstallError } from './install-error.js';
import {
  assertRanOnWindows,
  FIRST_RUN_TIMEOUT_MS,
  installSentence,
  installWorkFolder,
  onWindows,
  prepareWorkFolder,
  windowsInstallEnv,
  windowsInstallError,
} from './install-windows.js';
import { removeTree } from '../../../platform/held-files.js';
import { readAuthenticode } from './os-signature.js';
import { acquireHarnessLease, releaseHarnessLease } from './lease.js';
import { installNpmLockTarget, type NpmLockContext } from './npm-lock/npm-lock-install.js';
import { activeNpmLockSource } from './npm-lock/npm-lock-source.js';
import { currentVersion, NpmLockError, type NpmLockInstallSource } from './npm-lock/pins.js';
import { npmLockLaunchRefusal } from './npm-lock/trust.js';
import { snapshotError } from './snapshot/errors.js';
import { RESTORE_TEMP_INFIX } from './snapshot/paths.js';
import { newestGen2Release } from './opencode-crossing/gen2-release.js';
import type { AssetInstallOptions, ReleaseAssetSpec } from './opencode-asset.js';
import { downloadVerified, fetchAllowed } from './opencode-asset.js';
import { readCapped } from './bounded-fetch.js';
import type { RunCommandOptions } from './run-command.js';
import { resolveSnapshotRuntime } from './snapshot-runtime.js';
import {
  appendDigestLog,
  appendLog,
  failJob,
  makeJob,
  setJob,
  storeJob,
  toPublic,
  type HarnessAuditFn,
  type InternalJob,
  type RunResult,
} from './update-jobs.js';
import { invalidateInstalledVersion } from './version-status.service.js';
import { existingOwnedPaths, removeAppearedOwnedPaths, type CleanupResult } from './install-cleanup.js';
import {
  detectClaudePlatform,
  binaryUrl,
  currentPlatformFacts,
  findGpgv,
  resolvePublishedRelease,
  resolveSignedRelease,
  SignedManifestError,
  type SignedManifestSource,
  type VerifiedRelease,
} from './signed-manifest.js';
import {
  detectNpmGlobalClaude,
  existingSystemCopies,
  npmGlobalPrefixes,
  SYSTEM_CLAUDE_PATHS,
} from './claude-preflight.js';
import type { AckTokenService } from './confirmation.js';
import { hashFile } from './snapshot/durable-fs.js';

/** Prefix of every codex install staging dir (boot removes orphans). */
export const INSTALL_DIR_PREFIX = 'nassaj-harness-install-';
/** Fixed PATH of the installer child (C5). */
export const INSTALL_PATH_ENV = '/usr/local/bin:/usr/bin:/bin';
/**
 * Keys copied from the base env into an installer child (ADR-215 §3.5, ش7):
 * locale, identity and proxies only. Everything else (ANTHROPIC_*, CLAUDE_*,
 * GEMINI_*, CODEX_*, XDG_*, node and npm runtime options …) never reaches it.
 */
const INSTALL_ENV_PASS: readonly string[] = Object.freeze([
  'LANG', 'LC_ALL', 'USER', 'LOGNAME',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'https_proxy', 'http_proxy', 'no_proxy', 'all_proxy',
  // TLS trust for curl behind an intercepting proxy (no code-loading effect).
  'SSL_CERT_FILE', 'CURL_CA_BUNDLE',
]);
/**
 * SHELL passes only as a plain absolute path: codex's install.sh picks the
 * profile it edits from it (`pick_profile`), so dropping it would move codex's
 * PATH line from ~/.bashrc to ~/.profile (ش7 parity). agy ignores it (measured).
 */
const SAFE_SHELL = /^\/[A-Za-z0-9._/-]+$/u;

/** Everything the install flow reaches outside its own logic (tests inject). */
export interface InstallDeps {
  fetchImpl: typeof fetch;
  runCommand: (cmd: string, args: string[], opts: RunCommandOptions) => Promise<RunResult>;
  runVersion: (cmd: string, args: string[]) => Promise<string | null>;
  installCompatAsset: (opts: AssetInstallOptions) => Promise<void>;
  /** Resolve the latest OpenCode release and its registry integrity value. */
  newestOpenCodeAsset: typeof newestGen2Release;
  cleanEnv: () => NodeJS.ProcessEnv;
  audit: HarnessAuditFn;
  home: () => string;
  isPlatform: () => boolean;
  serverEnv: () => NodeJS.ProcessEnv;
  stagingParent: string;
  /** Registry resolver: a path, or a HarnessBinaryUnresolvedError. */
  resolveBinary: (id: InstallableHarnessId) => string;
  /** Launch-resolver proof of a usable install; its version (throws otherwise). */
  verifyInstalled: (id: InstallableHarnessId, deps: InstallDeps, expectedVersion?: string) => Promise<string>;
  sources: Readonly<Partial<Record<InstallableHarnessId, HarnessInstallSource>>>;
  now: () => number;
  /** Free bytes on the filesystem holding `dir` (ش4 precheck). */
  freeBytes: (dir: string) => number;
  /** Overall download deadlines (qa I-1): installer script and opencode asset. */
  scriptDownloadTimeoutMs: number;
  assetDownloadTimeoutMs: number;
  /** ADR-215 stage B (claude): verifier, platform, pre-run facts, acks, binary deadline. */
  gpgvPath: () => string | null;
  claudePlatform: () => string | null;
  systemClaudePaths: readonly string[];
  npmPrefixes: (home: string) => string[];
  acks: () => AckTokenService;
  binaryDownloadTimeoutMs: number;
  /** Desktop edition: counts this install as running work (ADR-276 D10 point 6). Null on a server (ADR-159). */
  acquireWriterLease: (() => Promise<{ release: () => void }>) | null;
}

/** 330 MB over a home connection of 1.5 Mbit/s and more (Windows). */
const HOME_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
/** How long the cleanup of a failed install waits for a file another program holds (Windows). */
const CLEANUP_WAIT_MS = 30_000;
const CLEANUP_PAUSE_MS = 500;

/** The company whose signature the Windows program of Claude must carry. */
const CLAUDE_PUBLISHER = 'Anthropic, PBC';

/** Mutable facts of one run that the failure audit must still see (qa I-2). */
interface InstallRunFacts {
  sha256: string | null;
  /** True when the digest is in the descriptor's reviewed list. */
  reviewed: boolean | null;
  /** Home-relative paths the cleanup removed (audited). */
  removedPaths: string[];
  /** claude: the signed manifest version and key that verified it. */
  manifestVersion?: string;
  keyFingerprint?: string;
}

/** C4: the launch resolvers (codex machine release / opencode registry + digest pin). */
async function defaultVerifyInstalled(
  id: InstallableHarnessId,
  deps: InstallDeps,
  expectedVersion?: string,
): Promise<string> {
  if (onWindows()) return verifyWindowsInstalled(id, deps, expectedVersion);
  if (id === 'codex') {
    const runtime = resolveCodexMachineRuntime();
    resolveHarnessBinary('codex');
    return runtime.version;
  }
  if (id === 'claude') return verifyClaudeInstalled(deps, expectedVersion);
  if (id === 'dsh') return verifyNpmLockInstalled(deps, expectedVersion);
  if (id === 'antigravity') {
    // M-1: the vendor script ends with `agy install || true`; only the
    // registry resolver plus a parsed --version prove the install.
    const version = parseVersionOutput(await deps.runVersion(resolveHarnessBinary('antigravity'), ['--version']));
    if (!version) throw new Error('agy version unreadable');
    return version;
  }
  const version = parseVersionOutput(await deps.runVersion(resolveOpenCodeBinaryPath(), ['--version']));
  if (!version) throw new Error('opencode version unreadable');
  return version;
}

/** `--version` of a program that may never have run before; on Windows with the job's variables and more time. */
async function readProgramVersion(program: string, deps: InstallDeps): Promise<string | null> {
  if (!onWindows()) return parseVersionOutput(await deps.runVersion(program, ['--version']));
  const result = await deps.runCommand(program, ['--version'],
    { env: { ...installerEnv(deps), ...ALL_HARNESS_UPDATERS_OFF_ENV }, timeoutMs: FIRST_RUN_TIMEOUT_MS });
  assertRanOnWindows(result);
  return parseVersionOutput(result.stdout.trim() !== '' ? result.stdout : result.stderr);
}

/** Windows: the launches find a program, and the installed file answers with its version. */
async function verifyWindowsInstalled(id: InstallableHarnessId, deps: InstallDeps, expectedVersion?: string): Promise<string> {
  // Paths are not compared: Windows writes one folder in several ways, and nothing was found before this job.
  if (!path.isAbsolute(deps.resolveBinary(id))) throw Object.assign(new Error('not found by launches'), { code: 'launcher_missing' });
  const program = finalPathOf(id, deps);
  const version = await readProgramVersion(program, deps);
  if (!version || (expectedVersion && version !== expectedVersion)) {
    throw Object.assign(new Error('version mismatch'), { code: 'version_mismatch' });
  }
  return version;
}

/**
 * qa M1: the launcher the registry resolves must lead (realpath) to the
 * checksum-verified `versions/<v>` of THIS job, and `--version` must be <v>.
 */
async function verifyClaudeInstalled(deps: InstallDeps, expectedVersion?: string): Promise<string> {
  if (!expectedVersion) throw Object.assign(new Error('no verified release'), { code: 'release_unknown' });
  const launcher = resolveHarnessBinary('claude');
  const versionFile = path.join(deps.home(), '.local', 'share', 'claude', 'versions', expectedVersion);
  if (fs.realpathSync(launcher) !== fs.realpathSync(versionFile)) {
    throw Object.assign(new Error('launcher elsewhere'), { code: 'launcher_mismatch' });
  }
  const version = parseVersionOutput(await deps.runVersion(launcher, ['--version']));
  if (version !== expectedVersion) throw Object.assign(new Error('version mismatch'), { code: 'version_mismatch' });
  return version;
}

/**
 * T-2086 S4: the registry launcher is the link to `<v>`'s entry, the tree of
 * `<v>` holds a `verified` full-manifest verdict, and `dsh --version` is `<v>`.
 */
async function verifyNpmLockInstalled(deps: InstallDeps, expectedVersion?: string): Promise<string> {
  const source = activeNpmLockSource();
  if (!expectedVersion) throw Object.assign(new Error('no pin'), { code: 'release_unknown' });
  const launcher = resolveHarnessBinary('dsh');
  if (currentVersion(source, deps.home()) !== expectedVersion) {
    throw Object.assign(new Error('launcher elsewhere'), { code: 'launcher_mismatch' });
  }
  const refusal = npmLockLaunchRefusal(launcher, deps.home());
  if (refusal) throw Object.assign(new Error(refusal), { code: refusal });
  const version = parseVersionOutput(await deps.runVersion(launcher, ['--version']));
  if (version !== expectedVersion) throw Object.assign(new Error('version mismatch'), { code: 'version_mismatch' });
  return version;
}

/** What differs on Windows: its sources and work folder, no `gpgv`, and no npm that an installer could call. */
function windowsDeps(): Partial<InstallDeps> {
  return {
    assetDownloadTimeoutMs: HOME_DOWNLOAD_TIMEOUT_MS, binaryDownloadTimeoutMs: HOME_DOWNLOAD_TIMEOUT_MS,
    stagingParent: installWorkFolder(), sources: WINDOWS_INSTALL_SOURCES, gpgvPath: () => null,
    claudePlatform: () => 'win32-x64', systemClaudePaths: [], npmPrefixes: () => [],
  };
}

/** Its own lease, not a share of the one the request holds: the job outlives the request. */
const acquireDesktopLease = () => runOutsideWriterContext(() => acquireApplicationWriterLease('harness-install'));

function defaultDeps(): InstallDeps {
  const rt = resolveSnapshotRuntime();
  return {
    fetchImpl: fetch,
    runCommand: rt.runCommand,
    runVersion: rt.runVersion,
    installCompatAsset: rt.installCompatAsset,
    newestOpenCodeAsset: newestGen2Release,
    cleanEnv: rt.cleanEnv,
    audit: rt.audit,
    home: () => os.homedir(),
    isPlatform: () => process.env.VITE_IS_PLATFORM === 'true',
    serverEnv: () => process.env,
    stagingParent: '/var/tmp',
    resolveBinary: (id) => resolveHarnessBinary(id),
    verifyInstalled: defaultVerifyInstalled,
    sources: HARNESS_INSTALL_SOURCES,
    now: Date.now,
    freeBytes: (dir) => {
      const st = fs.statfsSync(dir);
      return st.bavail * st.bsize;
    },
    scriptDownloadTimeoutMs: 60_000,
    assetDownloadTimeoutMs: 10 * 60 * 1000,
    gpgvPath: () => findGpgv(),
    claudePlatform: () => detectClaudePlatform(currentPlatformFacts()),
    systemClaudePaths: SYSTEM_CLAUDE_PATHS,
    npmPrefixes: (home) => npmGlobalPrefixes(home),
    acks: rt.acks,
    binaryDownloadTimeoutMs: 10 * 60 * 1000,
    acquireWriterLease: desktopProfileActive() ? acquireDesktopLease : null,
    ...(onWindows() ? windowsDeps() : {}),
  };
}

let testDeps: Partial<InstallDeps> | null = null;

/** ADR-215 §3.6: the job holding the single global install slot; stuck when its installer could not be ended. */
let installSlot: { jobId: string; id: InstallableHarnessId; isStuck: boolean } | null = null;

/** Test hook: frees the global install slot. */
export function _resetInstallSlot(): void {
  installSlot = null;
}

/** Test hook: replace any subset of the install deps (null restores production). */
export function _setInstallTestDeps(next: Partial<InstallDeps> | null): void {
  testDeps = next;
}

/** An audit sink that can never break a job (a DB write failure is swallowed). */
function guardAudit(audit: HarnessAuditFn): HarnessAuditFn {
  return (action, metadata, userId) => {
    try {
      audit(action, metadata, userId);
    } catch {
      /* audit is best effort here; the job result stands */
    }
  };
}

const refuse = (code: string, statusCode: number, details?: Record<string, unknown>) =>
  new AppError(`Harness install refused (${code}).`, { code, statusCode, details });

/** Where this job puts the program; on Windows the place of the source, with `.exe`. */
function finalPathOf(id: InstallableHarnessId, deps: InstallDeps): string {
  const source = deps.sources[id];
  return source && 'finalPath' in source ? source.finalPath(deps.home()) : HARNESS_BINARY_SPECS[id].measured(deps.home());
}

/** The state of a found program: Windows names Claude even when nothing is there, or a damaged file is. */
function foundState(program: string): 'resolved' | 'not-installed' | 'invalid-install' {
  if (!onWindows()) return 'resolved';
  if (!path.isAbsolute(program) || !fs.existsSync(program)) return 'not-installed';
  return isProgramFile(program) ? 'resolved' : 'invalid-install';
}

/** True when anything at all, a damaged file or a link too, is where this job would put the program. */
function isPlaceTaken(id: InstallableHarnessId, deps: InstallDeps): boolean {
  try {
    return fs.lstatSync(finalPathOf(id, deps), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/** Right before a vendor step, which replaces what it finds: a program that came during the download is the user's. */
function assertPlaceStillEmpty(id: InstallableHarnessId, deps: InstallDeps): void {
  if (isPlaceTaken(id, deps)) throw new InstallError('HARNESS_ALREADY_INSTALLED', 'place_taken');
}

/** One install at a time; a second press for the same harness is told which job to follow. */
function assertSlotFree(id: InstallableHarnessId): void {
  if (!installSlot) return;
  if (installSlot.isStuck) throw refuse('HARNESS_INSTALL_STUCK', 409);
  const code = installSlot.id === id ? 'HARNESS_UPDATE_IN_PROGRESS' : 'HARNESS_INSTALL_SLOT_BUSY';
  throw refuse(code, 409, { activeJobId: installSlot.jobId });
}

/** C3: allowed only when the registry says exactly "not installed" and nothing sits at the path. */
function assertNotInstalled(id: InstallableHarnessId, deps: InstallDeps): void {
  const spec = HARNESS_BINARY_SPECS[id];
  if ((deps.serverEnv()[spec.overrideEnv]?.trim() ?? '') !== '') throw refuse('HARNESS_OVERRIDE_SET', 409);
  let reason: string;
  try {
    reason = foundState(deps.resolveBinary(id));
  } catch (error) {
    reason = error instanceof HarnessBinaryUnresolvedError ? error.reason : 'invalid-install';
  }
  if (reason === 'resolved') throw refuse('HARNESS_ALREADY_INSTALLED', 409);
  if (reason !== 'not-installed') throw refuse('HARNESS_INSTALL_INVALID', 409);
  if (isPlaceTaken(id, deps)) throw refuse('HARNESS_INSTALL_INVALID', 409);
}

/**
 * ADR-215 stage B pre-run warnings through the ADR-159 acknowledgement flow:
 * a system claude copy (owner decision 2: warn, allow) and an npm-global
 * claude the vendor installer will uninstall. Throws 409
 * CONFIRMATION_REQUIRED until the owner echoes the fresh tokens.
 */
function verifyClaudePreRunAcks(deps: InstallDeps, opts: { userId: number | null; acks?: unknown }): void {
  const copies = existingSystemCopies(deps.systemClaudePaths);
  const npm = detectNpmGlobalClaude(deps.npmPrefixes(deps.home()));
  if (copies.length === 0 && !npm) return;
  deps.acks().verifyAcks({
    userId: opts.userId ?? -1, harness: 'claude', harnessName: 'Claude Code', action: 'install',
    pinBreak: null, dataLoss: null,
    systemCopy: copies.length > 0 ? { paths: copies } : null,
    npmRemoval: npm,
  }, Array.isArray(opts.acks) ? opts.acks : undefined);
}

/**
 * Starts an install job for `idOrAlias` (owner route). Throws an AppError
 * refusal (404/403/409) before any side effect; otherwise returns the running
 * job's public view. The job releases the harness lease when it settles.
 */
export function startHarnessInstall(
  idOrAlias: string,
  opts: { userId: number | null; acks?: unknown },
): HarnessUpdateJob & { done: Promise<void> } {
  const merged: InstallDeps = { ...defaultDeps(), ...(testDeps ?? {}) };
  const deps: InstallDeps = { ...merged, audit: guardAudit(merged.audit) };
  if (!isInstallableHarness(idOrAlias)) throw refuse('HARNESS_NOT_INSTALLABLE', 404);
  const id = idOrAlias;
  if (deps.isPlatform()) throw refuse('PLATFORM_MODE_UNSUPPORTED', 403);
  assertInstallOffered(id);
  assertSlotFree(id);
  assertNotInstalled(id, deps);
  const jobId = randomUUID();
  const lease = acquireHarnessLease(id, jobId, 'harness-install', deps.now);
  if ('conflict' in lease) throw refuse('HARNESS_UPDATE_IN_PROGRESS', 409, { activeJobId: lease.conflict });
  let job: InternalJob;
  try {
    // qa I1: acks are consumed only once the slot is free and the lease held,
    // so a busy refusal never burns the owner's confirmation tokens.
    if (id === 'claude') verifyClaudePreRunAcks(deps, opts);
    job = makeJob(jobId, id, opts.userId, 'manual', 'running', 'preflight', 5);
    job.kind = 'install';
    storeJob(job, deps.now());
  } catch (error) {
    releaseHarnessLease(id, jobId);
    throw error;
  }
  const slot = { jobId, id, isStuck: false };
  installSlot = slot;
  job.done = runInstall(job, id, deps).finally(() => {
    // retainLease: a not-quiesced installer keeps lease and slot until restart.
    if (job.retainLease) {
      slot.isStuck = true;
      return;
    }
    releaseHarnessLease(id, jobId);
    if (installSlot === slot) installSlot = null;
  });
  return { ...toPublic(job), done: job.done };
}

/**
 * The whole job. In the desktop edition its writer lease is counted before the first await, so nothing can
 * close the application between the press and the lease. It is given back even when the installer could not be
 * stopped: only a restart clears that state, and a lease would forbid the restart.
 */
async function runInstall(job: InternalJob, id: InstallableHarnessId, deps: InstallDeps): Promise<void> {
  const facts: InstallRunFacts = { sha256: null, reviewed: null, removedPaths: [] };
  deps.audit('harness_install_started', { provider: id }, job.userId);
  if (!deps.acquireWriterLease) return performInstall(job, id, deps, facts);
  let lease: { release: () => void };
  try {
    lease = await deps.acquireWriterLease();
  } catch (error) {
    const isClosing = error instanceof Error && error.message === 'update_maintenance_active';
    failInstall(job, new InstallError(isClosing ? 'application_closing' : 'install_failed', 'writer_lease_refused'), deps, facts);
    return;
  }
  try {
    await performInstall(job, id, deps, facts);
  } finally {
    lease.release();
  }
}

/** Install, verify through the launch resolvers, finish or fail. */
async function performInstall(job: InternalJob, id: InstallableHarnessId, deps: InstallDeps, facts: InstallRunFacts): Promise<void> {
  const held: { guard: OwnedGuard | null } = { guard: null };
  const arm: ArmCleanup = (owned, before) => { held.guard = ownedGuard(job, owned, before, deps, facts); };
  try {
    setJob(job, { phase: 'downloading', percent: 15 });
    await installFromSource(job, id, deps, facts, arm);
    setJob(job, { phase: 'verifying', percent: 90 });
    const version = await verifyOrFail(id, deps, facts.manifestVersion);
    await held.guard?.settle(true);
    invalidateInstalledVersion(id);
    appendLog(job, `Installed ${id} ${version}`);
    setJob(job, {
      status: 'succeeded', phase: 'done', percent: 100, toVersion: version,
      finished: true, finishedAt: deps.now(),
    });
    deps.audit('harness_install_succeeded', {
      provider: id, sha256: facts.sha256, reviewed: facts.reviewed, version, removedPaths: facts.removedPaths,
      manifestVersion: facts.manifestVersion, keyFingerprint: facts.keyFingerprint,
    }, job.userId);
  } catch (error) {
    const e = asInstallError(error);
    if (e.unquiesced) {
      job.retainLease = true;
      appendLog(job, 'The installer could not be stopped; cleanup skipped and installs stay blocked until restart.');
    } else {
      await held.guard?.settle(false);
    }
    failInstall(job, e, deps, facts);
  }
}

/**
 * From now on a failure removes those of `owned` that were not there `before`. Called at the last moment
 * before the program is placed, so that the cleanup never meets a program of the user.
 */
type ArmCleanup = (owned: readonly OwnedPath[], before: ReadonlySet<string>) => void;

/** Runs the install steps of the harness's source. */
async function installFromSource(
  job: InternalJob, id: InstallableHarnessId, deps: InstallDeps, facts: InstallRunFacts, arm: ArmCleanup,
): Promise<void> {
  const source = deps.sources[id];
  if (!source) throw new InstallError('install_failed', 'no_source');
  if (onWindows()) {
    await prepareWorkFolder(deps.stagingParent, (name) => ORPHAN_DIR.test(name));
    if ('minFreeBytes' in source) assertFreeSpace(source.minFreeBytes, [deps.home(), deps.stagingParent], deps);
  }
  if (source.kind === 'asset') {
    if (onWindows()) await removeHalfCopies(finalPathOf(id, deps));
    await installOpencodeAsset(job, deps, arm);
  } else if (source.kind === 'npm-lock') {
    facts.manifestVersion = await installByNpmLock(job, source, deps);
  } else if (source.kind === 'signed-manifest') {
    assertFreeSpace(source.minFreeBytes, [deps.home(), deps.stagingParent], deps);
    await installBySignedManifest(job, source, deps, facts, arm);
  } else {
    assertFreeSpace(source.minFreeBytes, [deps.home()], deps);
    await installByScript(job, source, deps, facts, () => {
      assertPlaceStillEmpty(id, deps);
      const owned = source.ownedPaths(deps.home());
      arm(owned, existingOwnedPaths(owned));
    });
  }
}

/** Removes the copies beside `program` that a Nassaj closed by force had not renamed yet. */
async function removeHalfCopies(program: string): Promise<void> {
  const folder = path.dirname(program);
  if (!fs.existsSync(folder)) return;
  const isHalfCopy = (name: string) => name.startsWith(`${path.basename(program)}${RESTORE_TEMP_INFIX}`);
  for (const name of fs.readdirSync(folder).filter(isHalfCopy)) await removeTree(path.join(folder, name));
}

function asInstallError(error: unknown): InstallError {
  if (onWindows()) return windowsInstallError(error);
  return error instanceof InstallError ? error : new InstallError('install_failed', 'install_exception');
}

/** Ends the job as failed: log, audit, and on Windows a sentence that names the cause. */
function failInstall(job: InternalJob, e: InstallError, deps: InstallDeps, facts: InstallRunFacts): void {
  appendLog(job, `Install failed (${e.cause}).`);
  failJob(job, e.jobCode, `Harness install failed (${e.jobCode}).`, (action, metadata, userId) =>
    deps.audit(action, {
      ...metadata, sha256: facts.sha256, reviewed: facts.reviewed, code: e.jobCode, cause: e.cause,
      removedPaths: facts.removedPaths, manifestVersion: facts.manifestVersion, keyFingerprint: facts.keyFingerprint,
    }, userId), e.exitCode);
  const sentence = onWindows() || e.jobCode === 'application_closing' ? installSentence(e.jobCode, deps.serverEnv()) : undefined;
  if (sentence) job.error = { code: e.jobCode, ...sentence };
}

async function verifyOrFail(id: InstallableHarnessId, deps: InstallDeps, expectedVersion?: string): Promise<string> {
  try {
    return await deps.verifyInstalled(id, deps, expectedVersion);
  } catch (error) {
    if (error instanceof InstallError) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    throw new InstallError('verify_failed', typeof code === 'string' ? code : 'unverified');
  }
}

/** The npm-lock flow context of one install job (allow-list env, live log). */
function npmLockContext(job: InternalJob, deps: InstallDeps): NpmLockContext {
  return {
    home: deps.home(),
    runCommand: deps.runCommand,
    runVersion: deps.runVersion,
    buildEnv: (home) => buildInstallEnv(deps.cleanEnv(), home),
    stagingParent: deps.stagingParent,
    log: (line) => appendLog(job, line),
    onLine: (line) => appendLog(job, line),
    isFirstInstall: true,
  };
}

/**
 * T-2086 S4 (dsh): preflight (node floor, free space) → `npm ci` of the
 * reviewed lock → full-tree manifest check → launcher link. Returns the pin.
 */
async function installByNpmLock(job: InternalJob, source: NpmLockInstallSource, deps: InstallDeps): Promise<string> {
  setJob(job, { phase: 'installing', percent: 30 });
  try {
    return (await installNpmLockTarget(source, npmLockContext(job, deps))).toVersion;
  } catch (error) {
    if (error instanceof NpmLockError) {
      throw new InstallError(error.jobCode as HarnessInstallJobErrorCode, error.causeCode);
    }
    throw new InstallError('install_failed', 'npm_lock_exception');
  }
}

/** C1: ~/.opencode/bin (0755, no symlinks) then the latest verified asset at the measured path. */
async function installOpencodeAsset(job: InternalJob, deps: InstallDeps, arm: ArmCleanup): Promise<void> {
  const destPath = finalPathOf('opencode', deps);
  try {
    ensurePrivateBinDir(path.dirname(destPath), deps.home());
  } catch {
    throw new InstallError('install_failed', 'bin_dir_unsafe');
  }
  setJob(job, { phase: 'installing', percent: 30 });
  try {
    const spec = await deps.newestOpenCodeAsset(deps.fetchImpl);
    if (!spec) throw snapshotError('ASSET_VERSION_MISMATCH');
    await deps.installCompatAsset({
      jobId: job.jobId,
      spec,
      destPath,
      // Linux keeps what it placed; on Windows a program that does not answer is taken out again.
      onFirstPlaced: () => { if (onWindows()) arm([{ path: destPath, staging: false }], new Set()); },
      stagingParent: deps.stagingParent,
      fetchImpl: deps.fetchImpl,
      signal: AbortSignal.timeout(deps.assetDownloadTimeoutMs),
      readVersion: (bin) => readProgramVersion(bin, deps),
    });
  } catch (error) {
    if (error instanceof InstallError) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ASSET_DOWNLOAD_TIMEOUT') throw new InstallError('script_rejected', 'download_timeout');
    if (code === 'ASSET_PLACE_TAKEN') throw new InstallError('HARNESS_ALREADY_INSTALLED', 'place_taken');
    // `fetch` reports a missing or cut network as a TypeError without a code.
    if (onWindows() && error instanceof TypeError) throw new InstallError('install_failed', 'download_failed');
    throw new InstallError('install_failed', typeof code === 'string' ? code : 'asset_install_failed');
  }
  appendLog(job, 'Verified latest OpenCode release installed.');
}

/**
 * Creates `binDir` and its parent below `home` one level at a time (mode
 * 0755, never recursive past the parent), refusing any symlink or non-dir.
 */
export function ensurePrivateBinDir(binDir: string, home: string): void {
  const parent = path.dirname(binDir);
  if (path.dirname(parent) !== home) throw new Error('unexpected bin dir location');
  for (const dir of [parent, binDir]) {
    try {
      fs.mkdirSync(dir, { mode: 0o755 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== ownerUid()) {
      throw new Error('bin dir is not a plain owned directory');
    }
  }
}

/**
 * ADR-215 §3.5 allow-list env: fixed HOME, TMPDIR and PATH; LANG, LC_ALL,
 * USER, LOGNAME and proxies when present; SHELL only as a plain absolute path.
 */
export function buildInstallEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of INSTALL_ENV_PASS) {
    const value = base[key];
    if (typeof value === 'string' && value !== '') env[key] = value;
  }
  if (typeof base.SHELL === 'string' && SAFE_SHELL.test(base.SHELL)) env.SHELL = base.SHELL;
  return { ...env, HOME: home, TMPDIR: '/var/tmp', PATH: INSTALL_PATH_ENV };
}

/** The variables of a vendor program started by an install job. */
function installerEnv(deps: InstallDeps): NodeJS.ProcessEnv {
  return onWindows() ? windowsInstallEnv(deps.serverEnv(), deps.home()) : buildInstallEnv(deps.cleanEnv(), deps.home());
}

/** ش4: fails `insufficient_space` when any of `dirs` lacks `minFreeBytes`. */
function assertFreeSpace(minFreeBytes: number, dirs: readonly string[], deps: InstallDeps): void {
  if (minFreeBytes <= 0) return;
  for (const dir of dirs) {
    let free: number;
    try {
      free = deps.freeBytes(dir);
    } catch {
      throw new InstallError('insufficient_space', 'free_space_unreadable');
    }
    if (free < minFreeBytes) throw new InstallError('insufficient_space', 'below_minimum');
  }
}

/** Records the digest: full sha256 in the log, plus the unreviewed warning (Q1 = A). */
function recordDigest(job: InternalJob, source: ScriptInstallSource, sha256: string, facts: InstallRunFacts): void {
  facts.sha256 = sha256;
  facts.reviewed = source.knownSha256.includes(sha256);
  appendDigestLog(job, 'Installer downloaded:', sha256);
  if (!facts.reviewed) {
    appendLog(job, 'Warning: unreviewed script. Its sha256 is not in the list reviewed for this Nassaj release.');
  }
}

/** Settles the owned-path cleanup once: success removes staging leftovers, failure every appeared file. */
interface OwnedGuard {
  settle: (ok: boolean) => Promise<void>;
}

/**
 * ش4/ش5: `before` holds the owned paths that stood there right before the
 * program was placed, so that a failure later (script, timeout, verify) removes
 * only what appeared since. Removals are logged and audited.
 */
function ownedGuard(
  job: InternalJob,
  owned: readonly OwnedPath[],
  before: ReadonlySet<string>,
  deps: InstallDeps,
  facts: InstallRunFacts,
): OwnedGuard {
  const home = deps.home();
  const sinceMs = deps.now();
  let settled = false;
  return {
    async settle(ok) {
      if (settled) return;
      settled = true;
      const { removed, skipped } = await removeWaiting(() => removeAppearedOwnedPaths(owned, before, { home, sinceMs, stagingOnly: ok }));
      const rel = (p: string) => `~/${path.relative(home, p)}`;
      for (const p of removed) appendLog(job, `Removed partial install file ${rel(p)}`);
      for (const s of skipped) appendLog(job, `Left in place ${rel(s.path)} (${s.reason})`);
      facts.removedPaths.push(...removed.map(rel));
    },
  };
}

/** Repeats a cleanup pass on Windows while a file cannot be deleted yet. */
async function removeWaiting(pass: () => CleanupResult): Promise<CleanupResult> {
  let result = pass();
  const deadline = Date.now() + CLEANUP_WAIT_MS;
  while (onWindows() && Date.now() < deadline && result.skipped.some(({ reason }) => reason === 'error')) {
    await delay(CLEANUP_PAUSE_MS);
    const next = pass();
    result = { removed: [...result.removed, ...next.removed], skipped: next.skipped };
  }
  return result;
}

/** Script install: download → sha256 → `<interpreter> <file>` (group kill) → rm dir. */
async function installByScript(
  job: InternalJob,
  source: ScriptInstallSource,
  deps: InstallDeps,
  facts: InstallRunFacts,
  beforeVendorStep: () => void,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(deps.stagingParent, INSTALL_DIR_PREFIX));
  let keepDir = false;
  try {
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'install.sh');
    const signal = AbortSignal.timeout(deps.scriptDownloadTimeoutMs);
    recordDigest(job, source, await downloadScript(source, file, deps.fetchImpl, signal), facts);
    setJob(job, { phase: 'installing', percent: 30 });
    beforeVendorStep();
    await runInstaller(job, { cmd: source.interpreter, args: [file], cwd: dir, timeoutMs: source.timeoutMs }, deps);
  } catch (error) {
    // A live installer may still read its script: boot reconcile removes the dir.
    keepDir = error instanceof InstallError && error.unquiesced;
    throw error;
  } finally {
    if (!keepDir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * claude (ADR-215 stage B): signed release → streamed binary → arm cleanup →
 * `<binary> install <v>` (ش1: never `latest`) → installed-file checksum.
 */
async function installBySignedManifest(
  job: InternalJob,
  source: SignedManifestSource,
  deps: InstallDeps,
  facts: InstallRunFacts,
  arm: ArmCleanup,
): Promise<void> {
  const home = deps.home();
  const dir = fs.mkdtempSync(path.join(deps.stagingParent, INSTALL_DIR_PREFIX));
  let keepDir = false;
  try {
    fs.chmodSync(dir, 0o700);
    const release = onWindows() ? await publishedRelease(source, deps, facts) : await verifiedRelease(job, source, dir, deps, facts);
    const binary = await downloadClaudeBinary(source, release, dir, deps);
    appendLog(job, `Binary downloaded and matched the ${onWindows() ? 'published' : 'signed'} checksum (${release.size} bytes).`);
    if (onWindows()) await assertPublisherSigned(job, binary, deps);
    setJob(job, { phase: 'installing', percent: 50 });
    assertPlaceStillEmpty('claude', deps);
    const owned = source.ownedPaths(home, release.version);
    arm(owned, existingOwnedPaths(owned));
    await runInstaller(job, {
      cmd: binary, args: ['install', release.version], cwd: dir, timeoutMs: source.timeoutMs,
      // qa I2: measured M-2 saw api.anthropic.com twice; the install needs none of it.
      extraEnv: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    }, deps);
    assertInstalledChecksum(onWindows() ? finalPathOf('claude', deps) : claudeVersionFile(home, release), release);
  } catch (error) {
    keepDir = error instanceof InstallError && error.unquiesced;
    throw error;
  } finally {
    if (!keepDir) await removeWorkFolder(job, dir);
  }
}

/** Removes the folder of this job; what Windows still holds goes at the next start and changes no result. */
async function removeWorkFolder(job: InternalJob, dir: string): Promise<void> {
  try {
    await removeTree(dir);
  } catch (error) {
    if (!onWindows()) throw error;
    appendLog(job, 'A work folder is still held; it is removed at the next start.');
  }
}

/** Windows: latest → manifest. The proof of origin is the signature of the program (assertPublisherSigned). */
async function publishedRelease(source: SignedManifestSource, deps: InstallDeps, facts: InstallRunFacts): Promise<VerifiedRelease> {
  try {
    const release = await resolvePublishedRelease(source, {
      platform: deps.claudePlatform() ?? '', fetchImpl: deps.fetchImpl, signal: AbortSignal.timeout(deps.scriptDownloadTimeoutMs),
    });
    facts.manifestVersion = release.version;
    return release;
  } catch (error) {
    if (error instanceof SignedManifestError) throw new InstallError(error.jobCode, error.cause);
    throw error;
  }
}

/** Windows, before the first run: the program is signed by Anthropic. */
async function assertPublisherSigned(job: InternalJob, program: string, deps: InstallDeps): Promise<void> {
  const { verdict, result } = await readAuthenticode(program, CLAUDE_PUBLISHER, { env: installerEnv(deps), runCommand: deps.runCommand });
  if (result.quiesced === false) assertRanOnWindows(result);
  if (verdict === 'unavailable') throw new InstallError('verifier_unavailable', result.spawnError ?? 'powershell_failed', result.code);
  if (verdict === 'rejected') throw new InstallError('signature_rejected', 'not_signed_by_publisher');
  appendLog(job, `The program is signed by ${CLAUDE_PUBLISHER}.`);
}

/** ش2/ش3: latest → manifest + signature → gpgv VALIDSIG → parsed verified bytes. */
async function verifiedRelease(
  job: InternalJob,
  source: SignedManifestSource,
  dir: string,
  deps: InstallDeps,
  facts: InstallRunFacts,
): Promise<VerifiedRelease> {
  let release: VerifiedRelease;
  try {
    release = await resolveSignedRelease(source, {
      dir, platform: deps.claudePlatform(), fetchImpl: deps.fetchImpl,
      signal: AbortSignal.timeout(deps.scriptDownloadTimeoutMs),
      gpgv: { gpgvPath: deps.gpgvPath, runCommand: deps.runCommand },
    });
  } catch (error) {
    if (error instanceof SignedManifestError) throw new InstallError(error.jobCode, error.cause);
    throw new InstallError('script_rejected', 'manifest_failed');
  }
  facts.manifestVersion = release.version;
  facts.keyFingerprint = source.keyFingerprint;
  appendLog(job, `Signed manifest verified: claude ${release.version} for ${release.platform} `
    + `(key …${source.keyFingerprint.slice(-16)}).`);
  appendDigestLog(job, 'Expected binary:', release.checksum);
  return release;
}

/** ش3: streams the binary through downloadVerified (size + sha256 of the signed manifest). */
async function downloadClaudeBinary(
  source: SignedManifestSource,
  release: VerifiedRelease,
  dir: string,
  deps: InstallDeps,
): Promise<string> {
  const file = path.join(dir, `claude-${release.version}${onWindows() ? '.exe' : ''}`);
  const spec: ReleaseAssetSpec = {
    url: binaryUrl(source, release), allowedHosts: source.allowedHosts, maxRedirects: source.maxRedirects,
    size: release.size, capBytes: source.binaryCapBytes, tarballSha256: release.checksum, entryName: 'claude',
    binarySha256: release.checksum, version: release.version, maxUncompressedBytes: source.binaryCapBytes,
  };
  const signal = AbortSignal.timeout(deps.binaryDownloadTimeoutMs);
  try {
    await downloadVerified(await fetchAllowed(spec, deps.fetchImpl, signal), file, spec, signal);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ASSET_DOWNLOAD_TIMEOUT') throw new InstallError('script_rejected', 'download_timeout');
    throw new InstallError('script_rejected', typeof code === 'string' ? code : 'binary_download_failed');
  }
  fs.chmodSync(file, 0o700);
  return file;
}

const claudeVersionFile = (home: string, { version }: VerifiedRelease): string =>
  path.join(home, '.local', 'share', 'claude', 'versions', version);

/** ش2: the installed file is a regular file whose sha256 is the published checksum. */
function assertInstalledChecksum(versionFile: string, release: VerifiedRelease): void {
  let digest: string;
  try {
    if (!fs.lstatSync(versionFile).isFile()) throw new Error('not a file');
    digest = hashFile(versionFile).sha256;
  } catch {
    throw new InstallError('verify_failed', 'installed_version_missing');
  }
  if (digest !== release.checksum) throw new InstallError('verify_failed', 'installed_checksum_mismatch');
}

/** Fetches the script across the allowlist into `file` (0600, capped); returns its sha256. */
async function downloadScript(
  source: ScriptInstallSource,
  file: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<string> {
  let body: Uint8Array;
  try {
    const res = await fetchAllowed(source, fetchImpl, signal);
    body = await readCapped(res, source.capBytes, signal);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ASSET_DOWNLOAD_TIMEOUT') throw new InstallError('script_rejected', 'download_timeout');
    throw new InstallError('script_rejected', typeof code === 'string' ? code : 'download_failed');
  }
  if (body.length === 0) throw new InstallError('script_rejected', 'empty_script');
  fs.writeFileSync(file, body, { mode: 0o600, flag: 'wx' });
  return createHash('sha256').update(body).digest('hex');
}

/** Runs the vendor installer step; output lines feed the log live and move 30 → 85 %. */
async function runInstaller(
  job: InternalJob,
  argv: { cmd: string; args: string[]; cwd: string; timeoutMs: number; extraEnv?: Record<string, string> },
  deps: InstallDeps,
): Promise<void> {
  let lines = 0;
  const result = await deps.runCommand(argv.cmd, argv.args, {
    env: { ...installerEnv(deps), ...(argv.extraEnv ?? {}) },
    cwd: argv.cwd,
    timeoutMs: argv.timeoutMs,
    onLine: (line) => {
      lines += 1;
      // The log hides a path up to its first space, and a Windows home may have one.
      appendLog(job, onWindows() ? line.replaceAll(deps.home(), '~') : line);
      setJob(job, { percent: Math.min(85, 30 + lines) });
    },
  });
  if (onWindows()) assertRanOnWindows(result);
  if (result.timedOut && result.quiesced === false) {
    // A member of the installer's process group may still be writing: no
    // cleanup, and the lease and slot stay held (like update.service).
    throw new InstallError('install_timeout', 'not_quiesced', result.code, true);
  }
  if (result.timedOut) throw new InstallError('install_timeout', 'timeout', result.code);
  if (result.code !== 0) throw new InstallError('install_failed', 'nonzero_exit', result.code);
}

/** A staging dir older than this cannot belong to a live run (longest timeout: 10 min). */
const ORPHAN_MIN_AGE_MS = 30 * 60 * 1000;

/** What a crashed run leaves: an install's staging, an asset job's (`nassaj-harness-<jobId>`), the OpenCode 2 self-test's tree. */
const ORPHAN_DIR = new RegExp(`^(?:${INSTALL_DIR_PREFIX}|nassaj-harness-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$|${OPENCODE2_SELF_TEST_DIR_PREFIX})`, 'u');

/**
 * Boot (C8): removes the staging dirs a crashed install, update or self-test left behind
 * (own, plain directories older than `minAgeMs` only). Returns the count.
 */
export function removeOrphanInstallDirs(
  parent = onWindows() ? installWorkFolder() : '/var/tmp',
  // On Windows one process owns the folder, so at its start nothing in it is alive.
  minAgeMs = onWindows() ? 0 : ORPHAN_MIN_AGE_MS,
  now = Date.now(),
): number {
  let removed = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!ORPHAN_DIR.test(name)) continue;
    const full = path.join(parent, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isDirectory() || st.uid !== ownerUid() || (minAgeMs > 0 && now - st.mtimeMs < minAgeMs)) continue;
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* best effort; retried next boot */
    }
  }
  return removed;
}
