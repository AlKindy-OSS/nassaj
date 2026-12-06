import { OfficeAbortError } from './cancellation';
import { canonicalDataUrl } from './dataUrl';
import { MAX_EMBEDDED_IMAGE_BYTES, MAX_SINGLE_IMAGE_BYTES } from './previewModel';
import { OfficeParseError, type OfficePackage } from './zipXml';

const BASE64_CHUNK = 0x8000;

/** Base64 of `bytes`, encoded in chunks so large images do not overflow the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK));
  }
  return btoa(binary);
}

/**
 * Loads embedded pictures for one preview as validated raster data: URLs.
 * Each part is read once (cached by path), oversized or non-raster parts are
 * skipped, and the raw bytes of all pictures share one budget. A picture that
 * fails to read never fails the whole preview; cancellation still propagates.
 */
export class ImageLoader {
  private readonly cache = new Map<string, string | null>();
  private bytes = 0;

  constructor(private readonly pkg: OfficePackage) {}

  /** The picture at `path` as a raster data URL, or null when absent, unsafe or over budget. */
  async load(path: string | undefined): Promise<string | null> {
    if (!path) return null;
    const cached = this.cache.get(path);
    if (cached !== undefined) return cached;
    const url = this.bytes < MAX_EMBEDDED_IMAGE_BYTES ? await this.read(path) : null;
    this.cache.set(path, url);
    return url;
  }

  private async read(path: string): Promise<string | null> {
    let bytes: Uint8Array | null;
    try {
      bytes = await this.pkg.readBytes(path);
    } catch (error) {
      if (error instanceof OfficeAbortError || !(error instanceof OfficeParseError)) throw error;
      return null;
    }
    if (!bytes || bytes.length > MAX_SINGLE_IMAGE_BYTES) return null;
    this.bytes += bytes.length;
    if (this.bytes > MAX_EMBEDDED_IMAGE_BYTES) return null;
    return canonicalDataUrl(`data:application/octet-stream;base64,${bytesToBase64(bytes)}`, ['image']);
  }
}
