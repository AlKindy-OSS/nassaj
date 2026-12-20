import { useRef } from 'react';

import { HANDLE_CLASS, HANDLES, handleStyle, setCapture } from '../../../image-tools/cropHandles';
import { resizeFreeCrop, type CropSize, type FreeCropHandle } from '../../utils/freeCrop';

type FreeCropFrameProps = {
  /** Displayed crop area size, centred in the stage like react-easy-crop's own. */
  size: CropSize;
  limit: CropSize;
  onChange: (size: CropSize) => void;
};

type Drag = { handle: FreeCropHandle; x: number; y: number; start: CropSize };

/**
 * Resize handles drawn over react-easy-crop's crop area in free mode. Dragging
 * any edge resizes the frame. Dragging inside still pans the image.
 * `dir="ltr"` because image pixels have no reading direction.
 */
export default function FreeCropFrame({ size, limit, onChange }: FreeCropFrameProps) {
  const dragRef = useRef<Drag | null>(null);

  const begin = (event: React.PointerEvent<HTMLElement>, handle: FreeCropHandle) => {
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = { handle, x: event.clientX, y: event.clientY, start: size };
    setCapture(event.currentTarget, event.pointerId, true);
  };

  const move = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    onChange(resizeFreeCrop(drag.start, drag.handle, event.clientX - drag.x, event.clientY - drag.y, limit));
  };

  const end = (event: React.PointerEvent<HTMLElement>) => {
    dragRef.current = null;
    setCapture(event.currentTarget, event.pointerId, false);
  };

  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div dir="ltr" className="relative flex-none" style={{ width: size.width, height: size.height }}>
        {HANDLES.map((handle) => (
          <span
            key={handle.id}
            data-handle={handle.id}
            onPointerDown={(event) => begin(event, handle.id)}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={end}
            className={HANDLE_CLASS}
            style={handleStyle(handle)}
          />
        ))}
      </div>
    </div>
  );
}
