/**
 * freeCrop.ts — geometry for the «free» aspect of the chat crop modal.
 *
 * react-easy-crop has no free-form mode: an undefined `aspect` falls back to
 * 4:3 and its crop area cannot be dragged to a new size. Free mode therefore
 * passes `cropSize` itself. The area stays centred in the stage, so an edge
 * handle moves both opposite edges and changes that one dimension only.
 */

export type CropSize = { width: number; height: number };
export type FreeCropHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

/** Smallest free crop side in stage pixels, large enough to grab its handles. */
export const MIN_FREE_SIDE = 24;

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), Math.max(min, max));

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

/** Keeps a free crop size between MIN_FREE_SIDE and `limit` on each side. */
export const clampCropSize = (size: CropSize, limit: CropSize): CropSize => ({
  width: clamp(size.width, MIN_FREE_SIDE, limit.width),
  height: clamp(size.height, MIN_FREE_SIDE, limit.height),
});

/** New size after dragging `handle` by (dx, dy) stage pixels from `start`. */
export const resizeFreeCrop = (
  start: CropSize, handle: FreeCropHandle, dx: number, dy: number, limit: CropSize,
): CropSize => {
  const signX = handle.includes('e') ? 1 : handle.includes('w') ? -1 : 0;
  const signY = handle.includes('s') ? 1 : handle.includes('n') ? -1 : 0;
  return clampCropSize({ width: start.width + 2 * signX * dx, height: start.height + 2 * signY * dy }, limit);
};
