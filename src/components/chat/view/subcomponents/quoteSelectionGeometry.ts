/**
 * T-2201 — where a quotable selection is, and where its toolbar goes.
 *
 * design-ok: the coordinates here are physical on purpose (as in
 * anchoredPopover.ts): the toolbar is a `position: fixed` element in a portal,
 * placed against viewport rects, not inside text flow. Direction is handled
 * explicitly through `isRtl`, which picks the edge the toolbar aligns to.
 */

/** Gap kept between the toolbar and the window edge. */
const VIEWPORT_PADDING_PX = 8;
/** Gap between a mouse/keyboard selection and its toolbar. */
const GAP_PX = 8;
/** Under a touch selection: clears the selection handles hanging below the last line. */
const TOUCH_GAP_BELOW_PX = 32;
/** Above a touch selection: clears the phone's own Copy / Select all bar. */
const TOUCH_GAP_ABOVE_PX = 64;

/** The highlight on screen, which the toolbar is placed against. */
export type SelectionAnchor = {
  /** First highlighted line: a mouse selection's toolbar sits above its start edge. */
  firstLineTop: number;
  firstLineStart: number;
  /** Whole highlight: a touch selection's toolbar is centred under it. */
  boxTop: number;
  boxBottom: number;
  boxCenter: number;
  /** Visible part of the transcript, which the toolbar stays within vertically. */
  limitTop: number;
  limitBottom: number;
  byTouch: boolean;
  /** Direction of the text where the selection starts. */
  isRtl: boolean;
};

export type QuotableSelection = { text: string; range: Range };

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

/**
 * The selected text when it can be quoted: it starts inside a chat message
 * (assistant or user) of this transcript, not inside an editable field.
 */
export function readQuotableSelection(container: HTMLElement): QuotableSelection | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;

  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  if (!start?.closest('.chat-message') || start.closest(EDITABLE)) return null;

  const text = selection.toString().trim();
  return text ? { text, range } : null;
}

/** Where a selection is on screen, or null when it is scrolled out of the transcript or not laid out. */
export function readSelectionAnchor(range: Range, container: HTMLElement, byTouch: boolean): SelectionAnchor | null {
  const box = range.getBoundingClientRect();
  const limits = container.getBoundingClientRect();
  if ((box.width <= 0 && box.height <= 0) || box.bottom < limits.top || box.top > limits.bottom) return null;

  const startNode = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const isRtl = startNode ? window.getComputedStyle(startNode).direction === 'rtl' : false;
  const firstLine = Array.from(range.getClientRects()).find((r) => r.width > 0 && r.height > 0) ?? box;
  return {
    firstLineTop: firstLine.top,
    firstLineStart: isRtl ? firstLine.right : firstLine.left,
    boxTop: box.top,
    boxBottom: box.bottom,
    boxCenter: (box.left + box.right) / 2,
    limitTop: limits.top,
    limitBottom: limits.bottom,
    byTouch,
    isRtl,
  };
}

export const isSameAnchor = (a: SelectionAnchor, b: SelectionAnchor): boolean =>
  (Object.keys(a) as Array<keyof SelectionAnchor>).every((key) => a[key] === b[key]);

type Size = { width: number; height: number };

/**
 * Viewport position of the toolbar's top-left corner. Mouse: above the first
 * line, aligned to its start edge (the right edge in RTL). Touch: centred
 * under the highlight, clear of the system selection bar. Either flips side
 * when its own has no room, and the result is kept inside the window.
 */
export function placeQuoteToolbar(anchor: SelectionAnchor, size: Size, viewport: Size): { x: number; y: number } {
  const highest = Math.max(anchor.limitTop, VIEWPORT_PADDING_PX);
  const lowest = Math.min(anchor.limitBottom, viewport.height) - size.height - VIEWPORT_PADDING_PX;
  const above = anchor.firstLineTop - size.height - (anchor.byTouch ? TOUCH_GAP_ABOVE_PX : GAP_PX);
  const below = anchor.boxBottom + (anchor.byTouch ? TOUCH_GAP_BELOW_PX : GAP_PX);
  const fitsAbove = above >= highest;
  const goesBelow = anchor.byTouch ? below <= lowest || !fitsAbove : !fitsAbove;
  // A highlight filling the transcript leaves no room either side: sit at its lower edge.
  const y = goesBelow ? Math.min(below, lowest) : above;

  let x: number;
  if (anchor.byTouch) x = anchor.boxCenter - size.width / 2;
  else x = anchor.isRtl ? anchor.firstLineStart - size.width : anchor.firstLineStart;

  const maxX = viewport.width - size.width - VIEWPORT_PADDING_PX;
  return {
    x: Math.max(VIEWPORT_PADDING_PX, Math.min(x, maxX)),
    y: Math.max(VIEWPORT_PADDING_PX, y),
  };
}
