import { BYTES_PER_MB, IMAGE_COUNT, IMAGE_FRAME_BYTES, IMAGE_MB, imageTotalBytes } from '../../shared/image-limits.contract.js';
import { appConfigDb } from '../modules/database/index.js';

export { BYTES_PER_MB, IMAGE_COUNT, IMAGE_FRAME_BYTES, IMAGE_MB };
export const IMAGE_MB_KEY = 'chat_image_max_mb';
export const IMAGE_COUNT_KEY = 'chat_image_max_count';

function readBounded(key, bounds) {
  const value = Number(appConfigDb.get(key));
  return Number.isInteger(value) && value >= bounds.min && value <= bounds.max ? value : bounds.fallback;
}

function readStoredLimits() {
  try {
    return { imageMaxMb: readBounded(IMAGE_MB_KEY, IMAGE_MB), imageMaxCount: readBounded(IMAGE_COUNT_KEY, IMAGE_COUNT) };
  } catch (error) {
    // A settings read must never cost the user their attachment: use the shipped defaults.
    // Log the error code only; the message may carry paths or stored values.
    console.warn('[image-limits] settings read failed, using defaults:', error?.code || 'unknown');
    return { imageMaxMb: IMAGE_MB.fallback, imageMaxCount: IMAGE_COUNT.fallback };
  }
}

/** Read once per request or incoming chat message so policy changes take effect immediately. */
export function readImageLimits() {
  const { imageMaxMb, imageMaxCount } = readStoredLimits();
  return { imageMaxMb, imageMaxCount, imageMaxTotalBytes: imageTotalBytes(imageMaxMb, imageMaxCount) };
}
