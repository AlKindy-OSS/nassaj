/**
 * RUNNER: vitest — geometry of the chat crop modal's free aspect.
 */
import { describe, expect, it } from 'vitest';

import { MIN_FREE_SIDE, clampFrame, freeCropLimit, resizeFreeCrop, rotatedSize } from './freeCrop';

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

  const start = { cx: 0, cy: 0, width: 200, height: 80 };

  it.each([
    ['e', 5, 0, 210, 80], ['w', 5, 0, 190, 80],
    ['n', 0, 5, 200, 70], ['s', 0, 5, 200, 90],
    ['nw', 5, 5, 190, 70], ['ne', 5, 5, 210, 70],
    ['sw', 5, 5, 190, 90], ['se', 5, 5, 210, 90],
  ] as const)('moves only the active sides of %s by the pointer delta', (handle, cx, cy, width, height) => {
    expect(resizeFreeCrop(start, handle, 10, 10, LIMIT)).toEqual({ cx, cy, width, height });
  });

  it('never moves the anchored corner when the pointer crosses it or leaves the image', () => {
    const narrow = resizeFreeCrop(start, 'nw', 999, 999, LIMIT);
    expect(narrow).toEqual({ width: MIN_FREE_SIDE, height: MIN_FREE_SIDE, cx: 88, cy: 28 });
    expect(resizeFreeCrop(narrow, 'nw', -999, -999, LIMIT)).toEqual({ cx: -10, cy: -5, width: 220, height: 90 });
  });

  it('stays inside a smaller stage, even on a very thin image', () => {
    expect(clampFrame({ ...start, cx: 100 }, { width: 220, height: 8 }))
      .toEqual({ cx: 10, cy: 0, width: 200, height: 8 });
  });

  it('keeps the original crop and handles aligned on narrow rotated images', () => {
    const thin = { ...start, width: 12 };
    expect(clampFrame(thin, LIMIT)).toEqual(thin);
  });

  it('cannot expand into blank space after panning the image', () => {
    const image = { width: 240, height: 100, cx: -20, cy: 10 };
    expect(resizeFreeCrop(start, 'ne', 20, -10, LIMIT, image)).toEqual(start);
  });
});
