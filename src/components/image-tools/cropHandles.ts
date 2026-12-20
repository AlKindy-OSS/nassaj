// Shared by the crop selection overlays (file viewers and the chat crop modal).

import type { CropHandle } from './cropMath';

// Handle placement as fractions of the selection (inline = x, block = y).
export const HANDLES: Array<{ id: CropHandle; x: number; y: number; cursor: string }> = [
  { id: 'nw', x: 0, y: 0, cursor: 'nwse-resize' },
  { id: 'n', x: 0.5, y: 0, cursor: 'ns-resize' },
  { id: 'ne', x: 1, y: 0, cursor: 'nesw-resize' },
  { id: 'e', x: 1, y: 0.5, cursor: 'ew-resize' },
  { id: 'se', x: 1, y: 1, cursor: 'nwse-resize' },
  { id: 's', x: 0.5, y: 1, cursor: 'ns-resize' },
  { id: 'sw', x: 0, y: 1, cursor: 'nesw-resize' },
  { id: 'w', x: 0, y: 0.5, cursor: 'ew-resize' },
];

// Each corner gets half a target on either adjoining edge. On small
// selections shrink the targets together so the centre still accepts drags.
const corner = 'min(2rem, 50%)';
const edge = `calc(100% - ${corner})`;

/** Keep grips centred while covering the entire border with resize targets. */
export const handleStyle = ({ x, y, cursor }: typeof HANDLES[number]) => ({
  insetInlineStart: `${x * 100}%`,
  insetBlockStart: `${y * 100}%`,
  width: x === 0.5 ? edge : corner,
  height: y === 0.5 ? edge : corner,
  cursor,
});

export const HANDLE_CLASS = 'pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center before:pointer-events-none before:h-3 before:w-3 before:flex-none before:rounded-sm before:border before:border-black/40 before:bg-white before:shadow';

// Capture keeps the drag alive when the pointer leaves the image; a pointer the
// browser no longer tracks makes it throw, which must not abort the drag.
export const setCapture = (el: HTMLElement | null, pointerId: number, on: boolean) => {
  try {
    if (on) el?.setPointerCapture?.(pointerId);
    else el?.releasePointerCapture?.(pointerId);
  } catch {
    // Uncapturable pointer: the drag still works while it stays over the image.
  }
};
