import { useCallback, useRef } from 'react';

import {
  moveRect, rectFromPoints, resizeRect,
  type CropAspect, type CropHandle, type CropPoint, type CropRect,
} from './cropMath';
import type { ImageBox } from './useCropSelection';

type DragState =
  | { mode: 'draw'; anchor: CropPoint }
  | { mode: 'move'; origin: CropPoint; start: CropRect }
  | { mode: 'resize'; handle: CropHandle; origin: CropPoint; start: CropRect };

type CropOverlayProps = {
  box: ImageBox;
  rect: CropRect;
  aspect: CropAspect;
  onChange: (rect: CropRect) => void;
  label: string;
  selectionRef: React.RefObject<HTMLDivElement>;
};

// Handle placement as fractions of the selection (inline = x, block = y).
const HANDLES: Array<{ id: CropHandle; x: number; y: number; cursor: string }> = [
  { id: 'nw', x: 0, y: 0, cursor: 'nwse-resize' },
  { id: 'n', x: 0.5, y: 0, cursor: 'ns-resize' },
  { id: 'ne', x: 1, y: 0, cursor: 'nesw-resize' },
  { id: 'e', x: 1, y: 0.5, cursor: 'ew-resize' },
  { id: 'se', x: 1, y: 1, cursor: 'nwse-resize' },
  { id: 's', x: 0.5, y: 1, cursor: 'ns-resize' },
  { id: 'sw', x: 0, y: 1, cursor: 'nesw-resize' },
  { id: 'w', x: 0, y: 0.5, cursor: 'ew-resize' },
];
const KEY_STEP = 0.02;
const THIRD = `${100 / 3}%`;
const THIRDS_X = { insetInlineStart: THIRD, insetInlineEnd: THIRD };
const THIRDS_Y = { insetBlockStart: THIRD, insetBlockEnd: THIRD };
// Capture keeps the drag alive when the pointer leaves the image; a pointer the
// browser no longer tracks makes it throw, which must not abort the drag.
const setCapture = (el: HTMLElement | null, pointerId: number, on: boolean) => {
  try {
    if (on) el?.setPointerCapture?.(pointerId);
    else el?.releasePointerCapture?.(pointerId);
  } catch {
    // Uncapturable pointer: the drag still works while it stays over the image.
  }
};
const ARROWS: Record<string, CropPoint> = {
  ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 }, ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
};

/**
 * Selection layer drawn exactly over the displayed image. Pointer events cover
 * mouse, pen and touch: drag on the image draws a new selection, drag inside
 * moves it, handles resize it. Keyboard: arrows move, Shift+arrows resize.
 * The layer is `dir="ltr"` because image pixels have no reading direction.
 */
export default function CropOverlay({ box, rect, aspect, onChange, label, selectionRef }: CropOverlayProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);

  const pointOf = (event: React.PointerEvent): CropPoint => {
    const bounds = layerRef.current?.getBoundingClientRect();
    return { x: event.clientX - (bounds?.left ?? 0), y: event.clientY - (bounds?.top ?? 0) };
  };

  const begin = (event: React.PointerEvent, state: DragState) => {
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = state;
    setCapture(layerRef.current, event.pointerId, true);
  };

  const handleMove = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const point = pointOf(event);
    if (drag.mode === 'draw') {
      onChange(rectFromPoints(drag.anchor, point, box, aspect));
      return;
    }
    const dx = point.x - drag.origin.x;
    const dy = point.y - drag.origin.y;
    onChange(drag.mode === 'move'
      ? moveRect(drag.start, dx, dy, box)
      : resizeRect(drag.start, drag.handle, dx, dy, box, aspect));
  };

  const end = (event: React.PointerEvent) => {
    dragRef.current = null;
    setCapture(layerRef.current, event.pointerId, false);
  };

  const handleKeyDown = useCallback((event: React.KeyboardEvent) => {
    const arrow = ARROWS[event.key];
    if (!arrow) return;
    event.preventDefault();
    const dx = arrow.x * box.width * KEY_STEP;
    const dy = arrow.y * box.height * KEY_STEP;
    onChange(event.shiftKey ? resizeRect(rect, 'se', dx, dy, box, aspect) : moveRect(rect, dx, dy, box));
  }, [aspect, box, onChange, rect]);

  return (
    <div
      ref={layerRef}
      dir="ltr"
      className="absolute cursor-crosshair touch-none select-none overflow-hidden"
      style={{ insetInlineStart: box.left, insetBlockStart: box.top, width: box.width, height: box.height }}
      onPointerDown={(event) => begin(event, { mode: 'draw', anchor: pointOf(event) })}
      onPointerMove={handleMove}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <div
        ref={selectionRef}
        role="group"
        tabIndex={0}
        aria-label={label}
        onKeyDown={handleKeyDown}
        onPointerDown={(event) => begin(event, { mode: 'move', origin: pointOf(event), start: rect })}
        className="absolute cursor-move shadow-[0_0_0_9999px_rgb(0_0_0/0.55)] outline outline-1 outline-white/90 focus-visible:outline-2 focus-visible:outline-ring"
        style={{ insetInlineStart: rect.x, insetBlockStart: rect.y, width: rect.width, height: rect.height }}
      >
        {/* Rule-of-thirds guides. */}
        <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 border-x border-white/35" style={THIRDS_X} />
        <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 border-y border-white/35" style={THIRDS_Y} />
        {HANDLES.map((handle) => (
          <span
            key={handle.id}
            aria-hidden="true"
            data-handle={handle.id}
            onPointerDown={(event) => begin(event, {
              mode: 'resize', handle: handle.id, origin: pointOf(event), start: rect,
            })}
            className="absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-sm border border-black/40 bg-white shadow before:absolute before:-inset-2.5 before:content-['']"
            style={{ insetInlineStart: `${handle.x * 100}%`, insetBlockStart: `${handle.y * 100}%`, cursor: handle.cursor }}
          />
        ))}
      </div>
    </div>
  );
}
