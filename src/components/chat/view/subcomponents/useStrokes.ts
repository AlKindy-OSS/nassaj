import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';

import { displayScale, renderStrokes, toCanvasPoint, traceStrokeTail } from '../../utils/imageStrokes';
import type { Stroke } from '../../utils/imageStrokes';

export interface PenSettings {
  color: string;
  /** On-screen width in CSS pixels; scaled to canvas pixels per stroke. */
  width: number;
}

/**
 * Freehand strokes on `canvasRef`: committed strokes live in state (undo =
 * drop the last one and re-render), the stroke in progress in a ref. Only the
 * first pointer draws, so a second finger never scribbles.
 */
export function useStrokes(canvasRef: RefObject<HTMLCanvasElement>, pen: PenSettings) {
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const current = useRef<{ pointerId: number; stroke: Stroke } | null>(null);

  useEffect(() => {
    if (canvasRef.current) renderStrokes(canvasRef.current, strokes);
  }, [canvasRef, strokes]);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || current.current || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    canvas.setPointerCapture?.(event.pointerId);
    const width = pen.width * displayScale(canvas);
    const point = toCanvasPoint(canvas, event.clientX, event.clientY);
    current.current = { pointerId: event.pointerId, stroke: { color: pen.color, width, points: [point] } };
    renderStrokes(canvas, [...strokes, current.current.stroke]);
  }, [canvasRef, pen, strokes]);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const active = current.current;
    if (!canvas || !active || active.pointerId !== event.pointerId) return;
    active.stroke.points.push(toCanvasPoint(canvas, event.clientX, event.clientY));
    const ctx = canvas.getContext('2d');
    if (ctx) traceStrokeTail(ctx, active.stroke);
  }, [canvasRef]);

  const onPointerEnd = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    const active = current.current;
    if (!active || active.pointerId !== event.pointerId) return;
    current.current = null;
    setStrokes((previous) => [...previous, active.stroke]);
  }, []);

  const undo = useCallback(() => setStrokes((previous) => previous.slice(0, -1)), []);
  const clear = useCallback(() => setStrokes([]), []);

  const handlers = { onPointerDown, onPointerMove, onPointerUp: onPointerEnd, onPointerCancel: onPointerEnd };
  return { strokes, handlers, undo, clear };
}
