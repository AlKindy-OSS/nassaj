import { api } from '../../../utils/api';

import { bytesToBase64 } from './office/embeddedImages';
import { PreviewTooLargeError, readResponseBounded } from './office/readBounded';

const MiB = 1024 * 1024;
const MAX_FILES = 200;
const MAX_FILE_BYTES = 10 * MiB;
const MAX_INPUT_BYTES = 25 * MiB;
// Repeated references repeat their data: URL, so the output has its own budget.
const MAX_OUTPUT_CHARS = 48 * MiB;
const PARALLEL_READS = 6;

const MIME_BY_KIND = {
  css: { css: 'text/css' },
  script: { js: 'text/javascript', mjs: 'text/javascript' },
  // Images and fonts share one kind: CSS url() does not say which it wants.
  media: {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml',
    woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf',
  },
} as const;
export type AssetKind = keyof typeof MIME_BY_KIND;

export type HtmlPreviewPage = {
  projectId: string;
  filePath: string;
  /** Chat session whose copy the page came from; its files are read from the same copy. */
  sessionId?: string | null;
};

function decodePath(path: string): string | null {
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

/**
 * Project path of a relative reference made by the file `from`, or null when it
 * is a web/data URL, leaves the project, or names a hidden file or folder.
 */
export function resolveReference(from: string, reference: string): string | null {
  const raw = reference.trim();
  if (!raw || /^(?:[a-z][a-z0-9+.-]*:|[/#?])/i.test(raw)) return null;
  const path = decodePath(raw.replace(/[?#].*$/s, ''));
  if (path === null || /[\\\p{Cc}]/u.test(path)) return null;
  const segments = from.split('/').slice(0, -1);
  const rootDepth = from.startsWith('/') ? 1 : 0;
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segments.length <= rootDepth) return null;
      segments.pop();
    } else if (part.startsWith('.')) {
      return null;
    } else {
      segments.push(part);
    }
  }
  return segments.join('/');
}

function mimeOf(path: string, kind: AssetKind): string | undefined {
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  return (MIME_BY_KIND[kind] as Record<string, string>)[extension];
}

/** `bytes` as a base64 data: URL of type `mime`. */
export const toDataUrl = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${bytesToBase64(bytes)}`;

/** Stops a refused or oversized download; one that was read to its end needs nothing. */
async function discard(response: Response | undefined) {
  if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
}

/** Bytes of a project file, or null when it is missing or refused. Throws PreviewTooLargeError past `limit`. */
async function download({ projectId, sessionId }: HtmlPreviewPage, path: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  let response: Response | undefined;
  try {
    response = await api.readFileBlob(projectId, path, { signal, sessionId });
    if (response.ok) return await readResponseBounded(response, limit);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PreviewTooLargeError) throw error;
  } finally {
    await discard(response);
  }
  return null;
}

/**
 * Reads a page's project files once each. A file that is missing, or past the
 * count and size budgets, is left out so that the page still shows.
 */
export class AssetReader {
  /** True once a budget left something out. */
  incomplete = false;

  private readonly files = new Map<string, Promise<Uint8Array | null>>();

  private readonly lanes: Promise<unknown>[] = Array.from({ length: PARALLEL_READS }, () => Promise.resolve());

  private remainingInput = MAX_INPUT_BYTES;

  private remainingOutput = MAX_OUTPUT_CHARS;

  constructor(private readonly page: HtmlPreviewPage, private readonly signal: AbortSignal) {}

  /** Takes `length` characters of the output budget; false when they do not fit. */
  reserve(length: number): boolean {
    if (length > this.remainingOutput) return this.leaveOut();
    this.remainingOutput -= length;
    return true;
  }

  read(path: string, kind: AssetKind): Promise<Uint8Array | null> {
    if (!mimeOf(path, kind)) return Promise.resolve(null);
    const known = this.files.get(path);
    if (known) return known;
    if (this.files.size >= MAX_FILES) {
      this.leaveOut();
      return Promise.resolve(null);
    }
    const lane = this.files.size % PARALLEL_READS;
    const file = this.lanes[lane].then(() => this.readWithinBudget(path));
    this.lanes[lane] = file;
    this.files.set(path, file);
    return file;
  }

  /** The referenced file as a data: URL, or null when it is not embedded. */
  async dataUrl(from: string, reference: string, kind: 'script' | 'media'): Promise<string | null> {
    const path = resolveReference(from, reference);
    const mime = path && mimeOf(path, kind);
    const bytes = path && mime ? await this.read(path, kind) : null;
    if (!bytes || !mime) return null;
    const url = toDataUrl(mime, bytes);
    return this.reserve(url.length) ? url : null;
  }

  private leaveOut(): false {
    this.incomplete = true;
    return false;
  }

  private async readWithinBudget(path: string): Promise<Uint8Array | null> {
    try {
      const bytes = await download(this.page, path, Math.min(MAX_FILE_BYTES, this.remainingInput), this.signal);
      // Parallel reads share the budget, so it may have shrunk meanwhile.
      if ((bytes?.length ?? 0) > this.remainingInput) throw new PreviewTooLargeError();
      this.remainingInput -= bytes?.length ?? 0;
      return bytes;
    } catch (error) {
      if (!(error instanceof PreviewTooLargeError)) throw error;
      this.leaveOut();
      return null;
    }
  }
}
