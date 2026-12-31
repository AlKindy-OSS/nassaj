/** Geometry in CSS pixels, with the stage centre as origin. */
export type CropSize = { width: number; height: number };
export type CropFrame = CropSize & { cx: number; cy: number };
export type FreeCropHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

/** Smallest free crop side in stage pixels, large enough to grab its handles. */
export const MIN_FREE_SIDE = 24;

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

/** Bounding box of a `size` rectangle turned by `rotation` degrees. */
export const rotatedSize = (size: CropSize, rotation: number): CropSize => {
  const rad = (rotation * Math.PI) / 180;
  const sin = Math.abs(Math.sin(rad));
  const cos = Math.abs(Math.cos(rad));
  return { width: size.width * cos + size.height * sin, height: size.width * sin + size.height * cos };
};

/**
 * Largest free crop area: the image as displayed at zoom 1 (zoom never goes
 * below 1, so the area stays on the image at any zoom), within the stage.
 */
export const freeCropLimit = (media: CropSize, rotation: number, stage: CropSize): CropSize => {
  const turned = rotatedSize(media, rotation);
  return { width: Math.min(turned.width, stage.width), height: Math.min(turned.height, stage.height) };
};

const constrainCentre = (centre: number, span: number) => clamp(centre, -span / 2, span / 2) || 0;

/** Keep the frame on the stage when its layout changes, including very thin images. */
export const clampFrame = (frame: CropFrame, limit: CropSize): CropFrame => {
  const width = Math.min(frame.width, limit.width);
  const height = Math.min(frame.height, limit.height);
  return {
    width, height,
    cx: constrainCentre(frame.cx, limit.width - width),
    cy: constrainCentre(frame.cy, limit.height - height),
  };
};

/** Move only the grabbed edges, stopping at the visible image or the opposite edge's minimum gap. */
export const resizeFreeCrop = (
  start: CropFrame, handle: FreeCropHandle, dx: number, dy: number, limit: CropSize,
  image: CropFrame = { ...limit, cx: 0, cy: 0 },
): CropFrame => {
  const left = start.cx - start.width / 2;
  const top = start.cy - start.height / 2;
  const right = left + start.width;
  const bottom = top + start.height;
  const minX = Math.max(-limit.width / 2, image.cx - image.width / 2);
  const maxX = Math.min(limit.width / 2, image.cx + image.width / 2);
  const minY = Math.max(-limit.height / 2, image.cy - image.height / 2);
  const maxY = Math.min(limit.height / 2, image.cy + image.height / 2);
  const minWidth = Math.min(MIN_FREE_SIDE, start.width);
  const minHeight = Math.min(MIN_FREE_SIDE, start.height);
  const x1 = handle.includes('w') ? clamp(left + dx, minX, right - minWidth) : left;
  const x2 = handle.includes('e') ? clamp(right + dx, left + minWidth, maxX) : right;
  const y1 = handle.includes('n') ? clamp(top + dy, minY, bottom - minHeight) : top;
  const y2 = handle.includes('s') ? clamp(bottom + dy, top + minHeight, maxY) : bottom;
  return { cx: (x1 + x2) / 2, cy: (y1 + y2) / 2, width: x2 - x1, height: y2 - y1 };
};
