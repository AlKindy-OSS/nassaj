/**
 * ADR-268 §6, the "install layout" concern of the adapter seam (S6).
 *
 * The official installer (`https://opencode.ai/install`, the same bytes as `/v2/install`; read
 * 2026-12-19, sha256 63662e2a…298f5e) installs every version the same way: it downloads the npm
 * tarball `@opencode/cli-<target>` (gen 2) or `opencode-<target>` (gen 1), moves
 * `package/bin/opencode` to `~/.opencode/bin/opencode` (0755), and on every run rewrites
 * `~/.opencode/bin/opencode2` as the two-line shim `exec "$(dirname "$0")/opencode" "$@"`. That
 * shim is the `opencode2` already found on the host: the installer wrote it, and it always runs
 * whatever `opencode` is. Nassaj never runs, relies on or deletes it, and reads the generation
 * from `~/.opencode/bin/opencode --version` only (`opencode v2.6.4` on gen 2).
 *
 * Nassaj does not pipe the script into a shell (it also edits shell rc files and picks a
 * baseline or musl build on its own). It downloads the same tarball the script would, pinned
 * and verified, and places the binary at the same path, exactly as gen 1 is installed today.
 */
import type { PinnedAssetSpec } from '@/modules/providers/harness-update/opencode-asset.js';

import { openCodeAdapterFor } from './opencode-adapter.js';

/**
 * `@opencode/cli-linux-x64@2.6.4`, measured 2026-12-19 from registry.npmjs.org (no redirect):
 * tarball 128 643 736 bytes, its npm `dist.integrity` (sha512) matched the bytes; two entries,
 * `package/package.json` and `package/bin/opencode` (270 481 584 bytes); `--version` prints
 * `opencode v2.6.4` in an isolated HOME without starting a service.
 * The crossing lands on this release; the update button then brings the newest one (ADR-275 S4).
 */
export const OPENCODE_GEN2_RELEASE: PinnedAssetSpec = Object.freeze({
  url: 'https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.6.4.tgz',
  allowedHosts: Object.freeze(['registry.npmjs.org']),
  maxRedirects: 0,
  size: 128_643_736,
  capBytes: 160 * 1024 * 1024,
  tarballSha256: 'f67bb15c7558cb7a5c4e522f27e952db394107036f44b6123ad41ccc606acb7b',
  tarballSha512: 'HN/a2dY8YmULNDTHm13A322DFUSpI8/XmQs2oZeRTiTsiIuJf8fRfhf+tJBq555Ez9YuqMoMBjHUBMIcwUCk+Q==',
  entryName: 'package/bin/opencode',
  skipEntries: Object.freeze(['package/package.json']),
  binarySha256: '8d9d02c4bc679046fe5bf91b9f6a073b35f6a0993da8d37f72b330208cb5be77',
  version: '2.6.4',
  maxUncompressedBytes: 400 * 1024 * 1024,
});

/** The generation the pinned crossing installs. */
const CROSSING_GENERATION = 2;

/** True when this release launches OpenCode 2 (the supported set holds 2). */
export function openCodeReleaseRunsGen2(): boolean {
  return openCodeAdapterFor(CROSSING_GENERATION) !== null;
}

/** The generation (major) of a parsed version (`1.19.6`, `2.6.4`), or null when unparsable. */
export function openCodeGenerationOf(version: string | null | undefined): number | null {
  const match = typeof version === 'string' ? /^(\d+)\.\d+\.\d+/u.exec(version.trim()) : null;
  return match ? Number.parseInt(match[1], 10) : null;
}

/** True when `version` is the crossing's generation or newer (`opencode upgrade` stays off it). */
export function isOpenCodeCrossed(version: string | null | undefined): boolean {
  const generation = openCodeGenerationOf(version);
  return generation !== null && generation >= CROSSING_GENERATION;
}

/** True when an install moved from one generation to another (never through the ordinary update). */
export function changesOpenCodeGeneration(from: string | null, to: string | null): boolean {
  const before = openCodeGenerationOf(from);
  const after = openCodeGenerationOf(to);
  return before !== null && after !== null && before !== after;
}
