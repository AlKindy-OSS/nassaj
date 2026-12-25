/**
 * ADR-275 S4: the newest OpenCode 2 its registry publishes. The npm metadata names the version, the
 * tarball and its sha512 (`dist.integrity`); everything else about the asset (host, archive layout)
 * is the measured layout of the crossing's release. Anything unexpected throws, and the
 * update job then keeps the installed version.
 */
import { OPENCODE_GEN2_RELEASE, changesOpenCodeGeneration } from '@/modules/providers/list/opencode/adapter/install-layout.js';

import { readCapped } from '../bounded-fetch.js';
import { fetchAllowed, type ReleaseAssetSpec } from '../opencode-asset.js';

/** The build and the program inside its archive, per system and processor (ADR-276 D10 point 4). */
const BUILDS: Readonly<Record<string, Readonly<{ build: string; entryName: string; skipFolders?: true }>>> = Object.freeze({
  'linux-x64': { build: 'cli-linux-x64', entryName: OPENCODE_GEN2_RELEASE.entryName },
  'linux-arm64': { build: 'cli-linux-arm64', entryName: OPENCODE_GEN2_RELEASE.entryName },
  'win32-x64': { build: 'cli-windows-x64', entryName: `${OPENCODE_GEN2_RELEASE.entryName}.exe`, skipFolders: true },
});

const buildFor = ({ platform, arch }: { platform: string; arch: string }) => BUILDS[`${platform}-${arch}`];

/** The npm package of the build Nassaj installs here; where it has none, the one whose version speaks for all. */
export const OPENCODE_GEN2_PACKAGE = `@opencode/${(buildFor(process) ?? BUILDS['linux-x64']).build}`;

/** A runaway-download bound only: releases grow, and a tight cap would become a version pin. */
const MAX_TARBALL_BYTES = 1024 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 2 * MAX_TARBALL_BYTES;
const METADATA_MAX_BYTES = 64 * 1024;
const METADATA_TIMEOUT_MS = 30_000;
/** A plain release number: pre-releases are never offered. */
const RELEASE = /^\d+\.\d+\.\d+$/u;
const SHA512 = /^sha512-([A-Za-z0-9+/]{86}==)$/u;

type Metadata = { version?: unknown; dist?: { tarball?: unknown; integrity?: unknown } };

/**
 * Reads the registry's `latest` of the build for `host` and returns its verified-by-sha512 asset; null when it is
 * another generation. The install, the ordinary update and the crossing all take their package from here.
 */
export async function newestGen2Release(
  fetchImpl: typeof fetch = fetch, host: { platform: string; arch: string } = process,
): Promise<ReleaseAssetSpec | null> {
  const release = buildFor(host);
  if (!release) throw new Error('OpenCode has no build for this computer');
  const packageUrl = `https://registry.npmjs.org/@opencode/${release.build}`;
  const { allowedHosts, maxRedirects } = OPENCODE_GEN2_RELEASE;
  const signal = AbortSignal.timeout(METADATA_TIMEOUT_MS);
  const response = await fetchAllowed({ url: `${packageUrl}/latest`, allowedHosts, maxRedirects }, fetchImpl, signal);
  const { version, dist } = JSON.parse(Buffer.from(await readCapped(response, METADATA_MAX_BYTES, signal)).toString('utf8')) as Metadata;
  if (typeof version !== 'string' || !RELEASE.test(version)) throw new Error('the registry named no OpenCode release');
  if (changesOpenCodeGeneration(OPENCODE_GEN2_RELEASE.version, version)) return null;
  const url = `${packageUrl}/-/${release.build}-${version}.tgz`;
  const tarballSha512 = SHA512.exec(String(dist?.integrity))?.[1];
  if (dist?.tarball !== url || !tarballSha512) throw new Error('the OpenCode release has no usable address or fingerprint');
  return {
    url, allowedHosts, maxRedirects, tarballSha512, version, entryName: release.entryName, skipEntries: 'any',
    ...(release.skipFolders ? { skipFolders: true } : {}),
    capBytes: MAX_TARBALL_BYTES, maxUncompressedBytes: MAX_UNCOMPRESSED_BYTES,
  };
}
