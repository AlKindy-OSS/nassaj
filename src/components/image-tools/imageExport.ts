import type { CropRect } from './cropMath';

const JPEG_QUALITY = 0.95;
// Let the browser start the download before the temporary URL is freed.
const REVOKE_DELAY_MS = 1000;

/** Saves `url` (a blob: URL the viewer already holds) as `fileName`. Client-only. */
export const downloadUrl = (url: string, fileName: string): void => {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
};

/** Saves a freshly made blob and frees its temporary URL afterwards. */
export const downloadBlob = (blob: Blob, fileName: string): void => {
  const url = URL.createObjectURL(blob);
  downloadUrl(url, fileName);
  window.setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
};

/**
 * Re-encodes the `natural`-pixel region of a loaded image. The source is the
 * viewer's own blob URL (same origin), so the canvas is never tainted.
 */
export const cropImageToBlob = (image: HTMLImageElement, natural: CropRect, mime: string): Promise<Blob> =>
  new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = natural.width;
    canvas.height = natural.height;
    const context = canvas.getContext('2d');
    if (!context) {
      reject(new Error('Canvas 2D context unavailable'));
      return;
    }
    context.drawImage(
      image, natural.x, natural.y, natural.width, natural.height, 0, 0, natural.width, natural.height,
    );
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Image encoding failed'))),
      mime,
      mime === 'image/jpeg' ? JPEG_QUALITY : undefined,
    );
  });
