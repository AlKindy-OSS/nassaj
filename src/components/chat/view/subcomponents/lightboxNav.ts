/**
 * T-2170 — direction rules for stepping through a gallery in the lightbox.
 *
 * Everything starts from the *visual* side (what the user sees or presses)
 * and maps it to a logical step through the gallery's own direction: in an
 * RTL gallery the first picture sits on the right, so the right side is
 * "previous" and the left side is "next". LTR is the mirror image.
 */

export type VisualSide = 'left' | 'right';
export type GalleryDir = 'ltr' | 'rtl';
export type Step = 1 | -1;

/** Minimum horizontal travel for a swipe, and how much it must dominate vertical travel. */
const SWIPE_MIN_PX = 50;
const SWIPE_DOMINANCE = 1.5;

/** Logical step for a visual side: +1 is the next picture in reading order. */
export function stepForSide(side: VisualSide, dir: GalleryDir): Step {
  return (side === 'right') === (dir === 'ltr') ? 1 : -1;
}

/** ←/→ only. ↑/↓ stay free for panning a zoomed picture. */
export function sideForKey(key: string): VisualSide | null {
  if (key === 'ArrowLeft') return 'left';
  if (key === 'ArrowRight') return 'right';
  return null;
}

/**
 * A finger dragging left pulls in the picture on the right, as on any photo
 * viewer; a mostly vertical or short drag is not a swipe.
 */
export function sideForSwipe(dx: number, dy: number): VisualSide | null {
  if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) < Math.abs(dy) * SWIPE_DOMINANCE) return null;
  return dx < 0 ? 'right' : 'left';
}

/** Index after `step`, or null at either end: the set never wraps. */
export function steppedIndex(index: number, step: Step, total: number): number | null {
  const next = index + step;
  return next >= 0 && next < total ? next : null;
}

const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'radio', 'range', 'color', 'file', 'image', 'reset', 'submit']);

/** True while typing: arrow keys then belong to the caret, never to navigation. */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    return true;
  }
  return target instanceof HTMLInputElement && !NON_TEXT_INPUTS.has(target.type);
}

/**
 * The gallery's actual direction: the nearest declared `dir` (the message
 * container resolves its own once), else the computed style, else LTR.
 */
export function directionOf(element: Element | null): GalleryDir {
  const declared = element?.closest('[dir]')?.getAttribute('dir');
  if (declared === 'rtl' || declared === 'ltr') return declared;
  return element && getComputedStyle(element).direction === 'rtl' ? 'rtl' : 'ltr';
}
