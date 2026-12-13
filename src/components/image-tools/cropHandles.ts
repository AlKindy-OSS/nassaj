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
