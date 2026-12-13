import { useCallback, useRef, useState } from 'react';
import type { MediaSize, Size } from 'react-easy-crop';

import { clampCropSize, freeCropLimit, rotatedSize, type CropSize } from '../../utils/freeCrop';

const KEY_STEP = 10;
const ARROWS: Record<string, CropSize> = {
  ArrowLeft: { width: -1, height: 0 },
  ArrowRight: { width: 1, height: 0 },
  ArrowUp: { width: 0, height: -1 },
  ArrowDown: { width: 0, height: 1 },
};

const sameSize = (a: CropSize | null, b: CropSize) => a?.width === b.width && a?.height === b.height;

/**
 * State for the crop modal's «free» aspect. While `free`, the Cropper gets the
 * whole image's aspect until the user resizes, then an explicit `cropSize`;
 * Shift+arrows on the stage resize from the keyboard.
 */
export function useFreeCrop(free: boolean, rotation: number) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [media, setMedia] = useState<MediaSize | null>(null);
  const [stage, setStage] = useState<CropSize | null>(null);
  const [area, setArea] = useState<CropSize | null>(null);
  const [freeSize, setFreeSize] = useState<CropSize | null>(null);

  const limit = media && stage ? freeCropLimit(media, rotation, stage) : null;
  const cropSize = free && freeSize && limit ? clampCropSize(freeSize, limit) : undefined;
  const shown = cropSize ?? area;
  const wholeImage = media ? rotatedSize({ width: media.naturalWidth, height: media.naturalHeight }, rotation) : null;

  const handleMediaSize = useCallback((next: MediaSize) => {
    setMedia((current) => (current && sameSize(current, next) ? current : next));
    // Layout size: a client rect is still scaled while the dialog animates open.
    const el = stageRef.current;
    if (!el) return;
    const size = { width: el.offsetWidth, height: el.offsetHeight };
    setStage((current) => (sameSize(current, size) ? current : size));
  }, []);

  const handleCropSizeChange = useCallback((next: Size) => setArea(next), []);
  const reset = useCallback(() => setFreeSize(null), []);

  const handleKeyDownCapture = (event: React.KeyboardEvent) => {
    const arrow = ARROWS[event.key];
    if (!free || !event.shiftKey || !arrow || !shown || !limit) return;
    event.preventDefault();
    event.stopPropagation();
    setFreeSize(clampCropSize({
      width: shown.width + arrow.width * KEY_STEP,
      height: shown.height + arrow.height * KEY_STEP,
    }, limit));
  };

  return {
    stageRef,
    reset,
    handleKeyDownCapture,
    cropperProps: {
      cropSize,
      freeAspect: wholeImage ? wholeImage.width / wholeImage.height : undefined,
      setMediaSize: handleMediaSize,
      onCropSizeChange: handleCropSizeChange,
    },
    frame: free && shown && limit ? { size: shown, limit, onChange: setFreeSize } : null,
  };
}
