import { useLayoutEffect, useState, type RefObject } from 'react';

import { measureOffsets, sameOffsets, type StickyOffsets } from './sheetGeometry';

/**
 * Sticky offsets for frozen rows/columns: the declared-size estimate first,
 * then the rendered sizes, re-measured whenever the table resizes (fonts
 * loading, wrapped text, "show more"). Falls back to the estimate when the
 * environment has no layout.
 */
export function useStickyOffsets(tableRef: RefObject<HTMLTableElement | null>, estimate: StickyOffsets): StickyOffsets {
  const [measured, setMeasured] = useState<StickyOffsets | null>(null);
  useLayoutEffect(() => {
    const table = tableRef.current;
    if (!table) return undefined;
    const measure = () => {
      const next = measureOffsets(table);
      setMeasured((current) => (next && !(current && sameOffsets(current, next)) ? next : current));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(table);
    return () => observer.disconnect();
  }, [tableRef, estimate]);
  return measured ?? estimate;
}
