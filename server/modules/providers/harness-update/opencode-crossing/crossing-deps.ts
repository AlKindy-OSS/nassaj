/**
 * ADR-268 §6: what the OpenCode 2 crossing depends on, and whether this node may cross now.
 *
 * Preflight, in order: the platform has a supported build (linux-x64 with AVX2, glibc; the
 * official installer would pick a baseline or musl build otherwise), this release runs
 * OpenCode 2 (the adapter's supported set holds 2), nassaj-core carries the V1+V2 bridge marker
 * (item 7), and the node is still on gen 1. The same answer drives the status offer and the
 * action, so the button never offers what the action refuses.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveGovernanceDir } from '@/modules/providers/list/claude/claude-projects-roots.js';
import { type OpenCode2SelfTestResult, runOpenCode2ParitySelfTest } from '@/modules/providers/list/opencode/adapter/gen2/self-test.js';
import {
  isOpenCodeCrossed,
  openCodeReleaseRunsGen2,
} from '@/modules/providers/list/opencode/adapter/install-layout.js';

import type { HarnessCrossingOffer, HarnessCrossingRefusal } from '../../../../../shared/harness-update.contract.js';
import { installCompatAsset, type AssetInstallOptions, type ReleaseAssetSpec } from '../opencode-asset.js';

import { newestGen2Release } from './gen2-release.js';

/** Injected effects of the crossing (tests replace them; never a request field). */
export interface CrossingDeps {
  releaseSupportsGen2: () => boolean;
  bridgeReady: () => boolean;
  /** Null when the supported build runs here, else a short machine reason. */
  platformRefusal: () => string | null;
  /** True when the server's own XDG_DATA_HOME puts the operator store outside the snapshot. */
  dataHomeOverridden: () => boolean;
  /** The newest gen-2 release its registry publishes, null when its newest is another generation. */
  newestAsset: () => Promise<ReleaseAssetSpec | null>;
  installAsset: (opts: AssetInstallOptions) => Promise<void>;
  /** ADR-268 §6 step 5, ADR-275 §4: the self-test of the installed binary. */
  selfTest: (binary: string) => Promise<OpenCode2SelfTestResult>;
}

/**
 * The nassaj-core capability marker S7 ships with the V1+V2 bridge plugin:
 * `{"generations":[1,2]}`. Without it the crossing is refused (item 7).
 */
export const BRIDGE_MARKER_REL = path.join('scripts', 'lib', 'free-model', 'opencode-generations.json');

/** True when nassaj-core's bridge declares it runs OpenCode 2. */
export function bridgeMarkerReady(governanceDir: string = resolveGovernanceDir()): boolean {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(governanceDir, BRIDGE_MARKER_REL), 'utf8')) as { generations?: unknown };
    return Array.isArray(marker.generations) && marker.generations.includes(2);
  } catch {
    return false;
  }
}

/** Null when the pinned linux-x64 build runs on this host (the installer's own target rules). */
export function hostPlatformRefusal(
  host: { platform: string; arch: string; cpuinfo: () => string; musl: () => boolean } = {
    platform: process.platform, arch: process.arch,
    cpuinfo: () => fs.readFileSync('/proc/cpuinfo', 'utf8'), musl: () => fs.existsSync('/etc/alpine-release'),
  },
): string | null {
  if (host.platform !== 'linux' || host.arch !== 'x64') return 'platform_unsupported';
  try {
    if (!/\bavx2\b/u.test(host.cpuinfo()) || host.musl()) return 'platform_unsupported';
  } catch {
    return 'platform_unsupported';
  }
  return null;
}

/**
 * B-2083: the crossing snapshot covers `<home>/.local/share/opencode` for the host and every
 * member home; members always run on their own tree (grant homes are symlinks into the grantor's
 * covered tree). A server-level XDG_DATA_HOME elsewhere moves the operator store out of that
 * coverage, so the crossing is refused while it is set (never a partial snapshot).
 */
export function serverDataHomeOverridden(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): boolean {
  const value = env.XDG_DATA_HOME?.trim();
  if (!value) return false;
  return path.resolve(value) !== path.join(home, '.local', 'share');
}

const DEFAULT_DEPS: CrossingDeps = Object.freeze({
  releaseSupportsGen2: openCodeReleaseRunsGen2,
  bridgeReady: () => bridgeMarkerReady(),
  platformRefusal: () => hostPlatformRefusal(),
  dataHomeOverridden: () => serverDataHomeOverridden(),
  newestAsset: () => newestGen2Release(),
  installAsset: installCompatAsset,
  selfTest: (binary: string) => runOpenCode2ParitySelfTest(binary),
});

let overrides: Partial<CrossingDeps> | null = null;

/** Test seam: replaces some crossing effects (null restores the defaults). */
export function _setCrossingDepsOverrides(next: Partial<CrossingDeps> | null): void {
  overrides = next;
}

/** The crossing effects in force. */
export function resolveCrossingDeps(): CrossingDeps {
  return { ...DEFAULT_DEPS, ...(overrides ?? {}) };
}

/** Why `installedVersion` may not cross now, or null when it may. */
export function crossingRefusal(installedVersion: string | null, deps: CrossingDeps = resolveCrossingDeps()): HarnessCrossingRefusal | null {
  if (installedVersion === null) return 'not_installed';
  if (isOpenCodeCrossed(installedVersion)) return 'crossed';
  if (deps.platformRefusal()) return 'platform_unsupported';
  if (deps.dataHomeOverridden()) return 'data_home_override';
  if (!deps.releaseSupportsGen2()) return 'release_unsupported';
  if (!deps.bridgeReady()) return 'bridge_missing';
  return null;
}

/** The status-row offer, shown apart from the ordinary update (never part of "update all"). */
export function openCodeCrossingOffer(installedVersion: string, latest: string | null): HarnessCrossingOffer | null {
  const deps = resolveCrossingDeps();
  const reason = crossingRefusal(installedVersion, deps);
  if (reason === 'crossed') return { toVersion: installedVersion, available: false, reason };
  if (!latest || !/^2\.\d+\.\d+$/u.test(latest)) return null;
  return { toVersion: latest, available: reason === null, reason };
}
