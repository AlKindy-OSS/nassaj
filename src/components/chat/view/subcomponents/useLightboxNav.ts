import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject, TouchEvent } from 'react';

import { isSameWidth } from './lightboxZoomMath';
import { sideForSwipe, stepForSide, steppedIndex } from './lightboxNav';
import type { GalleryDir, Step, VisualSide } from './lightboxNav';
import type { EditPhase } from './useImageEditSession';
import type { ZoomView } from './useLightboxZoom';

/** T-2170 — the gallery the open picture belongs to. */
export interface LightboxNav {
  /** Position of the open picture, 0-based. */
  index: number;
  total: number;
  /** The gallery's own direction: decides which visual side is "next". */
  dir: GalleryDir;
  caption?: string;
  /** Asked to move one picture forward (+1) or back (-1); never called past an end. */
  onStep: (step: Step) => void;
}

/**
 * Stepping through a gallery from keys, buttons and swipes. Inactive (every
 * call a no-op) without a gallery of two or more, while an edit step is open,
 * and — for swipes — while the picture is zoomed past fit, where a drag pans.
 */
export function useLightboxNav(
  nav: LightboxNav | undefined,
  editKindRef: MutableRefObject<EditPhase['kind']>,
  view: ZoomView,
) {
  const navRef = useRef(nav);
  useEffect(() => {
    navRef.current = nav;
  }, [nav]);

  const stepBy = useCallback((step: Step): boolean => {
    const current = navRef.current;
    const kind = editKindRef.current;
    if (!current || current.total < 2 || (kind !== 'idle' && kind !== 'error')) return false;
    if (steppedIndex(current.index, step, current.total) === null) return false;
    current.onStep(step);
    return true;
  }, [editKindRef]);

  const navigate = useCallback((side: VisualSide): boolean => {
    const current = navRef.current;
    return current ? stepBy(stepForSide(side, current.dir)) : false;
  }, [stepBy]);

  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const zoomed = view.ready && !isSameWidth(view.width, view.fit);
  const onTouchStart = useCallback((event: TouchEvent) => {
    const touch = event.touches.length === 1 ? event.touches[0] : null;
    touchStart.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
  }, []);
  const onTouchEnd = useCallback((event: TouchEvent) => {
    const start = touchStart.current;
    const touch = event.changedTouches[0];
    touchStart.current = null;
    if (!start || !touch || zoomed) return;
    const side = sideForSwipe(touch.clientX - start.x, touch.clientY - start.y);
    if (side) navigate(side);
  }, [navigate, zoomed]);

  return { stepBy, navigate, touchHandlers: { onTouchStart, onTouchEnd } };
}
