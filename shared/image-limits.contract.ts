/**
 * Chat image limits shared by the server policy (server/services/image-limits.js),
 * the upload route, and the client picker and send path (B-2028).
 */

export const BYTES_PER_MB = 1024 * 1024;

/** An owner-configurable integer setting: accepted range and the shipped default. */
export type ImageLimitBounds = Readonly<{ min: number; max: number; fallback: number }>;

/** Owner-configurable per-image size in MB: bounds and the shipped default. */
export const IMAGE_MB: ImageLimitBounds = Object.freeze({ min: 1, max: 25, fallback: 5 });
/** Owner-configurable image count per message: bounds and the shipped default. */
export const IMAGE_COUNT: ImageLimitBounds = Object.freeze({ min: 1, max: 50, fallback: 15 });

/**
 * ws.WebSocketServer's default maxPayload; one chat frame carries its images as
 * base64 in JSON. This is a raw byte upper bound: the sender must also check the final frame.
 */
export const IMAGE_FRAME_BYTES = 100 * BYTES_PER_MB;

/** The most raw image bytes whose base64 still fits in one frame (75 MB). */
export const IMAGE_MAX_TOTAL_BYTES = Math.floor(IMAGE_FRAME_BYTES / 4) * 3;

/** Per-message byte total implied by the two visible knobs, never above one frame. */
export function imageTotalBytes(maxMb: number, maxCount: number): number {
  return Math.min(maxCount * maxMb * BYTES_PER_MB, IMAGE_MAX_TOTAL_BYTES);
}
