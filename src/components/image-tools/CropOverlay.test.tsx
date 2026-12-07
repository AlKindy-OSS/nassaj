/**
 * RUNNER: vitest — crop selection interaction: arrow keys move, Shift+arrows
 * resize, and pointer drags draw, move and resize the selection.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import CropOverlay from './CropOverlay';
import { moveRect, rectFromPoints, resizeRect, type CropAspect, type CropRect } from './cropMath';
import type { ImageBox } from './useCropSelection';

// jsdom has no PointerEvent; without it fireEvent drops clientX/clientY.
if (typeof window.PointerEvent === 'undefined') {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  }
  window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
}

// jsdom reports a zero bounding box, so client coordinates equal layer coordinates.
const BOX: ImageBox = { left: 0, top: 0, width: 200, height: 100 };
const RECT: CropRect = { x: 50, y: 25, width: 100, height: 50 };

const renderOverlay = (aspect: CropAspect = null) => {
  const onChange = vi.fn();
  const view = render(
    <CropOverlay
      box={BOX} rect={RECT} aspect={aspect} onChange={onChange}
      label="selection" selectionRef={createRef<HTMLDivElement>()}
    />,
  );
  return { onChange, selection: screen.getByRole('group', { name: 'selection' }), view };
};

const drag = (start: Element, layer: Element, from: [number, number], to: [number, number]) => {
  fireEvent.pointerDown(start, { clientX: from[0], clientY: from[1], pointerId: 1 });
  fireEvent.pointerMove(layer, { clientX: to[0], clientY: to[1], pointerId: 1 });
  fireEvent.pointerUp(layer, { clientX: to[0], clientY: to[1], pointerId: 1 });
};

afterEach(cleanup);

describe('CropOverlay keyboard', () => {
  it('moves the selection by 2% of the image per arrow press', () => {
    const { onChange, selection } = renderOverlay();
    fireEvent.keyDown(selection, { key: 'ArrowRight' });
    fireEvent.keyDown(selection, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenNthCalledWith(1, moveRect(RECT, 4, 0, BOX));
    expect(onChange).toHaveBeenNthCalledWith(2, moveRect(RECT, 0, -2, BOX));
    expect(onChange.mock.calls[0][0]).toEqual({ ...RECT, x: 54 });
  });

  it('resizes from the bottom-end corner with Shift+arrows', () => {
    const { onChange, selection } = renderOverlay();
    fireEvent.keyDown(selection, { key: 'ArrowRight', shiftKey: true });
    fireEvent.keyDown(selection, { key: 'ArrowDown', shiftKey: true });
    expect(onChange).toHaveBeenNthCalledWith(1, resizeRect(RECT, 'se', 4, 0, BOX, null));
    expect(onChange).toHaveBeenNthCalledWith(2, resizeRect(RECT, 'se', 0, 2, BOX, null));
    expect(onChange.mock.calls[0][0]).toEqual({ ...RECT, width: 104 });
  });

  it('ignores keys that are not arrows', () => {
    const { onChange, selection } = renderOverlay();
    fireEvent.keyDown(selection, { key: 'a' });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('CropOverlay pointer', () => {
  it('draws a new selection when dragging on the image outside it', () => {
    const { onChange, selection } = renderOverlay();
    const layer = selection.parentElement as HTMLElement;
    drag(layer, layer, [10, 10], [40, 30]);
    expect(onChange).toHaveBeenCalledWith(rectFromPoints({ x: 10, y: 10 }, { x: 40, y: 30 }, BOX, null));
  });

  it('moves the selection when dragging its body', () => {
    const { onChange, selection } = renderOverlay();
    drag(selection, selection.parentElement as HTMLElement, [100, 50], [120, 60]);
    expect(onChange).toHaveBeenCalledWith(moveRect(RECT, 20, 10, BOX));
    expect(onChange.mock.calls[0][0]).toEqual({ ...RECT, x: 70, y: 35 });
  });

  it('resizes the selection when dragging a handle, keeping the aspect', () => {
    const { onChange, selection } = renderOverlay(2);
    const handle = selection.querySelector('[data-handle="se"]') as HTMLElement;
    drag(handle, selection.parentElement as HTMLElement, [150, 75], [170, 80]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(resizeRect(RECT, 'se', 20, 5, BOX, 2));
  });

  it('stops following the pointer after release', () => {
    const { onChange, selection } = renderOverlay();
    const layer = selection.parentElement as HTMLElement;
    drag(selection, layer, [100, 50], [110, 50]);
    fireEvent.pointerMove(layer, { clientX: 150, clientY: 90, pointerId: 1 });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('keeps dragging when the browser refuses pointer capture', () => {
    const { onChange, selection } = renderOverlay();
    const layer = selection.parentElement as HTMLElement;
    layer.setPointerCapture = () => { throw new Error('InvalidPointerId'); };
    drag(selection, layer, [100, 50], [110, 50]);
    expect(onChange).toHaveBeenCalledWith(moveRect(RECT, 10, 0, BOX));
  });
});
