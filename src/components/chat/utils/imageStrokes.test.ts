import { describe, expect, it, vi } from 'vitest';

import { MAX_CANVAS_PIXELS, canvasSizeFor, editedFileName, sourceFileName, traceStroke } from './imageStrokes';

function fakeCtx() {
  return {
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), quadraticCurveTo: vi.fn(), stroke: vi.fn(),
    strokeStyle: '', lineWidth: 0, lineCap: '', lineJoin: '',
  };
}

describe('imageStrokes', () => {
  it('keeps natural size under the pixel cap and scales down above it', () => {
    expect(canvasSizeFor(1170, 2532)).toEqual({ width: 1170, height: 2532 });
    const big = canvasSizeFor(8000, 8000);
    expect(big.width * big.height).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
    expect(big.width).toBe(big.height);
  });

  it('smooths through midpoints and ends on the last sample', () => {
    const ctx = fakeCtx();
    traceStroke(ctx as unknown as CanvasRenderingContext2D, {
      color: '#ef4444', width: 6, points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 10 }],
    });
    expect(ctx.moveTo).toHaveBeenCalledWith(0, 0);
    expect(ctx.quadraticCurveTo).toHaveBeenCalledWith(10, 0, 15, 5);
    expect(ctx.lineTo).toHaveBeenLastCalledWith(20, 10);
    expect(ctx.strokeStyle).toBe('#ef4444');
    expect(ctx.lineCap).toBe('round');
  });

  it('draws a single tap as a visible dot', () => {
    const ctx = fakeCtx();
    traceStroke(ctx as unknown as CanvasRenderingContext2D, { color: '#fff', width: 6, points: [{ x: 5, y: 5 }] });
    expect(ctx.lineTo).toHaveBeenCalledTimes(1);
    expect(ctx.stroke).toHaveBeenCalledTimes(1);
  });

  it('names edited files as PNG from the original stem', () => {
    expect(editedFileName('shot.jpg', 'annotated')).toBe('shot-annotated.png');
    expect(editedFileName('لقطة الشاشة', 'annotated')).toBe('image-annotated.png');
    expect(editedFileName(undefined, 'annotated')).toBe('image-annotated.png');
    expect(sourceFileName('a/b.webp')).toBe('a_b.png');
  });
});
