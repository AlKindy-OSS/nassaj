// Pure crop geometry. All rects are in the coordinate space of the box they are
// clamped to (the displayed image while editing, natural pixels on export).

import { getPreviewMimeType } from '../code-editor/utils/previewableFile';

export type CropPoint = { x: number; y: number };
export type CropSize = { width: number; height: number };
export type CropRect = CropPoint & CropSize;
export type CropHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
/** Width ÷ height, or null for a free selection. */
export type CropAspect = number | null;

const MIN_SIZE = 1;
const INITIAL_FILL = 0.8;
// Display px within which a selection counts as touching the image's far edge.
const EDGE_SNAP = 0.5;

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

/** Largest width×height of `aspect` that fits in `limit`, never bigger than asked. */
const fitAspect = (width: number, height: number, aspect: number, limit: CropSize): CropSize => {
  let w = Math.max(width, height * aspect);
  let h = w / aspect;
  const scale = Math.min(1, limit.width / w, limit.height / h);
  w *= scale;
  h *= scale;
  return { width: w, height: h };
};

/** Shifts a rect back inside `bounds` and shrinks it only if it is larger. */
export const clampRect = (rect: CropRect, bounds: CropSize): CropRect => {
  const width = clamp(rect.width, MIN_SIZE, bounds.width);
  const height = clamp(rect.height, MIN_SIZE, bounds.height);
  return {
    x: clamp(rect.x, 0, bounds.width - width),
    y: clamp(rect.y, 0, bounds.height - height),
    width,
    height,
  };
};

/** Centred starting selection covering most of the image, honouring the aspect. */
export const initialCropRect = (bounds: CropSize, aspect: CropAspect): CropRect => {
  const limit = { width: bounds.width * INITIAL_FILL, height: bounds.height * INITIAL_FILL };
  const size = aspect
    ? fitAspect(0, limit.height, aspect, limit)
    : limit;
  return {
    x: (bounds.width - size.width) / 2,
    y: (bounds.height - size.height) / 2,
    width: size.width,
    height: size.height,
  };
};

/** Rect drawn by dragging from `anchor` to `pointer`, in any direction. */
export const rectFromPoints = (
  anchor: CropPoint, pointer: CropPoint, bounds: CropSize, aspect: CropAspect,
): CropRect => {
  const a = { x: clamp(anchor.x, 0, bounds.width), y: clamp(anchor.y, 0, bounds.height) };
  const dirX = pointer.x >= a.x ? 1 : -1;
  const dirY = pointer.y >= a.y ? 1 : -1;
  const room = {
    width: dirX > 0 ? bounds.width - a.x : a.x,
    height: dirY > 0 ? bounds.height - a.y : a.y,
  };
  let width = Math.min(Math.abs(pointer.x - a.x), room.width);
  let height = Math.min(Math.abs(pointer.y - a.y), room.height);
  if (aspect) ({ width, height } = fitAspect(width, 0, aspect, room));
  width = Math.max(width, MIN_SIZE);
  height = Math.max(height, MIN_SIZE);
  return clampRect({
    x: dirX > 0 ? a.x : a.x - width,
    y: dirY > 0 ? a.y : a.y - height,
    width,
    height,
  }, bounds);
};

export const moveRect = (start: CropRect, dx: number, dy: number, bounds: CropSize): CropRect =>
  clampRect({ ...start, x: start.x + dx, y: start.y + dy }, bounds);

/**
 * Resizes by dragging a handle. The opposite edge/corner stays fixed; with an
 * aspect the handle's corner follows the dominant axis.
 */
export const resizeRect = (
  start: CropRect, handle: CropHandle, dx: number, dy: number, bounds: CropSize, aspect: CropAspect,
): CropRect => {
  const left = start.x;
  const top = start.y;
  const right = start.x + start.width;
  const bottom = start.y + start.height;
  const movesW = handle.includes('w');
  const movesE = handle.includes('e');
  const movesN = handle.includes('n');
  const movesS = handle.includes('s');

  // Drag the active edges, then reduce to an anchored rect.
  const x1 = movesW ? clamp(left + dx, 0, right - MIN_SIZE) : left;
  const x2 = movesE ? clamp(right + dx, left + MIN_SIZE, bounds.width) : right;
  const y1 = movesN ? clamp(top + dy, 0, bottom - MIN_SIZE) : top;
  const y2 = movesS ? clamp(bottom + dy, top + MIN_SIZE, bounds.height) : bottom;
  if (!aspect) return clampRect({ x: x1, y: y1, width: x2 - x1, height: y2 - y1 }, bounds);

  // Anchor = the fixed side; the free room is measured away from it.
  const anchorX = movesW ? right : left;
  const anchorY = movesN ? bottom : top;
  const room = {
    width: movesW ? anchorX : bounds.width - anchorX,
    height: movesN ? anchorY : bounds.height - anchorY,
  };
  const horizontalOnly = !movesN && !movesS;
  const verticalOnly = !movesE && !movesW;
  const wantW = verticalOnly ? 0 : x2 - x1;
  const wantH = horizontalOnly ? 0 : y2 - y1;
  const size = fitAspect(wantW, wantH, aspect, room);
  return clampRect({
    x: movesW ? anchorX - size.width : anchorX,
    y: movesN ? anchorY - size.height : anchorY,
    width: size.width,
    height: size.height,
  }, bounds);
};

/**
 * Maps a selection on the displayed image to integer natural-pixel coordinates.
 * The image is shown aspect-preserving, so one scale (from the longer displayed
 * side, the least affected by layout rounding) keeps a 1:1 selection square.
 */
export const toNaturalRect = (rect: CropRect, display: CropSize, natural: CropSize): CropRect => {
  const scale = display.width >= display.height
    ? natural.width / display.width
    : natural.height / display.height;
  const x = clamp(Math.round(rect.x * scale), 0, natural.width - MIN_SIZE);
  const y = clamp(Math.round(rect.y * scale), 0, natural.height - MIN_SIZE);
  // Sizes are scaled as sizes (a 1:1 selection stays square); a selection
  // touching the far edge keeps the last natural row/column.
  const width = rect.x + rect.width >= display.width - EDGE_SNAP
    ? natural.width - x : Math.round(rect.width * scale);
  const height = rect.y + rect.height >= display.height - EDGE_SNAP
    ? natural.height - y : Math.round(rect.height * scale);
  return {
    x,
    y,
    width: clamp(width, MIN_SIZE, natural.width - x),
    height: clamp(height, MIN_SIZE, natural.height - y),
  };
};

// Formats a canvas can re-encode without loss of meaning. Vector (svg) and
// animated/multi-image (gif, ico) files are not offered a crop at all.
const KEEP_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
const NO_CROP_MIME = new Set(['image/svg+xml', 'image/gif', 'image/x-icon']);
const MIME_EXTENSION: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

/** Output MIME for a cropped copy of `fileName`, or null when crop is not offered. */
export const cropOutputMime = (fileName: string): string | null => {
  const mime = getPreviewMimeType(fileName);
  if (!mime || !mime.startsWith('image/') || NO_CROP_MIME.has(mime)) return null;
  return KEEP_MIME.has(mime) ? mime : 'image/png';
};

/** `<name>-cropped.<ext>`; keeps the original extension when the format is kept. */
export const croppedFileName = (fileName: string, mime: string): string => {
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const originalExt = dot > 0 ? fileName.slice(dot + 1) : '';
  const sameFormat = getPreviewMimeType(fileName) === mime;
  return `${stem}-cropped.${sameFormat ? originalExt : MIME_EXTENSION[mime] ?? 'png'}`;
};
