/**
 * opencode "restore compatible" asset install (T-1871 stage 3, spec §10,
 * qa condition 4).
 *
 * Downloads a release tarball, at most 3 redirects
 * and only across {github.com, release-assets.githubusercontent.com}; the
 * Content-Length AND the streamed byte count must equal the published size
 * (hard cap 80 MB) and the tarball sha256 must match. The archive is parsed
 * here (no external tar): exactly ONE regular entry named `opencode` is
 * accepted — links, devices, directories, PAX/GNU extension headers, absolute
 * or `..` names, duplicates and a different name all fail closed — with a
 * 300 MB uncompressed cap. A spec may name extra regular entries to read past
 * (`skipEntries`, e.g. the npm `package/package.json`; ADR-268 S6). The extracted binary must hash to the verified pin
 * and report the pinned `--version` BEFORE it is renamed over the live path.
 * Staging lives in `/var/tmp/nassaj-harness-<jobId>` (0700), removed in finally.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

import { PINNED_VENDOR_DIGESTS } from '@/services/isolation/vendor-binary-integrity.js';

import { fsyncPath, isOwnerOnly, ownerUid } from '../../../platform/owner-only.js';

import { isHeldFile, removeTree, whileHeld } from '../../../platform/held-files.js';
import { copyFileHashed, hashFile } from './snapshot/durable-fs.js';
import { snapshotError } from './snapshot/errors.js';
import { assertJobId, restoreTempPath } from './snapshot/paths.js';

/**
 * A release asset: either pinned in code, or the newest one its registry publishes. A published one
 * has no size or sha256 known in advance, so it is trusted by the vendor's sha512 alone.
 */
export interface ReleaseAssetSpec {
  url: string;
  allowedHosts: readonly string[];
  maxRedirects: number;
  size?: number;
  capBytes: number;
  tarballSha256?: string;
  /** The vendor's own fingerprint when it publishes one (npm `dist.integrity`, base64 sha512). */
  tarballSha512?: string;
  entryName: string;
  /** Other regular entries the archive may carry (`any`: whatever they are named); read past, never written. */
  skipEntries?: readonly string[] | 'any';
  /** The archive may list its folders; they are read past, never created. */
  skipFolders?: true;
  binarySha256?: string;
  version: string;
  maxUncompressedBytes: number;
}

/** An asset pinned in code: every fingerprint is known before the download. */
export type PinnedAssetSpec = ReleaseAssetSpec & Required<Pick<ReleaseAssetSpec, 'size' | 'tarballSha256' | 'binarySha256'>>;

/** opencode 1.18.32 linux-x64 (docs/ops/t1871-measurements.md §c2, B-1370). */
export const OPENCODE_COMPAT_ASSET: PinnedAssetSpec = Object.freeze({
  url: 'https://github.com/anomalyco/opencode/releases/download/v1.18.32/opencode-linux-x64.tar.gz',
  allowedHosts: Object.freeze(['github.com', 'release-assets.githubusercontent.com']),
  maxRedirects: 3,
  size: 60_608_353,
  capBytes: 80 * 1024 * 1024,
  tarballSha256: '3046e0404fdc60fb80307e7a47824ba07477364178a4d09baa8548496dd6d43b',
  entryName: 'opencode',
  binarySha256: PINNED_VENDOR_DIGESTS.opencode.sha256,
  version: PINNED_VENDOR_DIGESTS.opencode.version,
  maxUncompressedBytes: 300 * 1024 * 1024,
});

/** Inputs of one install; `fetchImpl` and `readVersion` are injectable. */
export interface AssetInstallOptions {
  jobId: string;
  destPath: string;
  /** Given for a first install: a file at `destPath` is refused (ASSET_PLACE_TAKEN), and this is called once ours is there. */
  onFirstPlaced?: () => void;
  readVersion: (binaryPath: string) => string | null | Promise<string | null>;
  spec?: ReleaseAssetSpec;
  fetchImpl?: typeof fetch;
  stagingParent?: string;
  /** Overall download deadline (default DOWNLOAD_DEADLINE_MS); abort → ASSET_DOWNLOAD_TIMEOUT. */
  signal?: AbortSignal;
}

/** Per-hop response deadline of `fetchAllowed` (T-2062 qa I-1). */
export const FETCH_HOP_TIMEOUT_MS = 60_000;
/** Default overall deadline of one asset download when the caller gives none. */
export const DOWNLOAD_DEADLINE_MS = 10 * 60 * 1000;

/**
 * Resolves/rejects with `p`, or rejects ASSET_DOWNLOAD_TIMEOUT as soon as
 * `signal` aborts — even when `p` itself never settles (an injected fetch, a
 * stalled body read). A late rejection of `p` is swallowed.
 */
export function withAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(snapshotError('ASSET_DOWNLOAD_TIMEOUT'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(snapshotError('ASSET_DOWNLOAD_TIMEOUT'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then((value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, (error: unknown) => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.aborted ? snapshotError('ASSET_DOWNLOAD_TIMEOUT') : error);
    });
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCK = 512;
const INSTALLED_MODE = 0o755;

/** The redirect-policy fields `fetchAllowed` reads (shared with T-2062 script installs). */
export type AllowedFetchSpec = Pick<ReleaseAssetSpec, 'url' | 'allowedHosts' | 'maxRedirects'>;

function assertAllowedUrl(raw: string, spec: AllowedFetchSpec): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw snapshotError('ASSET_HOST_NOT_ALLOWED');
  }
  const ok = url.protocol === 'https:' && url.port === '' && !url.username && !url.password
    && spec.allowedHosts.includes(url.hostname);
  if (!ok) throw snapshotError('ASSET_HOST_NOT_ALLOWED');
}

/** One request with a deadline for its answer. The body that follows has the caller's deadline alone, however slow it is. */
async function fetchHop(url: string, fetchImpl: typeof fetch, signal: AbortSignal, hopTimeoutMs: number): Promise<Response> {
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(), hopTimeoutMs);
  const hopSignal = AbortSignal.any([waiting.signal, signal]);
  try {
    return await withAbort(fetchImpl(url, { redirect: 'manual', signal: hopSignal }), hopSignal);
  } finally {
    clearTimeout(timer);
  }
}

/** Follows at most `maxRedirects` redirects, every hop on the allowlist; returns the 200. `signal` also ends its body. */
export async function fetchAllowed(
  spec: AllowedFetchSpec,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  hopTimeoutMs: number = FETCH_HOP_TIMEOUT_MS,
): Promise<Response> {
  let url = spec.url;
  for (let hop = 0; ; hop += 1) {
    assertAllowedUrl(url, spec);
    const res = await fetchHop(url, fetchImpl, signal, hopTimeoutMs);
    if (!REDIRECT_STATUSES.has(res.status)) {
      if (res.status !== 200) throw snapshotError('ASSET_HTTP_STATUS');
      return res;
    }
    await res.body?.cancel();
    if (hop >= spec.maxRedirects) throw snapshotError('ASSET_REDIRECT_LIMIT');
    const location = res.headers.get('location');
    if (!location) throw snapshotError('ASSET_HTTP_STATUS');
    url = new URL(location, url).toString();
  }
}

/** Streams the body to `file` (0600) enforcing Content-Length, size, cap and tarball sha. */
export async function downloadVerified(
  res: Response,
  file: string,
  spec: ReleaseAssetSpec,
  signal?: AbortSignal,
): Promise<void> {
  if (!spec.tarballSha256 && !spec.tarballSha512) throw snapshotError('ASSET_DIGEST_MISMATCH');
  const declared = Number(res.headers.get('content-length'));
  if (!Number.isSafeInteger(declared) || declared > spec.capBytes) throw snapshotError('ASSET_TOO_LARGE');
  const size = spec.size ?? declared;
  if (declared !== size) throw snapshotError('ASSET_SIZE_MISMATCH');
  if (!res.body) throw snapshotError('ASSET_SIZE_MISMATCH');
  const hash = createHash('sha256');
  const vendorHash = spec.tarballSha512 ? createHash('sha512') : null;
  const fd = fs.openSync(file, 'wx', 0o600);
  let received = 0;
  try {
    const reader = res.body.getReader();
    const read = () => withAbort(reader.read(), signal).catch(async (error: unknown) => {
      await reader.cancel().catch(() => {});
      throw error;
    });
    for (let r = await read(); !r.done; r = await read()) {
      received += r.value.length;
      if (received > size || received > spec.capBytes) {
        await reader.cancel();
        throw snapshotError('ASSET_TOO_LARGE');
      }
      hash.update(r.value);
      vendorHash?.update(r.value);
      fs.writeSync(fd, r.value);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (received !== size) throw snapshotError('ASSET_SIZE_MISMATCH');
  if (spec.tarballSha256 && hash.digest('hex') !== spec.tarballSha256) throw snapshotError('ASSET_DIGEST_MISMATCH');
  if (vendorHash && vendorHash.digest('base64') !== spec.tarballSha512) throw snapshotError('ASSET_DIGEST_MISMATCH');
}

function cString(buf: Buffer, start: number, end: number): string {
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function octal(buf: Buffer, start: number, end: number): number {
  if (buf[start] & 0x80) throw snapshotError('ASSET_ARCHIVE_INVALID');
  const text = cString(buf, start, end).trim();
  if (!/^[0-7]+$/.test(text)) throw snapshotError('ASSET_ARCHIVE_INVALID');
  return parseInt(text, 8);
}

const FOLDER = '5';

/** Parsed and validated ustar header: only a regular file with a safe name passes, or an empty folder entry. */
export function parseTarHeader(block: Buffer): { name: string; size: number; isFolder: boolean } {
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i];
  if (sum !== octal(block, 148, 156)) throw snapshotError('ASSET_ARCHIVE_INVALID');
  const type = String.fromCharCode(block[156]);
  if (type !== '0' && type !== '\0' && type !== FOLDER) throw snapshotError('ASSET_ENTRY_UNSAFE');
  const base = cString(block, 0, 100);
  const prefix = cString(block, 257, 262) === 'ustar' ? cString(block, 345, 500) : '';
  const name = prefix ? `${prefix}/${base}` : base;
  if (!name || path.isAbsolute(name) || name.split('/').includes('..')) throw snapshotError('ASSET_ENTRY_UNSAFE');
  const size = octal(block, 124, 136);
  if (type === FOLDER && size > 0) throw snapshotError('ASSET_ENTRY_UNSAFE');
  return { name, size, isFolder: type === FOLDER };
}

/** Writable tar consumer that extracts the single expected entry to `outFile`. */
class SingleEntryExtractor extends Writable {
  private pending = Buffer.alloc(0);
  private state: 'header' | 'body' | 'pad' | 'end' = 'header';
  private remaining = 0;
  private padding = 0;
  private total = 0;
  private entries = 0;
  private readonly seen = new Set<string>();
  private fd: number | null = null;

  constructor(private readonly outFile: string, private readonly spec: ReleaseAssetSpec) {
    super();
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, done: (error?: Error | null) => void): void {
    try {
      this.total += chunk.length;
      if (this.total > this.spec.maxUncompressedBytes) throw snapshotError('ASSET_TOO_LARGE');
      this.pending = Buffer.concat([this.pending, chunk]);
      while (this.step()) { /* consume */ }
      done();
    } catch (error) {
      done(error as Error);
    }
  }

  override _final(done: (error?: Error | null) => void): void {
    this.closeFd();
    const complete = this.state === 'end' && this.entries === 1;
    done(complete ? null : snapshotError(this.entries === 0 ? 'ASSET_ENTRY_NAME_MISMATCH' : 'ASSET_ARCHIVE_INVALID'));
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.closeFd();
    done(error);
  }

  private closeFd(): void {
    if (this.fd !== null) fs.closeSync(this.fd);
    this.fd = null;
  }

  /** Consumes one unit of `pending`; false when more input is needed. */
  private step(): boolean {
    if (this.state === 'end') {
      if (this.pending.some((b) => b !== 0)) throw snapshotError('ASSET_ARCHIVE_INVALID');
      this.pending = Buffer.alloc(0);
      return false;
    }
    if (this.state === 'body') return this.stepBody();
    if (this.state === 'pad') {
      const n = Math.min(this.padding, this.pending.length);
      this.pending = this.pending.subarray(n);
      this.padding -= n;
      if (this.padding === 0) this.state = 'header';
      return n > 0 && this.pending.length > 0;
    }
    if (this.pending.length < BLOCK) return false;
    this.stepHeader(this.pending.subarray(0, BLOCK));
    this.pending = this.pending.subarray(BLOCK);
    return true;
  }

  private stepHeader(block: Buffer): void {
    if (block.every((b) => b === 0)) {
      this.state = 'end';
      return;
    }
    const { name, size, isFolder } = parseTarHeader(block);
    const { entryName, skipEntries, skipFolders } = this.spec;
    if (isFolder) {
      if (!skipFolders) throw snapshotError('ASSET_ENTRY_UNSAFE');
      return; // The next header follows at once.
    }
    const skipped = name !== entryName && (skipEntries === 'any' || (skipEntries?.includes(name) ?? false));
    if (name !== entryName && !skipped) throw snapshotError('ASSET_ENTRY_NAME_MISMATCH');
    if (this.seen.has(name)) throw snapshotError('ASSET_ENTRY_DUPLICATE');
    if (size > this.spec.maxUncompressedBytes) throw snapshotError('ASSET_TOO_LARGE');
    this.seen.add(name);
    if (!skipped) this.entries += 1;
    this.fd = skipped ? null : fs.openSync(this.outFile, 'wx', 0o700);
    this.remaining = size;
    this.padding = (BLOCK - (size % BLOCK)) % BLOCK;
    this.state = size > 0 ? 'body' : 'header';
    if (size === 0) this.closeFd();
  }

  private stepBody(): boolean {
    const n = Math.min(this.remaining, this.pending.length);
    if (n === 0) return false;
    if (this.fd !== null) fs.writeSync(this.fd, this.pending, 0, n);
    this.pending = this.pending.subarray(n);
    this.remaining -= n;
    if (this.remaining === 0) {
      if (this.fd !== null) fs.fsyncSync(this.fd);
      this.closeFd();
      this.state = this.padding > 0 ? 'pad' : 'header';
    }
    return this.pending.length > 0;
  }
}

/** Gunzips `tarball` and extracts its single `spec.entryName` entry to `outFile`. */
export async function extractSingleEntry(tarball: string, outFile: string, spec: ReleaseAssetSpec): Promise<void> {
  try {
    await pipeline(fs.createReadStream(tarball), zlib.createGunzip(), new SingleEntryExtractor(outFile, spec));
  } catch (error) {
    if ((error as { code?: string }).code?.startsWith('ASSET_')) throw error;
    throw snapshotError('ASSET_ARCHIVE_INVALID');
  }
}

function makeStagingDir(parent: string, jobId: string): string {
  const dir = path.join(parent, `nassaj-harness-${jobId}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  const st = fs.lstatSync(dir);
  const isPrivate = process.platform === 'win32'
    ? isOwnerOnly(dir, st, { uid: ownerUid(), mode: 0o700 })
    : st.uid === process.getuid?.() && (st.mode & 0o077) === 0;
  if (!st.isDirectory() || !isPrivate) {
    throw new Error('staging directory is not private');
  }
  return dir;
}

/** The sha256 of the extracted binary, once it matches the pin (when there is one) and the version. */
async function verifyExtracted(bin: string, spec: ReleaseAssetSpec, readVersion: AssetInstallOptions['readVersion']): Promise<string> {
  const { sha256 } = hashFile(bin);
  if (spec.binarySha256 && sha256 !== spec.binarySha256) throw snapshotError('ASSET_DIGEST_MISMATCH');
  if ((await readVersion(bin)) !== spec.version) throw snapshotError('ASSET_VERSION_MISMATCH');
  return sha256;
}

/** Moves `tmp` to `dest` only when nothing is there: a hard link never replaces a file. */
function moveToEmptyPlace(tmp: string, dest: string): void {
  try {
    fs.linkSync(tmp, dest);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw snapshotError('ASSET_PLACE_TAKEN');
  }
  // A drive without hard links: look, then rename.
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw snapshotError('ASSET_PLACE_TAKEN');
  fs.renameSync(tmp, dest);
}

async function installOver(bin: string, sha: string, { destPath: dest, jobId, onFirstPlaced }: AssetInstallOptions): Promise<void> {
  const tmp = restoreTempPath(dest, jobId);
  fs.rmSync(tmp, { force: true });
  try {
    if (copyFileHashed(bin, tmp, INSTALLED_MODE).sha256 !== sha) throw snapshotError('ASSET_DIGEST_MISMATCH');
    await whileHeld(() => (onFirstPlaced ? moveToEmptyPlace(tmp, dest) : fs.renameSync(tmp, dest)));
    onFirstPlaced?.();
  } finally {
    await whileHeld(() => fs.rmSync(tmp, { force: true }));
  }
  fsyncPath(path.dirname(dest));
}

/**
 * Downloads, verifies and installs the compatible opencode binary over
 * `destPath`. Nothing touches `destPath` unless every check passed.
 */
export async function installCompatAsset(opts: AssetInstallOptions): Promise<void> {
  assertJobId(opts.jobId);
  const spec = opts.spec ?? OPENCODE_COMPAT_ASSET;
  const staging = makeStagingDir(opts.stagingParent ?? '/var/tmp', opts.jobId);
  const signal = opts.signal ?? AbortSignal.timeout(DOWNLOAD_DEADLINE_MS);
  try {
    const res = await fetchAllowed(spec, opts.fetchImpl ?? fetch, signal);
    const tarball = path.join(staging, 'asset.tar.gz');
    await downloadVerified(res, tarball, spec, signal);
    const bin = path.join(staging, path.basename(spec.entryName));
    await extractSingleEntry(tarball, bin, spec);
    const sha256 = await verifyExtracted(bin, spec, opts.readVersion);
    await installOver(bin, sha256, opts);
  } finally {
    // What another program still holds on Windows goes at the next start; the result of the install stands.
    await removeTree(staging).catch((error: unknown) => { if (!isHeldFile(error)) throw error; });
  }
}
