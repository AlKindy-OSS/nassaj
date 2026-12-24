/**
 * ADR-275 S4: the newest OpenCode 2 its registry publishes. The npm metadata names the version, the
 * tarball and its sha512 (`dist.integrity`); everything else about the asset (host, archive layout)
 * is the measured layout of the crossing's release. Anything unexpected throws, and the
 * update job then keeps the installed version.
 */
import { OPENCODE_GEN2_RELEASE, changesOpenCodeGeneration } from '@/modules/providers/list/opencode/adapter/install-layout.js';

import { readCapped } from '../bounded-fetch.js';
import { fetchAllowed, type ReleaseAssetSpec } from '../opencode-asset.js';

/** The npm package of the build Nassaj installs (linux-x64, as the crossing). */
export const OPENCODE_GEN2_PACKAGE = '@opencode/cli-linux-x64';

const PACKAGE_URL = `https://registry.npmjs.org/${OPENCODE_GEN2_PACKAGE}`;
/** A runaway-download bound only: releases grow, and a tight cap would become a version pin. */
const MAX_TARBALL_BYTES = 1024 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 2 * MAX_TARBALL_BYTES;
const METADATA_MAX_BYTES = 64 * 1024;
const METADATA_TIMEOUT_MS = 30_000;
/** A plain release number: pre-releases are never offered. */
const RELEASE = /^\d+\.\d+\.\d+$/u;
const SHA512 = /^sha512-([A-Za-z0-9+/]{86}==)$/u;

type Metadata = { version?: unknown; dist?: { tarball?: unknown; integrity?: unknown } };

/** Reads the registry's `latest` and returns its verified-by-sha512 asset; null when it is another generation. */
export async function newestGen2Release(fetchImpl: typeof fetch = fetch): Promise<ReleaseAssetSpec | null> {
  const { allowedHosts, maxRedirects } = OPENCODE_GEN2_RELEASE;
  const signal = AbortSignal.timeout(METADATA_TIMEOUT_MS);
  const response = await fetchAllowed({ url: `${PACKAGE_URL}/latest`, allowedHosts, maxRedirects }, fetchImpl, signal);
  const { version, dist } = JSON.parse(Buffer.from(await readCapped(response, METADATA_MAX_BYTES, signal)).toString('utf8')) as Metadata;
  if (typeof version !== 'string' || !RELEASE.test(version)) throw new Error('the registry named no OpenCode release');
  if (changesOpenCodeGeneration(OPENCODE_GEN2_RELEASE.version, version)) return null;
  const url = `${PACKAGE_URL}/-/cli-linux-x64-${version}.tgz`;
  const tarballSha512 = SHA512.exec(String(dist?.integrity))?.[1];
  if (dist?.tarball !== url || !tarballSha512) throw new Error('the OpenCode release has no usable address or fingerprint');
  return {
    url, allowedHosts, maxRedirects, tarballSha512, version, entryName: OPENCODE_GEN2_RELEASE.entryName, skipEntries: 'any',
    capBytes: MAX_TARBALL_BYTES, maxUncompressedBytes: MAX_UNCOMPRESSED_BYTES,
  };
}
