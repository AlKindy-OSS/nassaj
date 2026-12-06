/**
 * attachImageEncode.ts — fit an edited picture under the composer's per-image
 * limit before it is attached.
 *
 * Lightbox edits are exported as full-resolution PNG (best for Download), but a
 * drawing on a 12MP phone photo is 20–35MB and even a 2048px crop as PNG is
 * 5–8MB. For Attach, anything over the limit is redrawn at most 2048px on its
 * longest side and encoded as JPEG, stepping quality down until it fits.
 */
import { MAX_IMAGE_BYTES } from '../context/ComposerAttachContext';

import { MAX_OUTPUT_SIDE } from './cropImage';

/** JPEG qualities tried in order; the first encoding under the limit wins. */
export const ATTACH_QUALITIES = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4] as const;

/** A decoded picture ready to draw, plus a hook to free what loading it allocated. */
export interface LoadedImage {
  image: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

export interface PrepareOptions {
  maxBytes?: number;
  maxSide?: number;
  loadImage?: (file: File) => Promise<LoadedImage>;
}

/** Size with the longest side capped at `maxSide`, aspect ratio kept. */
export function attachSize(width: number, height: number, maxSide = MAX_OUTPUT_SIDE): { width: number; height: number } {
  const longest = Math.max(width, height);
  const scale = longest > maxSide ? maxSide / longest : 1;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Encode at each quality in turn and return the first result under `maxBytes`.
 * When none fits, the smallest (last) encoding is returned so the caller's own
 * size check can refuse it visibly.
 */
export async function encodeUnderLimit(
  encode: (quality: number) => Promise<Blob>,
  maxBytes: number,
  qualities: readonly number[] = ATTACH_QUALITIES,
): Promise<Blob> {
  let blob: Blob | null = null;
  for (const quality of qualities) {
    blob = await encode(quality);
    if (blob.size <= maxBytes) return blob;
  }
  if (!blob) throw new Error('No encoding quality to try');
  return blob;
}

/** Decode a file through an <img> (EXIF orientation applied, as on screen). */
async function loadWithImageElement(file: File): Promise<LoadedImage> {
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  return { image, width: image.naturalWidth, height: image.naturalHeight, release: () => URL.revokeObjectURL(url) };
}

function toJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob returned null'))), 'image/jpeg', quality);
  });
}

function jpegName(name: string): string {
  const dot = name.lastIndexOf('.');
  return `${dot > 0 ? name.slice(0, dot) : name || 'image'}.jpg`;
}

/**
 * The file to hand to the composer: `file` itself when it is already under the
 * limit, otherwise a downscaled JPEG (white behind any transparency).
 */
export async function prepareImageForAttach(file: File, options: PrepareOptions = {}): Promise<File> {
  const { maxBytes = MAX_IMAGE_BYTES, maxSide = MAX_OUTPUT_SIDE, loadImage = loadWithImageElement } = options;
  if (file.size <= maxBytes) return file;
  const loaded = await loadImage(file);
  try {
    const size = attachSize(loaded.width, loaded.height, maxSide);
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size.width, size.height);
    ctx.drawImage(loaded.image, 0, 0, size.width, size.height);
    const blob = await encodeUnderLimit((quality) => toJpegBlob(canvas, quality), maxBytes);
    return new File([blob], jpegName(file.name), { type: 'image/jpeg' });
  } finally {
    loaded.release();
  }
}
