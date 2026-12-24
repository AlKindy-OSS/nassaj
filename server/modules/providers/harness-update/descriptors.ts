/**
 * HARNESS_UPDATE_DESCRIPTORS (T-1749 / ADR-159) — the server-owned, hardcoded
 * table that drives the per-harness version indicator and direct update. The
 * client NEVER sends a command; it sends a harness id only, and the server maps
 * it here to a FIXED resolver + version-read argv + latest probe + exact update
 * argv. Adding/editing an entry is a code change gated on review (never data,
 * never a request field) — that is the injection-free property of ADR-159.
 *
 * ONE resolver per harness, used for spawn, version read AND update target
 * (never `command -v`): a divergence would let the indicator report a different
 * binary than the one that actually runs. Every `resolveBinary` delegates to the
 * shared harness registry (server/shared/harness-binaries.ts, T-1873), the same
 * resolver every launch site uses; the parity guard
 * (server/shared/harness-binary-parity.guard.test.ts) fails on any divergence.
 */

import os from 'node:os';
import path from 'node:path';

import { PINNED_VENDOR_DIGESTS } from '@/services/isolation/vendor-binary-integrity.js';
import {
  resolveHarnessBinary,
  tryResolveHarnessBinary,
  type HarnessBinaryId,
} from '@/shared/harness-binaries.js';
import { HARNESS_UPDATER_OFF_ENV } from '@/shared/harness-updater-switches.js';

import type { HarnessVersionState } from '../../../../shared/harness-update.contract.js';

import { activeNpmLockSource } from './npm-lock/npm-lock-source.js';
import { npmLockCiArgv, stagingDir, targetPin } from './npm-lock/pins.js';
import type { BinaryLayoutSpec } from './snapshot/binary-snapshot.js';
import type { BinaryLayout, LinkMode } from './snapshot/manifest.js';
import type { StoreSpec } from './snapshot/store-backup.js';
import {
  claudeLayout,
  codexLayout,
  codexUpdateEnv,
  singleFileLayout,
} from './snapshot-layouts.js';

export type HarnessInstallMethod =
  | 'native-self-update'
  /** T-2086 S4: `npm ci` of a committed reviewed lockfile into versioned dirs (dsh). */
  | 'npm-lock'
  | 'none';

export type HarnessChecksumSource = 'opencode-github' | 'npm-registry' | 'none';

/** Exact, fixed update invocation for a harness (no client input reaches here). */
export interface HarnessUpdateArgv {
  cmd: string;
  args: string[];
  /** Working directory for the update, when the updater must run inside one. */
  cwd?: string;
  /**
   * Extra env merged OVER `cleanSpawnEnv()` for this harness's update AND its
   * recovery run. One use today: `TMPDIR=/var/tmp` for the npm harness (dsh) —
   * npm stages the tarball in TMPDIR, and the host's /tmp is tmpfs = RAM (the
   * 2026-07 OOM incident). ADR-159 Addendum 3 makes /var/tmp binding for both.
   * Never secrets: this is a fixed, code-owned table (no request field reaches it).
   */
  env?: Record<string, string>;
}

/**
 * Async latest-version probe spec. `npm` reads the registry `latest` dist-tag of
 * the package whose line the harness's own updater installs (validated on-host,
 * docs/ops/t1871-measurements.md §b: the published numbering equals `--version`).
 */
export type HarnessLatestProbe =
  | { kind: 'npm'; pkg: string }
  /** The vendor's own JSON release manifest of this platform (`version` field). */
  | { kind: 'release-manifest'; url: string }
  /**
   * T-2086 S4 (npm-lock): the target is the last REVIEWED pin, never npm
   * `latest`; `publishedPkg` names the npm package for information only.
   */
  | { kind: 'reviewed-pin'; publishedPkg: string }
  | null;

/**
 * How a harness install is snapshotted before an update (T-1871 stage 3,
 * spec §1). `resolveLayout` derives the live paths from the resolved launcher.
 */
export interface HarnessSnapshotSpec {
  layout: BinaryLayout;
  linkMode: LinkMode;
  /**
   * Data stores backed up with the binary. Always empty for an ordinary update (ADR-275: Claude
   * is the reference, no conversation is copied); only the OpenCode 2 crossing's view fills it.
   */
  stores: readonly StoreSpec[];
  resolveLayout: (binaryPath: string) => BinaryLayoutSpec;
}

/** Known-release restore source (opencode only: the digest-verified release asset). */
export interface HarnessRestoreCompatibleSpec {
  /** Version the action installs; always the digest pin, never changed here. */
  version: string;
}

/**
 * Facts the update dialog must state for this harness (qa condition 8). Never
 * hand-written: always {@link deriveHarnessNotices} of the descriptor's facts.
 */
export interface HarnessNotices {
  /** The harness's own data is not backed up before an update (no store, or no snapshot). */
  dataNotBackedUp: boolean;
  /** The CLI may replace itself outside Nassaj (auto-updater not proven off). */
  selfUpdating: boolean;
}

export interface HarnessDescriptor {
  /** Canonical harness id (provider-registry id where one exists). */
  id: string;
  /** Accepted request aliases normalised to `id`. */
  aliases: string[];
  installMethod: HarnessInstallMethod;
  /** Baseline UI state; the probe may downgrade `updatable` → `unknown`. */
  state: HarnessVersionState;
  /** Whether the update button is actionable at all. */
  updatable: boolean;
  /**
   * Only the owner's button may update this harness; the auto-update scheduler
   * always skips it (T-1871: every snapshot-backed native harness).
   */
  manualOnly: boolean;
  /** Snapshot/rollback spec; null = no snapshot (npm-lock keeps its previous version; no-cli rows). */
  snapshot: HarnessSnapshotSpec | null;
  /** "Restore compatible version" source, or null when not offered. */
  restoreCompatible: HarnessRestoreCompatibleSpec | null;
  /**
   * The major-version crossing this harness offers (ADR-268 §6), or null. One cell drives both
   * the status-row offer and `POST /:id/cross`, so the button never offers what the action
   * refuses. `opencode-2`: the OpenCode 1 → 2 crossing (crossing-deps.ts, crossing.service.ts).
   */
  majorCrossing: 'opencode-2' | null;
  /**
   * "Update all" records the probed `latestVersion` as the row's target version. False when
   * that latest is a reference rather than an install target (dsh: the reviewed lock pin).
   */
  batchTargetsLatest: boolean;
  /** Baseline machine reason (null when a plain updatable harness). */
  reason: string | null;
  /**
   * Run-registry provider ids that count as a LIVE session of this harness, for
   * the cross-user no-live-session gate. `agy` registers runs as `antigravity`.
   */
  runProviders: string[];
  /** Key in PINNED_VENDOR_DIGESTS, or null when this harness is not pinned. */
  pinKey: string | null;
  /** Where the vendor publishes a verifiable checksum for a signed re-pin. */
  checksumSource: HarnessChecksumSource;
  /**
   * Env that stops the CLI from updating itself (D2, ADR-275 S5): the measured switches of
   * `shared/harness-updater-switches.js`, carried by every launch. `null` = no variable: dsh has no
   * self-updater, and Codex's switch is a command-line argument.
   */
  disableAutoUpdaterEnv: Readonly<Record<string, string>> | null;
  /** The CLI was measured not to update itself in any launch Nassaj makes. */
  autoUpdaterDisableVerified: boolean;
  /**
   * Resolves the final spawn/version/update binary through the shared harness
   * registry (no env parameter: a member env can never redirect it). Throws
   * HarnessBinaryUnresolvedError when the CLI is not installed.
   */
  resolveBinary: () => string;
  /** Argv appended to the binary to read the installed version. */
  versionArgs: string[];
  /** Builds the exact fixed update argv, or null when not updatable. */
  updateArgv: (env?: NodeJS.ProcessEnv) => HarnessUpdateArgv | null;
  latestProbe: HarnessLatestProbe;
}

const home = () => os.homedir();

/** agy's release manifest for this platform, as the vendor's install.sh builds it. */
const AGY_RELEASE_MANIFEST_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/'
  + `${process.platform === 'win32' ? 'windows' : process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}.json`;

/** The registry resolver for `id`, as a descriptor `resolveBinary`. */
function fromRegistry(id: HarnessBinaryId): () => string {
  return () => resolveHarnessBinary(id);
}

/**
 * `<resolved binary> <args>` for a native self-updating CLI; null (→ no update)
 * when the registry cannot resolve the CLI.
 */
function nativeUpdateArgv(id: HarnessBinaryId, args: string[]): HarnessUpdateArgv | null {
  const cmd = tryResolveHarnessBinary(id);
  return cmd ? { cmd, args } : null;
}

/**
 * `codex update` with the install targets derived from the launcher link; null
 * (→ no update) when the launcher is not the measured standalone layout.
 */
function codexUpdateArgv(): HarnessUpdateArgv | null {
  const cmd = tryResolveHarnessBinary('codex');
  if (!cmd) return null;
  try {
    return { cmd, args: ['update'], env: codexUpdateEnv(cmd) };
  } catch {
    return null;
  }
}

/** TMPDIR every npm-backed harness update/recovery runs under (never tmpfs). */
export const NPM_UPDATE_TMPDIR = '/var/tmp';

/**
 * The dsh update argv (documentation of the one install path; the npm-lock
 * flow runs this same `npmLockCiArgv` with a per-job mkdtemp cache): `npm ci`
 * of the reviewed target lock staged in `versions/.staging-<pin>`, never
 * `install`, never a spec, never `@latest`.
 */
function dshUpdateArgv(): HarnessUpdateArgv {
  const source = activeNpmLockSource();
  const pin = targetPin(source);
  const argv = npmLockCiArgv(process.execPath, path.join(NPM_UPDATE_TMPDIR, 'nassaj-harness-install-<job>', 'cache'));
  return { ...argv, cwd: stagingDir(source, home(), pin), env: { TMPDIR: NPM_UPDATE_TMPDIR } };
}

/** The reviewed npm-lock target pin (the `reviewed-pin` probe), or null when none. */
export function reviewedPinTarget(): string | null {
  try {
    return targetPin(activeNpmLockSource());
  } catch {
    return null;
  }
}

/** The canonical descriptor table, keyed by canonical harness id. */
export const HARNESS_UPDATE_DESCRIPTORS: Readonly<Record<string, HarnessDescriptor>> = Object.freeze({
  claude: {
    id: 'claude',
    aliases: [],
    installMethod: 'native-self-update',
    state: 'updatable',
    updatable: true,
    manualOnly: true,
    reason: null,
    runProviders: ['claude'],
    pinKey: null,
    checksumSource: 'none',
    // Bump checklist (T-1801 M4, ADR-236; see claude-redaction-contract.test.ts): on the new
    // version rerun the live redaction contract (real CLI, mock model, wire verdict), re-record the
    // hook shape fixture, review the shape adapters and re-sync the bundle. An unlisted version
    // is never a warning (owner 2026-12-12: nassaj works with every harness version).
    disableAutoUpdaterEnv: HARNESS_UPDATER_OFF_ENV.claude,
    autoUpdaterDisableVerified: true,
    resolveBinary: fromRegistry('claude'),
    versionArgs: ['--version'],
    updateArgv: () => nativeUpdateArgv('claude', ['update']),
    // npm numbering equals the native version (measured). npm `latest` tracks the
    // `next` channel, so a newer latest is "published", not "the updater will move".
    latestProbe: { kind: 'npm', pkg: '@anthropic-ai/claude-code' },
    snapshot: { layout: 'versioned-file', linkMode: 'hardlink', stores: [], resolveLayout: claudeLayout },
    restoreCompatible: null,
    majorCrossing: null,
    batchTargetsLatest: true,
  },
  codex: {
    id: 'codex',
    aliases: [],
    installMethod: 'native-self-update',
    state: 'updatable',
    updatable: true,
    manualOnly: true,
    reason: null,
    runProviders: ['codex'],
    pinKey: null,
    checksumSource: 'none',
    // No variable: CODEX_UPDATER_OFF_ARGS on every interactive launch.
    disableAutoUpdaterEnv: null,
    autoUpdaterDisableVerified: true,
    resolveBinary: fromRegistry('codex'),
    versionArgs: ['--version'],
    // CODEX_HOME / CODEX_INSTALL_DIR are derived from the launcher link so the
    // installer rewrites exactly the install Nassaj runs (measurements §a).
    updateArgv: () => codexUpdateArgv(),
    // npm `latest` carries the plain native number (platform builds are suffixed).
    latestProbe: { kind: 'npm', pkg: '@openai/codex' },
    snapshot: { layout: 'versioned-dir', linkMode: 'hardlink', stores: [], resolveLayout: codexLayout },
    restoreCompatible: null,
    majorCrossing: null,
    batchTargetsLatest: true,
  },
  antigravity: {
    id: 'antigravity',
    aliases: ['agy'],
    installMethod: 'native-self-update',
    state: 'updatable',
    updatable: true,
    manualOnly: true,
    reason: null,
    // agy runs register under the `antigravity` run-registry provider id.
    runProviders: ['antigravity', 'agy'],
    pinKey: null,
    checksumSource: 'none',
    disableAutoUpdaterEnv: HARNESS_UPDATER_OFF_ENV.antigravity,
    autoUpdaterDisableVerified: true,
    resolveBinary: fromRegistry('antigravity'),
    versionArgs: ['--version'],
    updateArgv: () => nativeUpdateArgv('antigravity', ['update']),
    // The manifest the vendor's own installer and `agy update` read.
    latestProbe: { kind: 'release-manifest', url: AGY_RELEASE_MANIFEST_URL },
    // agy data (~/.gemini/antigravity-cli) is out of scope (no store).
    snapshot: { layout: 'single-file', linkMode: 'copy', stores: [], resolveLayout: singleFileLayout },
    restoreCompatible: null,
    majorCrossing: null,
    batchTargetsLatest: true,
  },
  opencode: {
    id: 'opencode',
    aliases: [],
    installMethod: 'native-self-update',
    state: 'updatable',
    updatable: true,
    manualOnly: true,
    reason: null,
    // opencode carries the GLM row: one opencode update moves both UI rows.
    runProviders: ['opencode', 'glm'],
    pinKey: 'opencode',
    checksumSource: 'opencode-github',
    disableAutoUpdaterEnv: HARNESS_UPDATER_OFF_ENV.opencode,
    autoUpdaterDisableVerified: true,
    resolveBinary: fromRegistry('opencode'),
    versionArgs: ['--version'],
    updateArgv: () => nativeUpdateArgv('opencode', ['upgrade']),
    // B-2076: GitHub releases/latest is OpenCode 2 (@opencode/cli); `opencode upgrade`
    // never crosses a major (2.x needs `--major`, which removes OpenCode 1). The
    // OpenCode 1 line it does install is published as npm `opencode-ai`.
    latestProbe: { kind: 'npm', pkg: 'opencode-ai' },
    snapshot: { layout: 'single-file', linkMode: 'copy', stores: [], resolveLayout: singleFileLayout },
    restoreCompatible: { version: PINNED_VENDOR_DIGESTS.opencode.version },
    majorCrossing: 'opencode-2',
    batchTargetsLatest: true,
  },
  dsh: {
    id: 'dsh',
    aliases: [],
    // T-2086 S4 (ADR-224): the reviewed pin's committed lockfile, `npm ci` into
    // ~/.local/share/dsh/versions/<v>, full-tree manifest checked, launcher
    // ~/.local/bin/dsh switched atomically; two versions kept for rollback.
    // Bump checklist (T-2089, ADR-225; enforced by dsh-policy-plugin.test.ts): on the new
    // version run services/permission-parity/__tests__/dsh-policy-live.test.ts against a fresh
    // /var/tmp install, re-record fixtures/dsh-policy-tools.json, re-review the policy plugin's
    // listener list and tool map, and rerun the stage-0 fd-inheritance probe.
    // T-2091: the owner's update after the first install runs the staged pipeline
    // (npm-lock/dsh-update-pipeline.js): exact newest version on the installed channel,
    // offline contract suite (npm-lock/dsh-contract-run.js), atomic switch or "held: <code>";
    // npm-lock/dsh-pipeline.real.test.ts is part of the checklist.
    installMethod: 'npm-lock',
    state: 'updatable',
    updatable: true,
    // Same posture as claude (owner 2026-11-07): the owner's button only.
    manualOnly: true,
    reason: null,
    runProviders: ['dsh'],
    pinKey: null,
    checksumSource: 'none',
    // S0 measured: the dsh code has no self-updater, so no knob is needed and
    // nothing can replace the tree outside Nassaj (verified, not a guess).
    disableAutoUpdaterEnv: null,
    autoUpdaterDisableVerified: true,
    resolveBinary: fromRegistry('dsh'),
    versionArgs: ['--version'],
    updateArgv: () => dshUpdateArgv(),
    latestProbe: { kind: 'reviewed-pin', publishedPkg: '@deepseek-ai/dsh' },
    // The previous version stays on disk as the rollback target (npm-lock/).
    snapshot: null,
    restoreCompatible: null,
    majorCrossing: null,
    // Its latest is the reviewed lock pin, a reference: the pipeline installs the newest
    // version on the installed channel, so a batch row carries no target.
    batchTargetsLatest: false,
  },
  glm: {
    id: 'glm',
    aliases: [],
    installMethod: 'none',
    // GLM has no local CLI — it rides the opencode carrier.
    state: 'no-cli',
    updatable: false,
    reason: 'updates with opencode',
    runProviders: ['glm'],
    pinKey: null,
    checksumSource: 'none',
    disableAutoUpdaterEnv: null,
    autoUpdaterDisableVerified: false,
    resolveBinary: () => '',
    versionArgs: ['--version'],
    updateArgv: () => null,
    latestProbe: null,
    manualOnly: false,
    snapshot: null,
    restoreCompatible: null,
    majorCrossing: null,
    batchTargetsLatest: true,
  },
  // The hosted DeepSeek API runtime (provider `deepseek`, still live: models,
  // sessions, engine routes). It has no CLI; the dsh body is the row above.
  deepseek: {
    id: 'deepseek',
    aliases: [],
    installMethod: 'none',
    state: 'no-cli',
    updatable: false,
    reason: 'no-cli',
    runProviders: ['deepseek'],
    pinKey: null,
    checksumSource: 'none',
    disableAutoUpdaterEnv: null,
    autoUpdaterDisableVerified: false,
    resolveBinary: () => '',
    versionArgs: ['--version'],
    updateArgv: () => null,
    latestProbe: null,
    manualOnly: false,
    snapshot: null,
    restoreCompatible: null,
    majorCrossing: null,
    batchTargetsLatest: true,
  },
});

/** Every canonical harness id, in a stable display order. */
export const HARNESS_IDS: readonly string[] = Object.freeze(
  Object.keys(HARNESS_UPDATE_DESCRIPTORS),
);

const ALIAS_TO_ID: Readonly<Record<string, string>> = Object.freeze(
  Object.values(HARNESS_UPDATE_DESCRIPTORS).reduce<Record<string, string>>((acc, d) => {
    acc[d.id] = d.id;
    for (const alias of d.aliases) acc[alias] = d.id;
    return acc;
  }, {}),
);

/**
 * Normalises a request harness id/alias to its canonical id, or null when it is
 * not a known harness (the route answers a clean 4xx, never a crash).
 */
export function resolveHarnessId(idOrAlias: unknown): string | null {
  if (typeof idOrAlias !== 'string') return null;
  const key = idOrAlias.trim().toLowerCase();
  return ALIAS_TO_ID[key] ?? null;
}

/** Looks up a descriptor by id/alias, or null. */
export function getHarnessDescriptor(idOrAlias: unknown): HarnessDescriptor | null {
  const id = resolveHarnessId(idOrAlias);
  return id ? HARNESS_UPDATE_DESCRIPTORS[id] : null;
}

/**
 * The update-dialog facts of one harness, derived ONLY from its descriptor so a
 * notice can never drift from the facts it states. Null when nothing is true.
 *   - not updatable (no CLI, or a carrier-only row): null — no update, no warning.
 *   - dataNotBackedUp: the update keeps no copy of the harness's own data — a
 *     snapshot with no store, or no snapshot at all (npm-lock keeps only its
 *     previous package version).
 *   - selfUpdating: the built-in auto-updater is not proven off
 *     (`autoUpdaterDisableVerified`, the same fact the scheduler gates on). A
 *     verified knob is spawn-env scoped for claude and opencode alike, so
 *     a run started outside Nassaj cannot single one of them out.
 */
export function deriveHarnessNotices(descriptor: HarnessDescriptor): HarnessNotices | null {
  if (!descriptor.updatable) return null;
  const dataNotBackedUp = (descriptor.snapshot?.stores.length ?? 0) === 0;
  const selfUpdating = !descriptor.autoUpdaterDisableVerified;
  return dataNotBackedUp || selfUpdating ? { dataNotBackedUp, selfUpdating } : null;
}

/**
 * Parses a CLI `--version` output into a comparable version string. Handles the
 * plain `1.2.3` / `2026.07.23-e383d2b` / `0.42.0` forms and a `vX.Y.Z` banner
 * (`Some Agent v0.17.0 (…)`). Returns null when no version token is found.
 */
export function parseVersionOutput(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text === '') return null;
  // Banner form: prefer the `vX.Y.Z` token.
  const vTagged = text.match(/\bv(\d+\.\d+\.\d+[\w.-]*)/i);
  if (vTagged) return vTagged[1];
  // Otherwise the first version-looking token (date-versions included).
  const token = text.match(/\d+\.\d+(?:\.\d+)?[\w.-]*/);
  return token ? token[0] : null;
}

/**
 * True when `toVersion` is strictly newer than `fromVersion` (numeric dotted
 * compare of the first version token). Unparseable → false (never "advanced").
 */
export function isVersionAdvance(fromVersion: string, toVersion: string): boolean {
  const parse = (value: string): number[] | null => {
    const match = value.match(/\d+(?:\.\d+)+/u);
    return match ? match[0].split('.').map((part) => Number.parseInt(part, 10)) : null;
  };
  const from = parse(fromVersion);
  const to = parse(toVersion);
  if (!from || !to) return false;
  for (let i = 0; i < Math.max(from.length, to.length); i += 1) {
    const left = from[i] ?? 0;
    const right = to[i] ?? 0;
    if (right > left) return true;
    if (right < left) return false;
  }
  return false;
}
