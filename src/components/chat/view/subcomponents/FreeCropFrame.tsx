import { useRef } from 'react';

import { HANDLE_CLASS, HANDLES, handleStyle, setCapture } from '../../../image-tools/cropHandles';
import { resizeFreeCrop, type CropFrame, type CropSize, type FreeCropHandle } from '../../utils/freeCrop';

type FreeCropFrameProps = {
  frame: CropFrame;
  image: CropFrame;
  limit: CropSize;
  onChange: (frame: CropFrame) => void;
};

type Drag = { handle: FreeCropHandle; x: number; y: number; start: CropFrame; pointerId: number };

/**
 * Resize handles drawn over react-easy-crop's crop area in free mode. Dragging
 * any edge resizes the frame. Dragging inside still pans the image.
 * `dir="ltr"` because image pixels have no reading direction.
 */
export default function FreeCropFrame({ frame, limit, image, onChange }: FreeCropFrameProps) {
  const dragRef = useRef<Drag | null>(null);

  const begin = (event: React.PointerEvent<HTMLElement>, handle: FreeCropHandle) => {
    if (dragRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = { handle, x: event.clientX, y: event.clientY, start: frame, pointerId: event.pointerId };
    setCapture(event.currentTarget, event.pointerId, true);
  };

  const move = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    onChange(resizeFreeCrop(drag.start, drag.handle, event.clientX - drag.x, event.clientY - drag.y, limit, image));
  };

  const end = (event: React.PointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setCapture(event.currentTarget, event.pointerId, false);
  };

  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div
        dir="ltr"
        className="relative flex-none"
        style={{ width: frame.width, height: frame.height, translate: `${frame.cx}px ${frame.cy}px` }}
      >
        {HANDLES.map((handle) => (
          <span
            key={handle.id}
            data-handle={handle.id}
            onPointerDown={(event) => begin(event, handle.id)}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={end}
            onLostPointerCapture={end}
            className={HANDLE_CLASS}
            style={handleStyle(handle)}
          />
        ))}
      </div>
    </div>
  );
}
