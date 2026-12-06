import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_IMAGE_BYTES } from '../context/ComposerAttachContext';

import { attachSize, encodeUnderLimit, prepareImageForAttach } from './attachImageEncode';

/** Encoded size model: JPEG bytes grow with pixels and quality, PNG is far larger. */
function modelledBytes(width: number, height: number, type: string | undefined, quality: number | undefined) {
  if (type === 'image/jpeg') return Math.round(width * height * (quality ?? 0.92) * 2);
  return width * height * 3;
}

let canvases: HTMLCanvasElement[] = [];

beforeEach(() => {
  canvases = [];
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const element = createElement(tag);
    if (tag === 'canvas') canvases.push(element as HTMLCanvasElement);
    return element;
  }) as typeof document.createElement);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
    fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn(),
  }) as unknown as CanvasRenderingContext2D);
  HTMLCanvasElement.prototype.toBlob = function toBlob(callback: BlobCallback, type?: string, quality?: number) {
    callback(new Blob([new Uint8Array(modelledBytes(this.width, this.height, type, quality))], { type }));
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('attachImageEncode', () => {
  it('caps the longest side at 2048 and keeps the aspect ratio', () => {
    expect(attachSize(4000, 3000)).toEqual({ width: 2048, height: 1536 });
    expect(attachSize(3000, 4000)).toEqual({ width: 1536, height: 2048 });
    expect(attachSize(800, 600)).toEqual({ width: 800, height: 600 });
  });

  it('steps quality down until the encoding fits under the limit', async () => {
    const tried: number[] = [];
    const blob = await encodeUnderLimit(async (quality) => {
      tried.push(quality);
      return new Blob([new Uint8Array(quality > 0.75 ? 200 : 50)]);
    }, 100);
    expect(blob.size).toBe(50);
    expect(tried).toEqual([0.9, 0.8, 0.7]);
  });

  it('returns the smallest encoding when nothing fits, so the caller can refuse it', async () => {
    const blob = await encodeUnderLimit(async (quality) => new Blob([new Uint8Array(Math.round(quality * 1000))]), 10);
    expect(blob.size).toBe(400);
  });

  it('leaves an edit already under the limit untouched (PNG stays PNG)', async () => {
    const small = new File([new Uint8Array(1000)], 'shot-cropped.png', { type: 'image/png' });
    await expect(prepareImageForAttach(small)).resolves.toBe(small);
  });

  it('shrinks a 12MP full-resolution PNG drawing to a JPEG under the composer limit', async () => {
    const drawing = new File([new Uint8Array(MAX_IMAGE_BYTES + 1)], 'IMG_0001-annotated.png', { type: 'image/png' });
    const loadImage = vi.fn(async () => ({ image: {} as CanvasImageSource, width: 4000, height: 3000, release: vi.fn() }));

    const attached = await prepareImageForAttach(drawing, { loadImage });

    expect(attached.type).toBe('image/jpeg');
    expect(attached.name).toBe('IMG_0001-annotated.jpg');
    expect(attached.size).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    const output = canvases.at(-1)!;
    expect([output.width, output.height]).toEqual([2048, 1536]);
    expect((await loadImage.mock.results[0].value).release).toHaveBeenCalled();
  });
});
