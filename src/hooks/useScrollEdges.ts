import { useEffect, useState } from 'react';
import type { RefObject } from 'react';

export type ScrollEdges = {
  /** Content is hidden past the inline-start edge (the row was scrolled). */
  start: boolean;
  /** Content is hidden past the inline-end edge (more controls to reveal). */
  end: boolean;
};

/** Below this many CSS px a remainder is rounding, not hidden content. */
const EDGE_EPSILON = 1;

/**
 * Reads which inline edges of a horizontal scroller hide content.
 * RTL scrollers report scrollLeft from 0 toward negative and LTR toward
 * positive, so the absolute offset from the start edge works for both.
 */
export function readScrollEdges(el: HTMLElement): ScrollEdges {
  const hidden = el.scrollWidth - el.clientWidth;
  if (hidden <= EDGE_EPSILON) return { start: false, end: false };
  const offset = Math.abs(el.scrollLeft);
  return { start: offset > EDGE_EPSILON, end: offset < hidden - EDGE_EPSILON };
}

const sameEdges = (a: ScrollEdges, b: ScrollEdges) => a.start === b.start && a.end === b.end;

/**
 * Tracks the hidden inline edges of the element in `ref` across scrolling,
 * resizing of the row or its children, and children being added or removed.
 */
export function useScrollEdges(ref: RefObject<HTMLElement | null>): ScrollEdges {
  const [edges, setEdges] = useState<ScrollEdges>({ start: false, end: false });

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const update = () => {
      const next = readScrollEdges(el);
      setEdges((prev) => (sameEdges(prev, next) ? prev : next));
    };
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    const observeChildren = () => {
      if (!resize) return;
      resize.disconnect();
      resize.observe(el);
      for (const child of el.children) resize.observe(child);
    };
    const mutation = typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver(() => { observeChildren(); update(); });

    observeChildren();
    mutation?.observe(el, { childList: true });
    el.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    update();
    return () => {
      resize?.disconnect();
      mutation?.disconnect();
      el.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [ref]);

  return edges;
}
