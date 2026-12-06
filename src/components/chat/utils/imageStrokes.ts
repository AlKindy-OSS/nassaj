/**
 * imageStrokes.ts — freehand pen strokes kept as point arrays in canvas
 * pixels, re-rendered from scratch (so undo is just "drop the last stroke").
 *
 * Smoothing: a quadratic curve through the midpoints of consecutive samples,
 * which removes the jagged corners of raw pointer samples without a library.
 */

export interface StrokePoint {
  x: number;
  y: number;
}

export interface Stroke {
  color: string;
  /** Line width in canvas pixels (already scaled from the on-screen width). */
  width: number;
  points: StrokePoint[];
}

/** iOS Safari refuses canvases above ~16.7M pixels; stay under it. */
export const MAX_CANVAS_PIXELS = 16_000_000;

/** Canvas size for an image: its natural size, scaled down only past the pixel cap. */
export function canvasSizeFor(naturalWidth: number, naturalHeight: number): { width: number; height: number } {
  const area = naturalWidth * naturalHeight;
  const scale = area > MAX_CANVAS_PIXELS ? Math.sqrt(MAX_CANVAS_PIXELS / area) : 1;
  return {
    width: Math.max(1, Math.floor(naturalWidth * scale)),
    height: Math.max(1, Math.floor(naturalHeight * scale)),
  };
}

/** Pointer position → canvas pixel, whatever size the canvas is displayed at. */
export function toCanvasPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number): StrokePoint {
  const rect = canvas.getBoundingClientRect();
  const scaleX = rect.width > 0 ? canvas.width / rect.width : 1;
  const scaleY = rect.height > 0 ? canvas.height / rect.height : 1;
  return { x: (clientX - rect.left) * scaleX, y: (clientY - rect.top) * scaleY };
}

/** Ratio of canvas pixels to CSS pixels, used to keep a pen width visually constant. */
export function displayScale(canvas: HTMLCanvasElement): number {
  const { width } = canvas.getBoundingClientRect();
  return width > 0 ? canvas.width / width : 1;
}

/** Trace one stroke with midpoint quadratic smoothing. A single point is a dot. */
export function traceStroke(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  const { points } = stroke;
  if (points.length === 0) return;
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = stroke.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  if (points.length === 1) {
    ctx.lineTo(points[0].x + 0.01, points[0].y);
  }
  for (let i = 1; i < points.length - 1; i += 1) {
    const midX = (points[i].x + points[i + 1].x) / 2;
    const midY = (points[i].y + points[i + 1].y) / 2;
    ctx.quadraticCurveTo(points[i].x, points[i].y, midX, midY);
  }
  if (points.length > 1) {
    const last = points[points.length - 1];
    ctx.lineTo(last.x, last.y);
  }
  ctx.stroke();
}

/**
 * Paint only the newest segment of a stroke in progress, matching what
 * traceStroke draws for it (up to the latest midpoint), so a pointermove costs
 * one curve instead of a full redraw. The full redraw on pen-up adds the tail.
 */
export function traceStrokeTail(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  const { points } = stroke;
  const n = points.length;
  if (n < 2) return;
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = stroke.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  const prev = points[n - 2];
  const last = points[n - 1];
  const mid = { x: (prev.x + last.x) / 2, y: (prev.y + last.y) / 2 };
  if (n === 2) {
    ctx.moveTo(prev.x, prev.y);
    ctx.lineTo(mid.x, mid.y);
  } else {
    const before = points[n - 3];
    ctx.moveTo(n === 3 ? before.x : (before.x + prev.x) / 2, n === 3 ? before.y : (before.y + prev.y) / 2);
    ctx.quadraticCurveTo(prev.x, prev.y, mid.x, mid.y);
  }
  ctx.stroke();
}

/** Clear the canvas and draw every stroke in order. */
export function renderStrokes(canvas: HTMLCanvasElement, strokes: readonly Stroke[]): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  strokes.forEach((stroke) => traceStroke(ctx, stroke));
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('toBlob returned null'))), 'image/png');
  });
}

/**
 * Flatten the picture and its strokes into a new PNG file at canvas size.
 * The picture must come from a same-origin blob: URL so the canvas is not tainted.
 */
export async function exportAnnotatedPng(
  image: HTMLImageElement,
  size: { width: number; height: number },
  strokes: readonly Stroke[],
  fileName: string,
): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.drawImage(image, 0, 0, size.width, size.height);
  strokes.forEach((stroke) => traceStroke(ctx, stroke));
  const blob = await canvasToPng(canvas);
  return new File([blob], fileName, { type: 'image/png' });
}

/** Longest stem kept from an image name (the name comes from assistant-written alt text). */
const MAX_STEM_LENGTH = 80;

/**
 * Safe file stem from an image name: control and format characters (bidi
 * overrides such as U+202E that could disguise the extension) are removed,
 * path and reserved characters become `_`, and the result is length-capped.
 */
function fileStem(original: string | undefined): string {
  const trimmed = (original ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  const stem = /\.[a-z0-9]{2,5}$/i.test(trimmed) ? trimmed.replace(/\.[^.]+$/, '') : '';
  const safe = Array.from(stem.replace(/[\\/:*?"<>|]+/g, '_')).slice(0, MAX_STEM_LENGTH).join('').trim();
  return safe || 'image';
}

/** Name for the fetched source: `shot.jpg` keeps its stem, anything else → `image.png`. */
export function sourceFileName(original: string | undefined): string {
  return `${fileStem(original)}.png`;
}

/** `shot.jpg` → `shot-<suffix>.png`; anything without a usable name → `image-<suffix>.png`. */
export function editedFileName(original: string | undefined, suffix: string): string {
  return `${fileStem(original)}-${suffix}.png`;
}
