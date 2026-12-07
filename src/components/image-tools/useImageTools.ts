import { useCallback, useEffect, useRef, useState } from 'react';

import { cropOutputMime } from './cropMath';
import { downloadUrl } from './imageExport';

export type ImageTools = {
  fileName: string;
  /** Blob URL of the image already shown, or null while loading/failed. */
  url: string | null;
  /** Output MIME of a cropped copy; null when this format is download-only. */
  cropMime: string | null;
  cropping: boolean;
  download: () => void;
  startCrop: () => void;
  cancelCrop: () => void;
  /** The Crop toggle, so focus can return to it when crop mode ends. */
  cropButtonRef: React.RefObject<HTMLButtonElement>;
};

/**
 * Shared state for the image viewers' Download and Crop actions. Everything
 * happens in the browser on the blob already fetched for display; nothing is
 * written to the project or the server.
 */
export function useImageTools(url: string | null, fileName: string): ImageTools {
  const [cropping, setCropping] = useState(false);
  const cropButtonRef = useRef<HTMLButtonElement>(null);
  const cropMime = cropOutputMime(fileName);

  // A different file (or a failed reload) ends any crop in progress.
  useEffect(() => {
    setCropping(false);
  }, [url, fileName]);

  const download = useCallback(() => {
    if (url) downloadUrl(url, fileName);
  }, [url, fileName]);

  const startCrop = useCallback(() => {
    if (url && cropMime) setCropping(true);
  }, [url, cropMime]);

  const cancelCrop = useCallback(() => {
    setCropping(false);
    window.requestAnimationFrame(() => cropButtonRef.current?.focus());
  }, []);

  return { fileName, url, cropMime, cropping, download, startCrop, cancelCrop, cropButtonRef };
}
