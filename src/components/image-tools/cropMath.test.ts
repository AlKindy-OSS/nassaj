/**
 * RUNNER: vitest — crop geometry: display ↔ natural coordinates, clamping,
 * aspect presets, and the export format/file name rules.
 */
import { describe, expect, it } from 'vitest';

import {
  cropOutputMime,
  croppedFileName,
  initialCropRect,
  moveRect,
  rectFromPoints,
  resizeRect,
  toNaturalRect,
} from './cropMath';

const bounds = { width: 400, height: 300 };

describe('toNaturalRect', () => {
  it('scales a display selection to natural pixels', () => {
    expect(toNaturalRect(
      { x: 100, y: 50, width: 200, height: 100 }, bounds, { width: 4000, height: 3000 },
    )).toEqual({ x: 1000, y: 500, width: 2000, height: 1000 });
  });

  it('rounds and clamps to the natural image and never returns an empty rect', () => {
    expect(toNaturalRect(
      { x: 399.9, y: 299.9, width: 5, height: 5 }, bounds, { width: 800, height: 600 },
    )).toEqual({ x: 799, y: 599, width: 1, height: 1 });
    expect(toNaturalRect(
      { x: 0.2, y: 0.2, width: 133.4, height: 99.9 }, bounds, { width: 1200, height: 900 },
    )).toEqual({ x: 1, y: 1, width: 400, height: 300 });
  });
});

describe('toNaturalRect uniform scale', () => {
  it('keeps a square square when the display size was rounded (403×756 of 1280×2400)', () => {
    for (const x of [10, 10.4, 37.7, 52.2]) {
      const r = toNaturalRect({ x, y: x + 3.3, width: 300.2, height: 300.2 }, { width: 403, height: 756 }, { width: 1280, height: 2400 });
      expect(r.width).toBe(r.height);
    }
  });

  it('still reaches the far edges when the selection touches them', () => {
    expect(toNaturalRect({ x: 0, y: 0, width: 403, height: 756 }, { width: 403, height: 756 }, { width: 1280, height: 2400 }))
      .toEqual({ x: 0, y: 0, width: 1280, height: 2400 });
  });
});

describe('rectFromPoints', () => {
  it('builds a rect from a drag in any direction, clamped to the image', () => {
    expect(rectFromPoints({ x: 300, y: 200 }, { x: 100, y: 50 }, bounds, null))
      .toEqual({ x: 100, y: 50, width: 200, height: 150 });
    expect(rectFromPoints({ x: 350, y: 250 }, { x: 900, y: 900 }, bounds, null))
      .toEqual({ x: 350, y: 250, width: 50, height: 50 });
  });

  it('follows the aspect preset from the anchor', () => {
    const r = rectFromPoints({ x: 0, y: 0 }, { x: 160, y: 10 }, bounds, 16 / 9);
    expect(r.width).toBeCloseTo(160);
    expect(r.height).toBeCloseTo(90);
  });
});

describe('moveRect / resizeRect', () => {
  const start = { x: 100, y: 100, width: 100, height: 100 };

  it('moves inside the bounds only', () => {
    expect(moveRect(start, 1000, -1000, bounds)).toEqual({ x: 300, y: 0, width: 100, height: 100 });
  });

  it('resizes from a corner and an edge', () => {
    expect(resizeRect(start, 'se', 50, 20, bounds, null)).toEqual({ x: 100, y: 100, width: 150, height: 120 });
    expect(resizeRect(start, 'w', -50, 999, bounds, null)).toEqual({ x: 50, y: 100, width: 150, height: 100 });
    expect(resizeRect(start, 'n', 0, 500, bounds, null).height).toBeGreaterThanOrEqual(1);
  });

  it('keeps the aspect ratio while resizing and stays inside the image', () => {
    const r = resizeRect(start, 'se', 400, 0, bounds, 1);
    expect(r.width).toBeCloseTo(r.height);
    expect(r.x + r.width).toBeLessThanOrEqual(400);
    expect(r.y + r.height).toBeLessThanOrEqual(300);
  });
});

describe('initialCropRect', () => {
  it('centres a selection that fits the preset', () => {
    const r = initialCropRect(bounds, 1);
    expect(r.width).toBeCloseTo(r.height);
    expect(r.x + r.width / 2).toBeCloseTo(200);
    expect(r.y + r.height / 2).toBeCloseTo(150);
  });
});

describe('export rules', () => {
  it('keeps png/jpeg/webp, maps other raster formats to png, and skips svg/gif/ico', () => {
    expect(cropOutputMime('a.png')).toBe('image/png');
    expect(cropOutputMime('a.JPG')).toBe('image/jpeg');
    expect(cropOutputMime('a.webp')).toBe('image/webp');
    expect(cropOutputMime('a.bmp')).toBe('image/png');
    expect(cropOutputMime('a.svg')).toBeNull();
    expect(cropOutputMime('a.gif')).toBeNull();
    expect(cropOutputMime('a.ico')).toBeNull();
  });

  it('names the cropped file after the original', () => {
    expect(croppedFileName('photo.jpg', 'image/jpeg')).toBe('photo-cropped.jpg');
    expect(croppedFileName('my.shot.webp', 'image/webp')).toBe('my.shot-cropped.webp');
    expect(croppedFileName('scan.bmp', 'image/png')).toBe('scan-cropped.png');
  });
});
