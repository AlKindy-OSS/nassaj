import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { initialCropRect, type CropAspect, type CropRect, type CropSize } from './cropMath';

/** Where the displayed image sits inside its positioned parent, in CSS px. */
export type ImageBox = CropSize & { left: number; top: number };

const EMPTY_BOX: ImageBox = { left: 0, top: 0, width: 0, height: 0 };

const measure = (image: HTMLImageElement | null): ImageBox => (image
  ? { left: image.offsetLeft, top: image.offsetTop, width: image.offsetWidth, height: image.offsetHeight }
  : EMPTY_BOX);

const scaleRect = (rect: CropRect, from: CropSize, to: CropSize): CropRect => {
  const sx = from.width ? to.width / from.width : 1;
  const sy = from.height ? to.height / from.height : 1;
  return { x: rect.x * sx, y: rect.y * sy, width: rect.width * sx, height: rect.height * sy };
};

/**
 * Selection state for crop mode, kept in displayed-image pixels. Follows the
 * image when the viewer is resized so the selection covers the same pixels.
 */
export function useCropSelection(imageRef: React.RefObject<HTMLImageElement | null>, active: boolean) {
  const [box, setBox] = useState<ImageBox>(EMPTY_BOX);
  const [rect, setRect] = useState<CropRect>({ x: 0, y: 0, width: 0, height: 0 });
  const [aspect, setAspectState] = useState<CropAspect>(null);
  // Last measured box, read outside state updaters so they stay pure.
  const boxRef = useRef<ImageBox>(EMPTY_BOX);

  useLayoutEffect(() => {
    if (!active) return undefined;
    const image = imageRef.current;
    const start = () => {
      const first = measure(image);
      boxRef.current = first;
      setBox(first);
      setAspectState(null);
      setRect(initialCropRect(first, null));
    };
    start();
    // Crop mode mounts its own <img>; measure again once its bitmap is laid out.
    if (!image || image.complete) return undefined;
    image.addEventListener('load', start, { once: true });
    return () => image.removeEventListener('load', start);
  }, [active, imageRef]);

  useEffect(() => {
    const image = imageRef.current;
    if (!active || !image || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      const previous = boxRef.current;
      const next = measure(image);
      if (next.width === previous.width && next.height === previous.height
        && next.left === previous.left && next.top === previous.top) return;
      boxRef.current = next;
      setBox(next);
      setRect((current) => scaleRect(current, previous, next));
    });
    observer.observe(image);
    return () => observer.disconnect();
  }, [active, imageRef]);

  const setAspect = useCallback((next: CropAspect) => {
    setAspectState(next);
    setRect(initialCropRect(box, next));
  }, [box]);

  return { box, rect, setRect, aspect, setAspect };
}
