/**
 * RUNNER: vitest — geometry of the chat crop modal's free aspect.
 */
import { describe, expect, it } from 'vitest';

import { MIN_FREE_SIDE, clampCropSize, freeCropLimit, resizeFreeCrop, rotatedSize } from './freeCrop';

const LIMIT = { width: 240, height: 100 };

describe('freeCrop', () => {
  it('swaps the sides of a quarter-turned image', () => {
    const turned = rotatedSize({ width: 240, height: 100 }, 90);
    expect(turned.width).toBeCloseTo(100);
    expect(turned.height).toBeCloseTo(240);
  });

  it('limits the area to the displayed image and the stage', () => {
    expect(freeCropLimit({ width: 240, height: 100 }, 0, { width: 300, height: 200 })).toEqual(LIMIT);
    const turned = freeCropLimit({ width: 240, height: 100 }, 90, { width: 300, height: 200 });
    expect(turned.width).toBeCloseTo(100);
    expect(turned.height).toBe(200);
  });

  it('changes only the dragged dimension from an edge handle, twice the drag', () => {
    const start = { width: 200, height: 80 };
    expect(resizeFreeCrop(start, 'e', -10, 25, LIMIT)).toEqual({ width: 180, height: 80 });
    expect(resizeFreeCrop(start, 'w', -10, 25, LIMIT)).toEqual({ width: 220, height: 80 });
    expect(resizeFreeCrop(start, 'n', 30, 5, LIMIT)).toEqual({ width: 200, height: 70 });
    expect(resizeFreeCrop(start, 's', 30, 5, LIMIT)).toEqual({ width: 200, height: 90 });
  });

  it('changes both dimensions from a corner handle', () => {
    expect(resizeFreeCrop({ width: 200, height: 80 }, 'nw', 10, 10, LIMIT)).toEqual({ width: 180, height: 60 });
    expect(resizeFreeCrop({ width: 100, height: 50 }, 'se', 10, 10, LIMIT)).toEqual({ width: 120, height: 70 });
  });

  it('clamps between the minimum side and the limit', () => {
    expect(clampCropSize({ width: 1, height: 999 }, LIMIT)).toEqual({ width: MIN_FREE_SIDE, height: 100 });
    expect(resizeFreeCrop({ width: 200, height: 80 }, 'sw', -500, 500, LIMIT)).toEqual(LIMIT);
  });
});
