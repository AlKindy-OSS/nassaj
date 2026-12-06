import { describe, expect, it, vi } from 'vitest';

import {
  MAX_CANVAS_PIXELS, canvasSizeFor, editedFileName, sourceFileName, traceStroke, traceStrokeTail,
} from './imageStrokes';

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

  it('strips control and bidi-override characters and caps the stem length', () => {
    expect(editedFileName('a\u202Eb\u0007c.png', 'annotated')).toBe('abc-annotated.png');
    const stem = editedFileName(`${'x'.repeat(300)}.png`, 'annotated').replace(/-annotated\.png$/, '');
    expect(stem.length).toBeLessThanOrEqual(80);
  });

  it('extends a stroke in progress by its newest curve segment only', () => {
    const ctx = fakeCtx();
    const points = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 10 }, { x: 30, y: 10 }];
    // Starts where traceStroke's previous curve ended (the p1–p2 midpoint).
    traceStrokeTail(ctx as unknown as CanvasRenderingContext2D, { color: '#fff', width: 6, points });
    expect(ctx.moveTo).toHaveBeenCalledWith(15, 5);
    expect(ctx.quadraticCurveTo).toHaveBeenCalledTimes(1);
    expect(ctx.quadraticCurveTo).toHaveBeenCalledWith(20, 10, 25, 10);
    expect(ctx.stroke).toHaveBeenCalledTimes(1);

    const third = fakeCtx();
    traceStrokeTail(third as unknown as CanvasRenderingContext2D, { color: '#fff', width: 6, points: points.slice(0, 3) });
    expect(third.moveTo).toHaveBeenCalledWith(0, 0);
    expect(third.quadraticCurveTo).toHaveBeenCalledWith(10, 0, 15, 5);

    const second = fakeCtx();
    traceStrokeTail(second as unknown as CanvasRenderingContext2D, { color: '#fff', width: 6, points: points.slice(0, 2) });
    expect(second.moveTo).toHaveBeenCalledWith(0, 0);
    expect(second.lineTo).toHaveBeenCalledWith(5, 0);
  });
});
