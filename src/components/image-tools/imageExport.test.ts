/**
 * RUNNER: vitest — cropping re-encodes the natural-pixel region on a canvas,
 * and downloaded blobs free their temporary URL after the download starts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cropImageToBlob, downloadBlob } from './imageExport';

const NATURAL = { x: 10, y: 20, width: 300, height: 150 };

const mockCanvas = (blob: Blob | null, context: unknown = { drawImage: vi.fn() }) => {
  const toBlob = vi.fn((cb: (b: Blob | null) => void) => cb(blob));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(toBlob as never);
  return { context: context as { drawImage: ReturnType<typeof vi.fn> }, toBlob };
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('cropImageToBlob', () => {
  it('draws the natural region at full size and encodes JPEG with quality', async () => {
    const out = new Blob(['c'], { type: 'image/jpeg' });
    const { context, toBlob } = mockCanvas(out);
    const image = document.createElement('img');
    await expect(cropImageToBlob(image, NATURAL, 'image/jpeg')).resolves.toBe(out);
    expect(context.drawImage).toHaveBeenCalledWith(image, 10, 20, 300, 150, 0, 0, 300, 150);
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.95);
  });

  it('passes no quality for lossless formats', async () => {
    const { toBlob } = mockCanvas(new Blob(['c']));
    await cropImageToBlob(document.createElement('img'), NATURAL, 'image/png');
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png', undefined);
  });

  it('rejects when encoding yields no blob', async () => {
    mockCanvas(null);
    await expect(cropImageToBlob(document.createElement('img'), NATURAL, 'image/png'))
      .rejects.toThrow('Image encoding failed');
  });

  it('rejects when the canvas has no 2D context', async () => {
    mockCanvas(new Blob(['c']), null);
    await expect(cropImageToBlob(document.createElement('img'), NATURAL, 'image/png'))
      .rejects.toThrow('Canvas 2D context unavailable');
  });
});

describe('downloadBlob', () => {
  let clicked: HTMLAnchorElement[];
  beforeEach(() => {
    clicked = [];
    vi.useFakeTimers();
    URL.createObjectURL = vi.fn(() => 'blob:crop');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
  });

  it('clicks a hidden link with the file name and revokes the URL after ~1s', () => {
    downloadBlob(new Blob(['c']), 'photo-cropped.png');
    expect(clicked).toHaveLength(1);
    expect(clicked[0].getAttribute('download')).toBe('photo-cropped.png');
    expect(clicked[0].getAttribute('href')).toBe('blob:crop');
    expect(clicked[0].isConnected).toBe(false);
    vi.advanceTimersByTime(999);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:crop');
  });
});
