/**
 * RUNNER: vitest — the «free» aspect of the chat crop modal. react-easy-crop
 * falls back to 4:3 when `aspect` is undefined and never lets the user resize
 * its crop area, so «free» must drive the area size itself (cropSize).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type CropperProps = {
  aspect?: number;
  crop?: { x: number; y: number };
  cropSize?: { width: number; height: number };
  setMediaSize?: (size: { width: number; height: number; naturalWidth: number; naturalHeight: number }) => void;
  onCropSizeChange?: (size: { width: number; height: number }) => void;
};
const cropper = { props: {} as CropperProps, computeSizes: vi.fn<(...args: unknown[]) => void>() };

vi.mock('react-easy-crop', async () => {
  const { Component } = await import('react');
  return {
    default: class MockCropper extends Component<CropperProps> {
      computeSizes = (...args: unknown[]) => cropper.computeSizes(...args);

      render() {
        cropper.props = this.props;
        return <div data-testid="cropper" />;
      }
    },
  };
});
vi.mock('react-easy-crop/react-easy-crop.css', () => ({}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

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

const { default: ImageCropModal } = await import('./ImageCropModal');

// A 1200×500 image shown at 240×100 inside a 300×200 crop stage.
const MEDIA = { width: 240, height: 100, naturalWidth: 1200, naturalHeight: 500 };
const STAGE = { width: 300, height: 200 };

// While the dialog opens it is scaled to 0.96: client rects shrink, layout sizes do not.
const OPENING_SCALE = 0.96;

const mockStage = (stage: { width: number; height: number }) => {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(stage.width);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(stage.height);
  const width = stage.width * OPENING_SCALE;
  const height = stage.height * OPENING_SCALE;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    { width, height, x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, toJSON: () => ({}) },
  );
};

const renderFree = (stage = STAGE) => {
  mockStage(stage);
  const file = new File(['x'], 'wide.png', { type: 'image/png' });
  render(<ImageCropModal file={file} objectUrl="blob:wide" onConfirm={vi.fn()} onClose={vi.fn()} />);
  act(() => {
    cropper.props.setMediaSize?.(MEDIA);
    cropper.props.onCropSizeChange?.({ width: 240, height: 100 });
  });
};

const dragHandle = (id: string, dx: number, dy: number) => {
  const handle = document.querySelector(`[data-handle="${id}"]`) as HTMLElement;
  fireEvent.pointerDown(handle, { pointerId: 1, clientX: 100, clientY: 100 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 100 + dx, clientY: 100 + dy });
  fireEvent.pointerUp(handle, { pointerId: 1, clientX: 100 + dx, clientY: 100 + dy });
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  cropper.computeSizes.mockClear();
});

describe('ImageCropModal free aspect', () => {
  it('starts on the whole image, not on react-easy-crop\'s 4:3 default', () => {
    renderFree();
    expect(screen.getByRole('button', { name: 'imageCrop.aspectFree' }).getAttribute('aria-pressed')).toBe('true');
    expect(cropper.props.aspect).toBeCloseTo(1200 / 500);
  });

  it('resizes one dimension from an edge handle', () => {
    renderFree();
    dragHandle('e', -20, 30);
    expect(cropper.props.cropSize).toEqual({ width: 220, height: 100 });
    expect(cropper.props.crop).toEqual({ x: 10, y: 0 });
    dragHandle('n', 0, 15);
    expect(cropper.props.crop).toEqual({ x: 10, y: -7.5 });
    expect(cropper.props.cropSize).toEqual({ width: 220, height: 85 });
  });

  it('never grows past the displayed image', () => {
    renderFree();
    dragHandle('se', 200, 200);
    expect(cropper.props.cropSize).toEqual({ width: 240, height: 100 });
  });

  it('limits by the stage layout size, not its mid-animation scaled rect', () => {
    renderFree({ width: 230, height: 200 });
    dragHandle('se', 200, 200);
    expect(cropper.props.cropSize).toEqual({ width: 230, height: 100 });
  });

  it('re-measures the cropper when the dialog finishes opening', () => {
    renderFree();
    const dialog = screen.getByRole('dialog');
    fireEvent.animationEnd(screen.getByTestId('cropper'));
    expect(cropper.computeSizes).not.toHaveBeenCalled();
    fireEvent.animationEnd(dialog);
    expect(cropper.computeSizes).toHaveBeenCalledTimes(1);
  });

  it('resizes with Shift+arrows from the keyboard', () => {
    renderFree();
    fireEvent.keyDown(screen.getByTestId('cropper'), { key: 'ArrowLeft', shiftKey: true });
    expect(cropper.props.cropSize).toEqual({ width: 230, height: 100 });
  });

  it('drops the free size when a fixed ratio is chosen', () => {
    renderFree();
    dragHandle('e', -20, 0);
    fireEvent.click(screen.getByRole('button', { name: 'imageCrop.aspect1to1' }));
    expect(cropper.props.cropSize).toBeUndefined();
    expect(cropper.props.aspect).toBe(1);
    expect(document.querySelector('[data-handle]')).toBeNull();
  });
});
