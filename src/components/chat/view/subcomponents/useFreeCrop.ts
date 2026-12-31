import { useCallback, useRef, useState } from 'react';
import type { MediaSize, Point, Size } from 'react-easy-crop';

import { clampFrame, freeCropLimit, resizeFreeCrop, rotatedSize, type CropFrame } from '../../utils/freeCrop';

const KEY_STEP = 10;
const ARROWS: Record<string, Point> = {
  ArrowLeft: { x: -KEY_STEP, y: 0 },
  ArrowRight: { x: KEY_STEP, y: 0 },
  ArrowUp: { x: 0, y: -KEY_STEP },
  ArrowDown: { x: 0, y: KEY_STEP },
};

const sameSize = (a: Size | null, b: Size) => a?.width === b.width && a?.height === b.height;

function useCropMeasurements() {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [media, setMedia] = useState<MediaSize | null>(null);
  const [stage, setStage] = useState<Size | null>(null);
  const setMediaSize = useCallback((next: MediaSize) => {
    setMedia((current) => (current && sameSize(current, next) ? current : next));
    // Layout size: a client rect is still scaled while the dialog animates open.
    const el = stageRef.current;
    if (!el) return;
    const size = { width: el.offsetWidth, height: el.offsetHeight };
    setStage((current) => (sameSize(current, size) ? current : size));
  }, []);
  return { stageRef, media, stage, setMediaSize };
}

/** Keep pan in stage coordinates. The cropper measures it relative to the selection centre. */
export function useFreeCrop(free: boolean, rotation: number, zoom: number) {
  const { stageRef, media, stage, setMediaSize } = useCropMeasurements();
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [area, setArea] = useState<Size | null>(null);
  const [selection, setSelection] = useState<CropFrame | null>(null);
  const reset = useCallback(() => setSelection(null), []);
  const resizing = useRef(false);

  const limit = free && media && stage ? freeCropLimit(media, rotation, stage) : null;
  const custom = selection && limit ? clampFrame(selection, limit) : null;
  const shown = custom ?? (area && limit ? clampFrame({ ...area, cx: 0, cy: 0 }, limit) : null);
  const turned = media && rotatedSize(media, rotation);
  const image = turned && { cx: pan.x, cy: pan.y, width: turned.width * zoom, height: turned.height * zoom };
  const whole = media && rotatedSize({ width: media.naturalWidth, height: media.naturalHeight }, rotation);
  const cx = custom?.cx ?? 0;
  const cy = custom?.cy ?? 0;
  const offset = { translate: `${cx}px ${cy}px` };

  const onCropSizeChange = (next: Size) => {
    // react-easy-crop scales pan on a size change. Ignore that one automatic
    // adjustment for handle drags, otherwise the image moves under the frame.
    resizing.current = !!custom;
    setArea(next);
  };
  const onCropChange = (point: Point) => {
    if (!resizing.current) setPan({ x: point.x + cx, y: point.y + cy });
    resizing.current = false;
  };

  const handleKeyDownCapture = (event: React.KeyboardEvent) => {
    const arrow = ARROWS[event.key];
    if (!event.shiftKey || !arrow || !shown || !limit || !image) return;
    event.preventDefault();
    event.stopPropagation();
    setSelection(resizeFreeCrop(shown, arrow.x ? 'e' : 's', arrow.x, arrow.y, limit, image));
  };

  return {
    stageRef, reset, handleKeyDownCapture,
    cropperProps: {
      crop: { x: pan.x - cx, y: pan.y - cy }, onCropChange,
      cropSize: custom ? { width: custom.width, height: custom.height } : undefined,
      freeAspect: whole ? whole.width / whole.height : undefined,
      style: { cropAreaStyle: offset, mediaStyle: offset },
      setMediaSize, onCropSizeChange,
    },
    frame: shown && limit && image ? { frame: shown, limit, image, onChange: setSelection } : null,
  };
}
